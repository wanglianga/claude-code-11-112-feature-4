import { useEffect, useRef } from 'react';
import type { WorkbenchStore } from '../core/store';
import { hitRotateHandle, hitTest, renderPoseOverlay, renderScene } from '../core/renderer';
import { invert, transformVector, type Mat3, type Vec2 } from '../core/math2d';
import { useWorkbenchStore } from '../hooks/useStore';

const CANVAS_W = 960;
const CANVAS_H = 560;

type Gesture =
  | { kind: 'translate'; id: string; startPointer: Vec2; parentInvLinear: Mat3 }
  | { kind: 'rotate'; id: string; parentRotation: number }
  | { kind: 'pose-target' }
  | null;

interface Props {
  store: WorkbenchStore;
}

function clampCanvas(p: Vec2): Vec2 {
  return {
    x: Math.min(Math.max(p.x, 0), CANVAS_W),
    y: Math.min(Math.max(p.y, 0), CANVAS_H),
  };
}

export function CanvasStage({ store }: Props) {
  const state = useWorkbenchStore(store);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gestureRef = useRef<Gesture>(null);

  // 渲染副作用：每次 store 修订都重画（场景仅几十个矢量对象，全量重画成本低）
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== CANVAS_W * dpr || canvas.height !== CANVAS_H * dpr) {
      canvas.width = CANVAS_W * dpr;
      canvas.height = CANVAS_H * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderScene(ctx, state.displayDoc, state.views, CANVAS_W, CANVAS_H, {
      selectedId: state.poseSession ? null : state.selectedId,
      hoverId: state.hoverId,
      playing: state.playing,
    });
    const pose = state.poseSession;
    if (pose?.solve) {
      renderPoseOverlay(
        ctx,
        pose.solve.overlay,
        pose.bone1,
        pose.bone2,
        CANVAS_W,
      );
    }
  }, [state]);

  const toCanvasPoint = (e: React.PointerEvent): Vec2 => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * CANVAS_W,
      y: ((e.clientY - rect.top) / rect.height) * CANVAS_H,
    };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const p = toCanvasPoint(e);
    const { views, displayDoc, selectedId, poseSession } = store.getState();

    // 摆姿会话：画布只用来放置橙色末端目标，不会移动骨头本身。
    if (poseSession) {
      gestureRef.current = { kind: 'pose-target' };
      store.setPoseTarget(clampCanvas(p));
      (e.target as Element).setPointerCapture(e.pointerId);
      return;
    }

    // 优先判断旋转手柄
    if (selectedId && views[selectedId]) {
      const selectedView = views[selectedId];
      if (hitRotateHandle(selectedView, p)) {
        const obj = displayDoc.objects[selectedId];
        const parentView = obj.parentId ? views[obj.parentId] : null;
        const parentRotation = parentView ? parentView.worldRotation : 0;
        gestureRef.current = {
          kind: 'rotate',
          id: selectedId,
          parentRotation,
        };
        store.beginDrag(`旋转 ${obj.name}`);
        (e.target as Element).setPointerCapture(e.pointerId);
        return;
      }
    }

    const hit = hitTest(displayDoc, views, p);
    if (!hit) {
      store.select(null);
      return;
    }
    store.select(hit.id);
    const obj = displayDoc.objects[hit.id];
    const parentView = obj.parentId ? views[obj.parentId] : null;
    // 父级世界矩阵的线性部分求逆：把屏幕位移换算为对象局部位移，
    // 这样在旋转过的父级下拖动，子对象也沿父级局部轴平移
    const parentWorld: Mat3 = parentView
      ? parentView.world
      : [1, 0, 0, 0, 1, 0, 0, 0, 1];
    let invLinear: Mat3;
    try {
      invLinear = invert([
        parentWorld[0], parentWorld[1], 0,
        parentWorld[3], parentWorld[4], 0,
        0, 0, 1,
      ]);
    } catch {
      invLinear = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    }
    gestureRef.current = {
      kind: 'translate',
      id: hit.id,
      startPointer: p,
      parentInvLinear: invLinear,
    };
    store.beginDrag(`拖动 ${obj.name}`);
    (e.target as Element).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = toCanvasPoint(e);
    const gesture = gestureRef.current;
    const s = store.getState();

    if (!gesture) {
      if (s.poseSession) return; // 摆姿态不显示悬停命中，避免视觉干扰
      const hit = hitTest(s.displayDoc, s.views, p);
      store.setHover(hit?.id ?? null);
      return;
    }

    if (gesture.kind === 'pose-target') {
      store.setPoseTarget(clampCanvas(p));
      return;
    }

    if (gesture.kind === 'translate') {
      const obj = s.displayDoc.objects[gesture.id];
      if (!obj) return;
      const dx = p.x - gesture.startPointer.x;
      const dy = p.y - gesture.startPointer.y;
      gesture.startPointer = p;
      // 屏幕位移 -> 父级局部坐标位移
      const localDelta = transformVector(gesture.parentInvLinear, { x: dx, y: dy });
      store.updateDrag((draft) => {
        const target = draft.objects[gesture.id];
        target.local.tx += localDelta.x;
        target.local.ty += localDelta.y;
      });
      return;
    }

    // rotate
    const view = s.views[gesture.id];
    if (!view) return;
    const origin = view.worldPosition;
    const pointerAngle = Math.atan2(p.y - origin.y, p.x - origin.x);
    const worldAngle = pointerAngle + Math.PI / 2; // 手柄在对象“上方”，补偿 90°
    const nextLocal = worldAngle - gesture.parentRotation;
    store.updateDrag((draft) => {
      draft.objects[gesture.id].local.rotation = nextLocal;
    });
  };

  const finishGesture = (e: React.PointerEvent) => {
    const gesture = gestureRef.current;
    if (gesture) {
      // 摆姿目标是预览，不需要结束拖拽事务（它从不进入历史）
      if (gesture.kind !== 'pose-target') store.endDrag();
      gestureRef.current = null;
    }
    try {
      (e.target as Element).releasePointerCapture(e.pointerId);
    } catch {
      // 指针已释放时忽略
    }
  };

  return (
    <div className="canvas-wrap">
      <canvas
        ref={canvasRef}
        className="stage"
        style={{ aspectRatio: `${CANVAS_W} / ${CANVAS_H}` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishGesture}
        onPointerCancel={() => {
          store.cancelDrag();
          gestureRef.current = null;
        }}
      />
      <p className="canvas-hint">
        画布逻辑尺寸 {CANVAS_W}×{CANVAS_H}，屏幕坐标系：x 向右、y 向下，旋转正值为顺时针。
        {state.poseSession
          ? '摆姿中：在画布上点击/拖动放置橙色末端目标，绿色为合法肘候选，红色虚线为地面；确认或取消在右侧面板。'
          : '拖部件移动 · 拖顶部圆点旋转 · 背景不参与画布拾取（从对象树选中）。'}
      </p>
    </div>
  );
}
