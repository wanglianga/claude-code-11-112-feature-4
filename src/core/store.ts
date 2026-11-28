import { sampleDocument, upsertKeyframe, removeKeyframe } from './animation';
import {
  computeViews,
  reparentPreserveWorld,
  CycleError,
  defaultLocal,
} from './scene';
import { SingularMatrixError, ShearUnsupportedError } from './math2d';
import type { Vec2 } from './math2d';
import {
  buildPosePreviewDoc,
  defaultPoseOptions,
  inspectPoseArm,
  solvePoseArm,
  type PoseArmInfo,
  type PoseOptions,
  type PoseSessionSolve,
} from './poseScene';
import {
  createInitialDocument,
} from './character';
import type {
  AnimatableProp,
  ObjectView,
  SceneDocument,
  SceneObject,
  ShapeDef,
} from './types';

interface HistoryEntry {
  label: string;
  doc: SceneDocument;
}

/** 摆姿会话对 UI 暴露的快照 */
export interface PoseSessionView {
  /** 解析后的上臂编号（左/右） */
  armId: string;
  upperId: string;
  forearmId: string;
  handId: string;
  armName: string;
  /** 末端目标世界坐标（画布 y 向下） */
  targetWorld: Vec2;
  options: PoseOptions;
  /** 当前求解结果（含候选与排除原因）；求解失败时为 null */
  solve: PoseSessionSolve | null;
  /** 会话级错误（根点父级不可用等） */
  error: string | null;
  /** 目标是否落在画布内 */
  targetInCanvas: boolean;
  /** 是否可提交（必须已到达目标） */
  canConfirm: boolean;
  /** 会话中最近一次成功求解的局部旋转（不可达时用于保持最后合法姿态） */
  lastValidRotations: { upper: number; forearm: number } | null;
  /** 骨长（会话开始时固定） */
  bone1: number;
  bone2: number;
  /** 根点所在父级带非 1 均匀缩放 */
  scaledParent: boolean;
}

interface PoseSessionInternal {
  doc: SceneDocument;
  views: Record<string, ObjectView>;
  arm: PoseArmInfo;
  armId: string;
  armName: string;
  targetWorld: Vec2;
  options: PoseOptions;
  solve: PoseSessionSolve | null;
  error: string | null;
  lastValidRotations: { upper: number; forearm: number } | null;
  /** 最近一次成功求解的弯曲方向，用于平局/近伸直延续弯向 */
  lastBend: -1 | 0 | 1;
}

export interface StoreState {
  /** 编辑源文档：播放采样不会修改它 */
  doc: SceneDocument;
  /** 画布实际展示的文档（播放/拖动时间轴时为采样副本，摆姿时为预览副本） */
  displayDoc: SceneDocument;
  views: Record<string, ObjectView>;
  selectedId: string | null;
  hoverId: string | null;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  playing: boolean;
  playTime: number;
  /** 时间轴被拖动/求值过（displayDoc 是采样结果），此时编辑会回到编辑态 */
  scrubbing: boolean;
  lastError: string | null;
  lastSavedAt: number | null;
  dirty: boolean;
  revision: number;
  /** 摆姿会话（开启时为预览态，确认前不写编辑源文档/历史） */
  poseSession: PoseSessionView | null;
}

const HISTORY_LIMIT = 120;

/** 画布逻辑尺寸（与 CanvasStage 一致），用于判定目标是否出界 */
export const CANVAS_SIZE = { width: 960, height: 560 } as const;

function pointInCanvas(p: Vec2): boolean {
  return p.x >= 0 && p.x <= CANVAS_SIZE.width && p.y >= 0 && p.y <= CANVAS_SIZE.height;
}

type Listener = () => void;

let objectCounter = 0;
function newObjectId(): string {
  objectCounter += 1;
  return `obj-${Date.now().toString(36)}-${objectCounter}`;
}

function clone(doc: SceneDocument): SceneDocument {
  return structuredClone(doc);
}

