import { identity, type Mat3, type Vec2 } from './math2d';
import type { ObjectView, SceneDocument } from './types';
import {
  degToRad,
  solveTwoBone,
  wrapPi,
  type PoseCriterion,
  type PoseJointLimits,
  type PosePreviousAngles,
  type PoseSolveResult,
} from './pose';

/**
 * 把纯数学的两骨求解器接到场景上。
 *
 * 画布使用屏幕坐标（y 向下），求解器使用局部数学坐标（y 向上、根在原点）。
 * 摆姿会话以“根点世界位置”为原点建立世界数学坐标：
 *   (x_math, y_math) = (worldX - root.x, -(worldY - root.y))
 * 因此地面线仍是水平线，指针位移无需逐轴翻转即可直接作为末端目标。
 *
 * 两段骨长取当前画布中的实际长度（肩→肘、肘→腕），在本次会话内保持固定：
 * 求解永远输出圆上的交点，不拉伸骨头。根点的父级若带均匀缩放，骨长随之等比，
 * 角度只差父级世界旋转；若父级是非均匀缩放/镜像/剪切，两段定长骨在画布中的
 * 圆形解会退化为椭圆，此时工具明确拒绝摆姿并说明原因，而不是给出不忠实的结果。
 */

export interface PoseOptions {
  criterion: PoseCriterion;
  limits: PoseJointLimits;
  /** 地面线（画布世界坐标 y） */
  groundY: number;
  /** 确认时是否在同一求解结果上写入关键帧 */
  writeKeyframe: boolean;
}

export function defaultPoseLimits(): PoseJointLimits {
  return {
    shoulder: [degToRad(-180), degToRad(180)],
    elbow: [degToRad(-180), degToRad(180)],
  };
}

export function defaultPoseOptions(): PoseOptions {
  return {
    criterion: 'least-motion',
    limits: defaultPoseLimits(),
    groundY: 540,
    writeKeyframe: false,
  };
}

export interface PoseArmInfo {
  upperId: string;
  forearmId: string;
  handId: string;
  parentId: string | null;
  /** 肩点（世界坐标） */
  root: Vec2;
  /** 当前肘点 */
  elbow: Vec2;
  /** 当前腕点（求解末端） */
  wrist: Vec2;
  bone1: number;
  bone2: number;
  /** 父级世界矩阵的旋转角（仅均匀缩放时有效） */
  parentRotation: number;
  /** 父级世界缩放（均匀） */
  parentScale: number;
  /** 父级带非 1 的均匀缩放（仅告警：骨长随之等比） */
  scaledParent: boolean;
  /** 当前关节角（数学坐标，y 向上） */
  current: PosePreviousAngles;
}

export interface PoseWorldCandidate {
  id: 'A' | 'B';
  elbowWorld: Vec2;
  valid: boolean;
}

export interface PoseOverlay {
  root: Vec2;
  targetWorld: Vec2;
  effectiveTargetWorld: Vec2 | null;
  candidates: PoseWorldCandidate[];
  /** 选中解 / 最后合法姿态的肘与腕世界坐标（用于画布幽灵骨架） */
  ghostElbow: Vec2 | null;
  ghostWrist: Vec2 | null;
  /** 未到目标时保留姿态的腕位置（画布上用红色标记未达目标） */
  reached: boolean;
  groundY: number;
  blockReason: string | null;
}

export interface PoseSessionSolve {
  arm: PoseArmInfo;
  inputs: {
    targetMath: Vec2;
    groundYMath: number;
  };
  result: PoseSolveResult;
  /** 由同一求解结果换算出的局部旋转（写入文档 / 关键帧用） */
  localRotations: { upper: number; forearm: number } | null;
  overlay: PoseOverlay;
}

export interface PoseArmInspectError {
  error: string;
}

const EPS = 1e-9;

function viewOf(views: Record<string, ObjectView>, id: string): ObjectView | null {
  return views[id] ?? null;
}