export class WorkbenchStore {
  private doc: SceneDocument;
  private displayDoc: SceneDocument;
  private views: Record<string, ObjectView>;
  private past: HistoryEntry[] = [];
  private future: HistoryEntry[] = [];
  private selectedId: string | null = null;
  private hoverId: string | null = null;
  private playing = false;
  private playTime = 0;
  private scrubbing = false;
  private lastError: string | null = null;
  private lastSavedAt: number | null = null;
  private dirty = false;
  private revision = 0;
  private poseSession: PoseSessionInternal | null = null;
  private listeners = new Set<Listener>();
  /** useSyncExternalStore 要求 getSnapshot 引用稳定，状态对象缓存到下次 emit */
  private cachedState: StoreState | null = null;

  /** 播放代数：每次停止/新编辑 +1，旧 rAF 循环发现代数过期即退出 */
  private playGeneration = 0;
  private rafId: number | null = null;
  private playStartedAt = 0;
  private playBaseTime = 0;

  /** 拖拽/连续输入合并：期间只保留一条历史，快照为拖拽开始时的文档 */
  private transient: { label: string; base: SceneDocument } | null = null;
  /** 同键连续修改的合并窗口（数字输入框） */
  private coalesce: { key: string; timer: ReturnType<typeof setTimeout> } | null = null;

  constructor(initial?: SceneDocument) {
    this.doc = initial ? clone(initial) : createInitialDocument();
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    const first = Object.values(this.doc.objects)
      .filter((o) => !o.isBackground)
      .sort((a, b) => a.order - b.order)[0];
    this.selectedId = first?.id ?? null;
  }

  // ---------- 订阅 ----------
  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private emit(): void {
    this.revision += 1;
    this.cachedState = null;
    this.listeners.forEach((l) => l());
  }

  getRevision(): number {
    return this.revision;
  }

  getState(): StoreState {
    if (!this.cachedState) {
      this.cachedState = this.buildState();
    }
    return this.cachedState;
  }

  private buildState(): StoreState {
    return {
      doc: this.doc,
      displayDoc: this.displayDoc,
      views: this.views,
      selectedId: this.selectedId,
      hoverId: this.hoverId,
      canUndo: this.past.length > 0,
      canRedo: this.future.length > 0,
      undoLabel: this.past.at(-1)?.label ?? null,
      redoLabel: this.future.at(-1)?.label ?? null,
      playing: this.playing,
      playTime: this.playTime,
      scrubbing: this.scrubbing,
      lastError: this.lastError,
      lastSavedAt: this.lastSavedAt,
      dirty: this.dirty,
      revision: this.revision,
      poseSession: this.poseView(),
    };
  }

  private poseView(): PoseSessionView | null {
    const s = this.poseSession;
    if (!s) return null;
    const solve = s.solve;
    return {
      armId: s.armId,
      upperId: s.arm.upperId,
      forearmId: s.arm.forearmId,
      handId: s.arm.handId,
      armName: s.armName,
      targetWorld: s.targetWorld,
      options: s.options,
      solve,
      error: s.error,
      targetInCanvas: pointInCanvas(s.targetWorld),
      canConfirm: !s.error && !!solve && solve.result.targetReached,
      lastValidRotations: s.lastValidRotations,
      bone1: s.arm.bone1,
      bone2: s.arm.bone2,
      scaledParent: s.arm.scaledParent,
    };
  }

  getDoc(): SceneDocument {
    return this.doc;
  }

  getViews(): Record<string, ObjectView> {
    return this.views;
  }

  dismissError(): void {
    this.lastError = null;
    this.emit();
  }

  // ---------- 基础变更管道 ----------
  /**
   * 所有文档修改的唯一入口。
   * mutator 直接改写结构化克隆出的草稿；非 transient 修改压入一条历史。
   */
  private mutate(
    label: string,
    mutator: (draft: SceneDocument) => void,
    mode: 'commit' | 'coalesce' = 'commit',
    coalesceKey?: string,
  ): void {
    // 任何编辑都使旧的异步播放求值失效，并结束进行中的摆姿预览
    this.interruptPlayback();
    if (this.poseSession) {
      this.poseSession = null;
    }

    if (mode === 'coalesce' && coalesceKey) {
      if (!this.coalesce || this.coalesce.key !== coalesceKey) {
        this.pushHistory(label, clone(this.doc));
        this.coalesce = {
          key: coalesceKey,
          timer: setTimeout(() => this.endCoalesce(), 900),
        };
      } else {
        clearTimeout(this.coalesce.timer);
        this.coalesce.timer = setTimeout(() => this.endCoalesce(), 900);
      }
      const draft = clone(this.doc);
      mutator(draft);
      this.applyDraft(draft);
      return;
    }

    const draft = clone(this.doc);
    mutator(draft);
    this.pushHistory(label, clone(this.doc));
    this.applyDraft(draft);
  }

  private endCoalesce(): void {
    this.coalesce = null;
  }

  /** 撤销/重做/拖拽切换时终止输入合并，避免旧合并条目污染 redo 栈 */
  private clearCoalesce(): void {
    if (this.coalesce) {
      clearTimeout(this.coalesce.timer);
      this.coalesce = null;
    }
  }

  private pushHistory(label: string, snapshot: SceneDocument): void {
    this.past.push({ label, doc: snapshot });
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future = [];
  }

  private applyDraft(draft: SceneDocument): void {
    draft.version += 1;
    this.doc = draft;
    // 编辑后回到编辑态视图（播放/拖动时间轴的采样结果不再有效）；
    // 播放头时间保留，方便在同一时刻反复覆盖关键帧
    this.displayDoc = this.doc;
    this.scrubbing = false;
    this.views = computeViews(this.displayDoc);
    this.repairSelection();
    this.dirty = true;
    this.emit();
  }

  /** 选区修复：对象被删除/撤销消失后，选区落到父级或最近的存活对象 */
  private repairSelection(): void {
    if (this.selectedId && this.doc.objects[this.selectedId]) return;
    const remaining = Object.values(this.doc.objects).sort(
      (a, b) => a.order - b.order,
    );
    const nonBg = remaining.filter((o) => !o.isBackground);
    this.selectedId = (nonBg[0] ?? remaining[0])?.id ?? null;
  }

  // ---------- 拖拽（一次手势一条撤销） ----------
  beginDrag(label: string): void {
    if (this.transient) this.endDrag();
    this.transient = { label, base: clone(this.doc) };
    this.pushHistory(label, this.transient.base);
    this.interruptPlayback();
  }

  updateDrag(mutator: (draft: SceneDocument) => void): void {
    if (!this.transient) {
      // 容错：没有 begin 也能工作，按普通提交处理
      this.mutate('拖拽修改', mutator);
      return;
    }
    const draft = clone(this.doc);
    mutator(draft);
    draft.version += 1;
    this.doc = draft;
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    this.repairSelection();
    this.dirty = true;
    this.emit();
  }

  endDrag(): void {
    this.transient = null;
  }

  cancelDrag(): void {
    if (!this.transient) return;
    const base = this.transient.base;
    this.transient = null;
    // 撤销掉拖拽开始时压入的那条历史并恢复文档
    this.past.pop();
    this.doc = base;
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    this.repairSelection();
    this.emit();
  }

  // ---------- 撤销/重做 ----------
  undo(): void {
    if (this.transient) this.endDrag();
    if (this.poseSession) this.poseSession = null;
    const entry = this.past.pop();
    if (!entry) return;
    this.clearCoalesce();
    this.interruptPlayback();
    this.future.push({ label: entry.label, doc: clone(this.doc) });
    this.doc = clone(entry.doc);
    this.displayDoc = this.doc;
    this.scrubbing = false;
    this.playTime = 0;
    this.views = computeViews(this.displayDoc);
    this.repairSelection();
    this.dirty = true;
    this.emit();
  }

  redo(): void {
    if (this.transient) this.endDrag();
    if (this.poseSession) this.poseSession = null;
    const entry = this.future.pop();
    if (!entry) return;
    this.clearCoalesce();
    this.interruptPlayback();
    this.past.push({ label: entry.label, doc: clone(this.doc) });
    this.doc = clone(entry.doc);
    this.displayDoc = this.doc;
    this.scrubbing = false;
    this.playTime = 0;
    this.views = computeViews(this.displayDoc);
    this.repairSelection();
    this.dirty = true;
    this.emit();
  }