/** 从任意骨骼对象解析出“上臂 + 前臂 + 手掌”三件套 */
export function resolveArm(
  doc: SceneDocument,
  armId: string,
): { upperId: string; forearmId: string; handId: string } | { error: string } {
  const obj = doc.objects[armId];
  if (!obj) return { error: '摆姿对象不存在' };
  let upperId: string;
  if (obj.id.startsWith('upper-arm-')) upperId = obj.id;
  else if (obj.id.startsWith('forearm-')) {
    if (!obj.parentId) return { error: '该前臂没有上臂父级，无法摆姿' };
    upperId = obj.parentId;
  } else if (obj.id.startsWith('hand-')) {
    const forearm = obj.parentId ? doc.objects[obj.parentId] : null;
    if (!forearm || !forearm.parentId) return { error: '该手掌缺少前臂/上臂层级，无法摆姿' };
    upperId = forearm.parentId;
  } else {
    return { error: '摆姿工具只支持内置角色的手臂（上臂/前臂/手掌）' };
  }
  const upper = doc.objects[upperId];
  if (!upper) return { error: '找不到上臂对象' };
  const forearm = Object.values(doc.objects).find(
    (o) => o.parentId === upperId && o.id.startsWith('forearm-'),
  );
  if (!forearm) return { error: '上臂下找不到前臂对象' };
  const hand = Object.values(doc.objects).find(
    (o) => o.parentId === forearm.id && o.id.startsWith('hand-'),
  );
  if (!hand) return { error: '前臂下找不到手掌对象' };
  return { upperId, forearmId: forearm.id, handId: hand.id };
}

function decomposeUniformParent(M: Mat3): {
  rotation: number;
  scale: number;
  uniform: boolean;
  shear: boolean;
  mirrored: boolean;
  singular: boolean;
} {
  const u = { x: M[0], y: M[3] };
  const v = { x: M[1], y: M[4] };
  const lenU = Math.hypot(u.x, u.y);
  const lenV = Math.hypot(v.x, v.y);
  const det = M[0] * M[4] - M[1] * M[3];
  const scale = Math.max(lenU, lenV, 1);
  const singular = lenU <= EPS || lenV <= EPS;
  const rotation = lenU > EPS ? Math.atan2(M[3], M[0]) : 0;
  const uniform = !singular && Math.abs(lenU - lenV) <= 1e-6 * scale;
  const shear = !singular && Math.abs(u.x * v.x + u.y * v.y) > 1e-6 * scale * scale;
  const mirrored = det <= 0;
  return { rotation, scale: (lenU + lenV) / 2, uniform, shear, mirrored, singular };
}