  // ---------- 选择 ----------
  select(id: string | null): void {
    if (id !== null && !this.doc.objects[id]) return;
    // 摆姿会话中切换选中不改变会话目标，但会让 UI 的详情面板切走；保持会话本身不变。
    this.selectedId = id;
    this.emit();
  }

  setHover(id: string | null): void {
    if (this.hoverId === id) return;
    this.hoverId = id;
    this.emit();
  }

  // ---------- 摆姿（两骨 IK） ----------
  /**
   * 开启摆姿会话：解析手臂，把末端目标初始化为当前腕点。
   * 会话期间一律走预览（displayDoc = 预览副本），绝不写编辑源文档 / 历史 / 关键帧。
   */
  beginPose(armId: string): { ok: boolean; reason?: string } {
    if (this.poseSession) this.cancelPose();
    if (this.scrubbing) {
      // 采样视图下腕点来自播放求值，先回到编辑态，避免用采样值当起点。
      this.scrubbing = false;
      this.displayDoc = this.doc;
      this.views = computeViews(this.displayDoc);
    }
    const arm = inspectPoseArm(this.doc, this.views, armId);
    if ('error' in arm) {
      this.lastError = `无法开启摆姿：${arm.error}`;
      this.emit();
      return { ok: false, reason: arm.error };
    }
    this.interruptPlayback();
    const initialRotations = {
      upper: this.doc.objects[arm.upperId].local.rotation,
      forearm: this.doc.objects[arm.forearmId].local.rotation,
    };
    const session: PoseSessionInternal = {
      doc: this.doc,
      views: this.views,
      arm,
      armId: arm.upperId,
      armName: this.doc.objects[arm.upperId]?.name ?? arm.upperId,
      targetWorld: { ...arm.wrist },
      options: defaultPoseOptions(),
      solve: null,
      error: null,
      lastValidRotations: initialRotations,
      lastBend:
        initialRotations.forearm > 1e-9 ? -1 : initialRotations.forearm < -1e-9 ? 1 : 0,
    };
    this.poseSession = session;
    this.recomputePose();
    return { ok: true };
  }

  setPoseTarget(targetWorld: Vec2): void {
    if (!this.poseSession) return;
    this.poseSession.targetWorld = { ...targetWorld };
    this.recomputePose();
  }

  setPoseOptions(patch: Partial<PoseOptions>): void {
    if (!this.poseSession) return;
    this.poseSession.options = { ...this.poseSession.options, ...patch };
    this.recomputePose();
  }

  /** 以同一求解结果更新显示：只换 displayDoc 为预览副本，编辑源文档不变 */
  private recomputePose(): void {
    const s = this.poseSession;
    if (!s) return;
    s.error = null;
    const solved = solvePoseArm(
      s.doc,
      s.views,
      s.armId,
      s.targetWorld,
      s.options,
      s.lastValidRotations,
      s.lastBend,
    );
    if ('error' in solved) {
      s.error = solved.error;
      s.solve = null;
      this.displayDoc = s.doc;
      this.views = s.views;
      this.emit();
      return;
    }
    s.solve = solved;
    if (solved.result.targetReached && solved.localRotations) {
      s.lastValidRotations = solved.localRotations;
      if (solved.result.selected) s.lastBend = solved.result.selected.bendSign;
    }
    const rotations = s.lastValidRotations;
    if (rotations) {
      this.displayDoc = buildPosePreviewDoc(s.doc, s.arm.upperId, s.arm.forearmId, rotations);
    } else {
      this.displayDoc = s.doc;
    }
    this.views = computeViews(this.displayDoc);
    this.emit();
  }

  /** 确认：用最后成功求解的同一结果一次性提交姿态（及可选关键帧），只产生一条历史 */
  confirmPose(): { ok: boolean; reason?: string } {
    const s = this.poseSession;
    if (!s) return { ok: false, reason: '当前没有摆姿会话' };
    if (s.error) return { ok: false, reason: s.error };
    if (!s.solve || !s.solve.result.targetReached || !s.lastValidRotations) {
      return {
        ok: false,
        reason: s.solve?.result.note ?? '目标未到达或姿态不可提交，请调整目标或关节/地面条件。',
      };
    }
    const rotations = s.lastValidRotations;
    const writeKf = s.options.writeKeyframe;
    const upperId = s.arm.upperId;
    const forearmId = s.arm.forearmId;
    const time = this.playTime;
    this.poseSession = null;
    this.mutate(`摆姿 ${s.armName}`, (draft) => {
      const upper = draft.objects[upperId];
      const forearm = draft.objects[forearmId];
      upper.local.rotation = rotations.upper;
      forearm.local.rotation = rotations.forearm;
      if (writeKf) {
        // 与“记录关键帧”一致：写入完整局部值，避免播放时 tx/ty 等无关键帧属性取默认值
        // 而丢失手臂基准位置。两段旋转均来自同一求解结果。
        draft.objects[upperId] = upsertKeyframe(upper, time, { ...upper.local });
        draft.objects[forearmId] = upsertKeyframe(forearm, time, { ...forearm.local });
      }
    });
    return { ok: true };
  }

  /** 取消：丢弃预览，恢复会话开始前的显示；不产生历史 */
  cancelPose(): void {
    if (!this.poseSession) return;
    this.poseSession = null;
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    this.emit();
  }

  // ---------- 对象编辑 ----------
  setLocalProp(id: string, prop: AnimatableProp, value: number, commit = true): void {
    if (!commit) {
      this.mutate(
        `修改${prop}`,
        (draft) => {
          const o = draft.objects[id];
          if (o) o.local[prop] = value;
        },
        'coalesce',
        `${id}:${prop}`,
      );
      return;
    }
    this.mutate(`修改${prop}`, (draft) => {
      const o = draft.objects[id];
      if (o) o.local[prop] = value;
    });
  }

  /**
   * 换父：默认留住当时世界姿态，以新父逆矩阵求局部 TRS。
   * 成环 / 新父不可逆 / 结果含剪切时拒绝，文档与原层级保持不变并返回原因。
   */
  reparent(objectId: string, newParentId: string | null): { ok: boolean; reason?: string } {
    if (!this.doc.objects[objectId]) return { ok: false, reason: '被移动对象不存在' };
    try {
      const result = reparentPreserveWorld(this.doc, objectId, newParentId, this.views);
      this.mutate(
        newParentId === null ? '移到根层级' : `换父到 ${this.doc.objects[newParentId]?.name ?? newParentId}`,
        (draft) => {
          const o = draft.objects[objectId];
          o.parentId = result.parentId;
          o.local = result.local;
          if (result.parentId === null) {
            if (!draft.rootOrder.includes(objectId)) {
              draft.rootOrder.push(objectId);
            }
          } else {
            const idx = draft.rootOrder.indexOf(objectId);
            if (idx >= 0) draft.rootOrder.splice(idx, 1);
          }
        },
      );
      return { ok: true };
    } catch (err) {
      const reason = explainReparentError(err);
      this.lastError = reason;
      this.emit();
      return { ok: false, reason };
    }
  }