export function inspectPoseArm(
  doc: SceneDocument,
  views: Record<string, ObjectView>,
  armId: string,
): PoseArmInfo | PoseArmInspectError {
  const resolved = resolveArm(doc, armId);
  if ('error' in resolved) return resolved;
  const { upperId, forearmId, handId } = resolved;
  const upperView = viewOf(views, upperId);
  const forearmView = viewOf(views, forearmId);
  const handView = viewOf(views, handId);
  if (!upperView || !forearmView || !handView) return { error: '手臂世界视图不完整' };

  const parentWorld: Mat3 = upperView.parentId && views[upperView.parentId]
    ? views[upperView.parentId].world
    : identity();
  const parent = decomposeUniformParent(parentWorld);
  if (parent.singular) return { error: '根点父级存在零缩放，无法换算摆姿角度' };
  if (parent.shear) return { error: '根点父级含剪切分量，无法用旋转关节忠实表达摆姿' };
  if (parent.mirrored) {
    return { error: '根点父级带镜像（行列式为负），会翻转弯曲方向，暂不支持摆姿' };
  }
  if (!parent.uniform) {
    return {
      error: `根点父级为非均匀缩放（两轴不一致），两段定长骨的圆形解在画布中会变成椭圆，无法保证骨长固定与精确到达`,
    };
  }

  // 上臂自身的世界矩阵也必须是相似变换（均匀缩放 + 旋转、无剪切/镜像）：
  // 肘、腕是上臂局部 (0,92)/(0,84) 绕关节旋转得到的，只有 W_upper 相似时，
  // “转动前臂”在世界中才仍是一段定长直线且腕点落在圆上。
  const upper = decomposeUniformParent(upperView.world);
  if (upper.singular) return { error: '上臂（根点所在段）存在零缩放，无法摆姿' };
  if (upper.shear) return { error: '上臂（根点所在段）含剪切分量，旋转关节无法忠实表达' };
  if (upper.mirrored) {
    return { error: '上臂（根点所在段）带镜像（行列式为负），会翻转弯曲方向，暂不支持摆姿' };
  }
  if (!upper.uniform) {
    return {
      error: `上臂自身缩放两轴不一致，旋转前臂会把定长骨拉成椭圆、无法精确到达；请先把上臂缩放改为均匀值`,
    };
  }

  const root = { ...upperView.worldPosition };
  const elbow = { ...forearmView.worldPosition };
  const wrist = { ...handView.worldPosition };
  const bone1 = Math.hypot(elbow.x - root.x, elbow.y - root.y);
  const bone2 = Math.hypot(wrist.x - elbow.x, wrist.y - elbow.y);
  if (!(bone1 > EPS) || !(bone2 > EPS)) {
    return { error: `骨长非法（上臂 ${bone1.toFixed(3)} / 前臂 ${bone2.toFixed(3)}），请先恢复骨长` };
  }

  // 世界画布角 → 数学角：bone1 世界角 β1 = 上臂世界旋转 + π/2（局部 +y 方向），数学角 φ = -β1。
  const phi1 = -(upperView.worldRotation + Math.PI / 2);
  const phiElbow = -wrapPi(doc.objects[forearmId].local.rotation);
  return {
    upperId,
    forearmId,
    handId,
    parentId: upperView.parentId,
    root,
    elbow,
    wrist,
    bone1,
    bone2,
    parentRotation: parent.rotation,
    parentScale: parent.scale,
    scaledParent: Math.abs(parent.scale - 1) > 1e-6,
    current: { shoulder: wrapPi(phi1), elbow: wrapPi(phiElbow) },
  };
}

export function worldToPoseTarget(root: Vec2, world: Vec2): Vec2 {
  return { x: world.x - root.x, y: -(world.y - root.y) };
}

export function posePointToWorld(root: Vec2, math: Vec2): Vec2 {
  return { x: root.x + math.x, y: root.y - math.y };
}

/** 在参考值附近取与 target 等价的角度（相差 2π 的整数倍），避免连续性突变 */
export function equivalentAngle(target: number, reference: number): number {
  const base = wrapPi(target);
  if (!Number.isFinite(reference)) return base;
  const k = Math.round((reference - base) / (Math.PI * 2));
  return base + k * Math.PI * 2;
}

export function solvePoseArm(
  doc: SceneDocument,
  views: Record<string, ObjectView>,
  armId: string,
  targetWorld: Vec2,
  options: PoseOptions,
  /** 最近一次成功求解的局部旋转；未到目标时用它画“保持的姿态”幽灵骨架 */
  fallbackRotations?: { upper: number; forearm: number } | null,
  /** 当前偏向的弯曲方向，平局/近伸直时延续 */
  preferredBend?: -1 | 0 | 1,
): PoseSessionSolve | PoseArmInspectError {
  const arm = inspectPoseArm(doc, views, armId);
  if ('error' in arm) return arm;

  const targetMath = worldToPoseTarget(arm.root, targetWorld);
  const groundYMath = arm.root.y - options.groundY;
  const result = solveTwoBone({
    bone1: arm.bone1,
    bone2: arm.bone2,
    target: targetMath,
    limits: options.limits,
    groundY: groundYMath,
    previous: arm.current,
    preferredBend,
    criterion: options.criterion,
  });

  const candidatesWorld = result.candidates.map((c) => ({
    id: c.id,
    elbowWorld: posePointToWorld(arm.root, c.elbow),
    valid: c.valid,
  }));

  let localRotations: { upper: number; forearm: number } | null = null;
  let ghostElbow: Vec2 | null = null;
  let ghostWrist: Vec2 | null = null;
  let blockReason: string | null = result.note || null;

  if (result.selected && result.targetReached) {
    const upperObj = doc.objects[arm.upperId];
    const forearmObj = doc.objects[arm.forearmId];
    // 局部旋转映射（屏幕坐标，正值顺时针）：
    //   上臂局部 +y 方向的世界角 β1 = θ_up_world + π/2；
    //   数学肩角 φ1 = -β1，所以 θ_up_local = -φ1 - π/2 - 父级世界旋转。
    //   前臂局部旋转 θ_f 让第二段相对第一段的方向差为 -(肘角)，即 θ_f = -elbowAngle。
    const rawUpper = -result.selected.shoulderAngle - Math.PI / 2 - arm.parentRotation;
    const rawForearm = -result.selected.elbowAngle;
    localRotations = {
      upper: equivalentAngle(rawUpper, upperObj.local.rotation),
      forearm: equivalentAngle(rawForearm, forearmObj.local.rotation),
    };
    ghostElbow = posePointToWorld(arm.root, result.selected.elbow);
    ghostWrist = posePointToWorld(arm.root, result.effectiveTarget);
    blockReason = null;
  } else {
    // 未到目标：保留最后合法姿态。若已有成功求解，用其局部旋转做 FK 画幽灵骨架；
    // 否则退回会话开始时（编辑源文档）的姿态。只画未达目标，绝不伸骨。
    const fallback = fallbackRotations ?? {
      upper: doc.objects[arm.upperId].local.rotation,
      forearm: doc.objects[arm.forearmId].local.rotation,
    };
    const fk = forwardKinematics(arm, fallback);
    ghostElbow = fk.elbow;
    ghostWrist = fk.wrist;
  }

  const overlay: PoseOverlay = {
    root: { ...arm.root },
    targetWorld: { ...targetWorld },
    effectiveTargetWorld: result.targetReached
      ? posePointToWorld(arm.root, result.effectiveTarget)
      : null,
    candidates: candidatesWorld,
    ghostElbow,
    ghostWrist,
    reached: result.targetReached,
    groundY: options.groundY,
    blockReason,
  };

  return {
    arm,
    inputs: { targetMath, groundYMath },
    result,
    localRotations,
    overlay,
  };
}

/** 用局部旋转做正向运动学，得到肘/腕世界坐标（屏幕坐标）。 */
export function forwardKinematics(
  arm: PoseArmInfo,
  rotations: { upper: number; forearm: number },
): { elbow: Vec2; wrist: Vec2 } {
  const beta1 = arm.parentRotation + rotations.upper;
  const beta2 = beta1 + rotations.forearm;
  const root = arm.root;
  const elbow = {
    x: root.x - Math.sin(beta1) * arm.bone1,
    y: root.y + Math.cos(beta1) * arm.bone1,
  };
  const wrist = {
    x: elbow.x - Math.sin(beta2) * arm.bone2,
    y: elbow.y + Math.cos(beta2) * arm.bone2,
  };
  return { elbow, wrist };
}

/** 会话外的独立检查：只报告根点父级是否可用，供 UI 在开启摆姿前提示 */
export function describeArmForPose(
  doc: SceneDocument,
  views: Record<string, ObjectView>,
  armId: string,
): { ok: true; arm: PoseArmInfo } | { ok: false; reason: string } {
  const arm = inspectPoseArm(doc, views, armId);
  if ('error' in arm) return { ok: false, reason: arm.error };
  return { ok: true, arm };
}

/**
 * 生成预览文档：只把两段骨的局部旋转替换为求解结果，其余保持不变。
 * 预览从不写入编辑源文档，也不写关键帧；确认时才会以同一结果提交。
 */
export function buildPosePreviewDoc(
  doc: SceneDocument,
  upperId: string,
  forearmId: string,
  rotations: { upper: number; forearm: number },
): SceneDocument {
  const draft = structuredClone(doc);
  const upper = draft.objects[upperId];
  const forearm = draft.objects[forearmId];
  if (upper) upper.local.rotation = rotations.upper;
  if (forearm) forearm.local.rotation = rotations.forearm;
  return draft;
}