  deleteObject(id: string): void {
    const target = this.doc.objects[id];
    if (!target) return;
    // 先决定删除后的选区：父级优先，否则最近的存活非背景对象
    const fallback =
      (target.parentId && this.doc.objects[target.parentId]?.id) ||
      Object.values(this.doc.objects)
        .filter((o) => o.id !== id && !o.isBackground)
        .sort((a, b) => a.order - b.order)[0]?.id ||
      null;
    this.mutate(`删除 ${target.name}`, (draft) => {
      const collect = [id];
      // 层级成环保护下的后代收集（正常情况下无子环）
      const seen = new Set<string>();
      while (collect.length) {
        const cur = collect.pop()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const o of Object.values(draft.objects)) {
          if (o.parentId === cur) collect.push(o.id);
        }
      }
      for (const dead of seen) delete draft.objects[dead];
      draft.rootOrder = draft.rootOrder.filter((rid) => !seen.has(rid));
    });
    this.selectedId = fallback;
    this.repairSelection();
    this.emit();
  }

  duplicateObject(id: string): void {
    const src = this.doc.objects[id];
    if (!src) return;
    this.mutate(`复制 ${src.name}`, (draft) => {
      const newId = newObjectId();
      const maxOrder = Math.max(-1, ...Object.values(draft.objects).map((o) => o.order));
      const copy: SceneObject = structuredClone(src);
      copy.id = newId;
      copy.name = `${src.name} 副本`;
      copy.parentId = src.parentId;
      copy.order = maxOrder + 1;
      // 副本错位摆放，避免完全重叠
      copy.local = { ...copy.local, tx: copy.local.tx + 24, ty: copy.local.ty + 24 };
      copy.keyframes = [];
      draft.objects[newId] = copy;
      if (copy.parentId === null) draft.rootOrder.push(newId);
      this.selectedId = newId;
    });
  }

  addShape(kind: 'ellipse' | 'rect' | 'polygon'): void {
    this.mutate('添加矢量部件', (draft) => {
      const id = newObjectId();
      const maxOrder = Math.max(-1, ...Object.values(draft.objects).map((o) => o.order));
      const shape: ShapeDef =
        kind === 'ellipse'
          ? { kind: 'ellipse', rx: 28, ry: 28, fill: '#9b8cf4', stroke: '#5d4fc0', lineWidth: 2 }
          : kind === 'rect'
            ? { kind: 'rect', w: 56, h: 56, radius: 8, fill: '#7cc98f', stroke: '#3f8f55', lineWidth: 2 }
            : {
                kind: 'polygon',
                points: [
                  { x: 0, y: -30 },
                  { x: 28, y: 22 },
                  { x: -28, y: 22 },
                ],
                fill: '#f0b35e',
                stroke: '#b57623',
                lineWidth: 2,
              };
      const parentId = this.selectedId && draft.objects[this.selectedId]
        ? draft.objects[this.selectedId].id
        : null;
      const obj: SceneObject = {
        id,
        name: `自定义${kind === 'ellipse' ? '椭圆' : kind === 'rect' ? '矩形' : '三角'}`,
        parentId,
        order: maxOrder + 1,
        local: { ...defaultLocal(), tx: 480, ty: 300 },
        keyframes: [],
        shape,
      };
      draft.objects[id] = obj;
      if (parentId === null) draft.rootOrder.push(id);
      this.selectedId = id;
    });
  }

  /** 同级绘制顺序上移/下移（order 小的先画、在下层） */
  reorder(id: string, dir: 'up' | 'down'): void {
    const obj = this.doc.objects[id];
    if (!obj) return;
    const siblings = Object.values(this.doc.objects)
      .filter((o) => o.parentId === obj.parentId)
      .sort((a, b) => a.order - b.order);
    const idx = siblings.findIndex((o) => o.id === id);
    const swapWith = dir === 'up' ? siblings[idx - 1] : siblings[idx + 1];
    if (!swapWith) return;
    this.mutate(dir === 'up' ? '上移图层' : '下移图层', (draft) => {
      const a = draft.objects[id];
      const b = draft.objects[swapWith.id];
      const tmp = a.order;
      a.order = b.order;
      b.order = tmp;
      if (a.parentId === null) {
        draft.rootOrder = Object.values(draft.objects)
          .filter((o) => o.parentId === null)
          .sort((x, y) => x.order - y.order)
          .map((o) => o.id);
      }
    });
  }

  rename(id: string, name: string): void {
    this.mutate('重命名', (draft) => {
      const o = draft.objects[id];
      if (o) o.name = name;
    });
  }

  // ---------- 关键帧 ----------
  addKeyframe(id: string, time: number): void {
    const obj = this.doc.objects[id];
    if (!obj) return;
    const values = { ...obj.local };
    this.mutate(`添加关键帧 @${time.toFixed(2)}s`, (draft) => {
      draft.objects[id] = upsertKeyframe(draft.objects[id], time, values);
    });
  }

  /** 在当前播放/拖动时间处为选中对象写入关键帧（同刻覆盖） */
  addKeyframeAtCurrentTime(id: string): void {
    this.addKeyframe(id, this.playTime);
  }

  removeKeyframeAt(id: string, time: number): void {
    this.mutate(`删除关键帧 @${time.toFixed(2)}s`, (draft) => {
      draft.objects[id] = removeKeyframe(draft.objects[id], time);
    });
  }

  setDuration(duration: number): void {
    if (!(duration > 0)) return;
    this.mutate('修改时长', (draft) => {
      draft.duration = duration;
    });
  }

  // ---------- 播放 / 时间轴 ----------
  private interruptPlayback(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.playGeneration += 1;
    if (this.playing) {
      this.playing = false;
    }
  }

  play(): void {
    if (this.playing) return;
    // 播放会以采样文档替换显示，结束任何进行中的摆姿预览
    if (this.poseSession) this.poseSession = null;
    // 从当前时间继续；已到结尾则从头开始
    if (this.playTime >= this.doc.duration) this.playTime = 0;
    this.playing = true;
    this.playGeneration += 1;
    const gen = this.playGeneration;
    this.playBaseTime = this.playTime;
    this.playStartedAt = performance.now();

    const tick = (now: number): void => {
      // 工程版守卫：代数过期（新拖动/新编辑/暂停）的旧循环立即退出，
      // 绝不能让旧的异步求值覆盖新状态
      if (gen !== this.playGeneration) return;
      const elapsed = (now - this.playStartedAt) / 1000;
      const t = Math.min(this.playBaseTime + elapsed, this.doc.duration);
      this.applySample(t);
      if (t >= this.doc.duration) {
        this.playing = false;
        this.rafId = null;
        this.emit();
        return;
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
    this.emit();
  }

  pause(): void {
    if (!this.playing) return;
    this.interruptPlayback();
    this.emit();
  }

  /** 停止并回到编辑态（源文档局部值） */
  stop(): void {
    this.interruptPlayback();
    this.playTime = 0;
    this.scrubbing = false;
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    this.emit();
  }

  seek(time: number): void {
    this.interruptPlayback();
    if (this.poseSession) this.poseSession = null;
    const t = Math.min(Math.max(time, 0), this.doc.duration);
    this.playTime = t;
    this.scrubbing = true;
    this.applySample(t);
  }

  private applySample(t: number): void {
    this.playTime = t;
    this.displayDoc = sampleDocument(this.doc, t);
    this.views = computeViews(this.displayDoc);
    this.emit();
  }

  // ---------- 持久化 ----------
  markSaved(savedAt: number): void {
    this.lastSavedAt = savedAt;
    this.dirty = false;
    this.emit();
  }

  async replaceWithLoaded(doc: SceneDocument, savedAt: number): Promise<void> {
    this.interruptPlayback();
    this.past = [];
    this.future = [];
    this.transient = null;
    this.doc = clone(doc);
    this.displayDoc = this.doc;
    this.scrubbing = false;
    this.playTime = 0;
    this.views = computeViews(this.displayDoc);
    this.lastSavedAt = savedAt;
    this.dirty = false;
    this.repairSelection();
    this.emit();
  }

  resetToInitial(): void {
    this.interruptPlayback();
    const fresh = createInitialDocument();
    this.past = [];
    this.future = [];
    this.transient = null;
    this.doc = fresh;
    this.displayDoc = fresh;
    this.scrubbing = false;
    this.playTime = 0;
    this.views = computeViews(fresh);
    this.dirty = true;
    this.repairSelection();
    this.emit();
  }
}

function explainReparentError(err: unknown): string {
  if (err instanceof CycleError) {
    return '已拒绝换父：目标父级是该对象的后代，会形成层级环，原层级已保留。';
  }
  if (err instanceof SingularMatrixError) {
    return '已拒绝换父：新父级链上存在零缩放（世界矩阵不可逆），无法求逆得到局部值，原层级已保留。';
  }
  if (err instanceof ShearUnsupportedError) {
    return '已拒绝换父：保留世界姿态所需的局部变换含剪切分量，本工具仅支持平移/旋转/缩放分解，原层级已保留。';
  }
  return `已拒绝换父：${err instanceof Error ? err.message : String(err)}，原层级已保留。`;
}
