import { describe, expect, it, vi, afterEach } from 'vitest';
import { WorkbenchStore } from './store';
import { computeViews } from './scene';

afterEach(() => {
  vi.useRealTimers();
});

function wristWorld(store: WorkbenchStore, handId = 'hand-l') {
  return store.getViews()[handId].worldPosition;
}

describe('摆姿会话：预览不写帧，确认才一次提交', () => {
  it('开启会话只初始化目标，不修改编辑源文档、不产生历史', () => {
    const store = new WorkbenchStore();
    const before = JSON.stringify(store.getDoc());
    const canUndo = store.getState().canUndo;
    const res = store.beginPose('hand-l');
    expect(res.ok).toBe(true);
    expect(store.getState().poseSession).not.toBeNull();
    expect(JSON.stringify(store.getDoc())).toBe(before);
    expect(store.getState().canUndo).toBe(canUndo);
    // 目标初始化为当前腕点（会话开启即可确认，姿态不变）
    const session = store.getState().poseSession!;
    expect(session.targetWorld).toEqual(wristWorld(store));
    expect(session.canConfirm).toBe(true);
  });

  it('拖动目标只改显示（预览），确认后一次性提交并只留一条历史', () => {
    const store = new WorkbenchStore();
    const docBefore = JSON.stringify(store.getDoc().objects);
    expect(store.beginPose('hand-l').ok).toBe(true);
    const arm = store.getState().poseSession!.solve!.arm;
    const target = { x: arm.root.x + 60, y: arm.root.y + 40 };
    store.setPoseTarget(target);

    // 预览：显示文档变了，编辑源文档没变
    expect(store.getState().displayDoc).not.toBe(store.getDoc());
    expect(JSON.stringify(store.getDoc().objects)).toBe(docBefore);
    const previewWrist = wristWorld(store);
    expect(previewWrist.x).toBeCloseTo(target.x, 5);
    expect(previewWrist.y).toBeCloseTo(target.y, 5);

    const undoBefore = store.getState().undoLabel;
    const confirm = store.confirmPose();
    expect(confirm.ok).toBe(true);
    expect(store.getState().poseSession).toBeNull();
    // 提交后的腕点与预览一致（同一求解结果）
    const finalWrist = wristWorld(store);
    expect(finalWrist.x).toBeCloseTo(previewWrist.x, 6);
    expect(finalWrist.y).toBeCloseTo(previewWrist.y, 6);
    expect(store.getState().undoLabel).toBe('摆姿 左上臂');
    expect(store.getState().undoLabel).not.toBe(undoBefore);

    // 一次撤销回到摆姿前
    store.undo();
    expect(JSON.stringify(store.getDoc().objects)).toBe(docBefore);
  });

  it('取消恢复会话开始前的姿态，且不产生历史/不改文档', () => {
    const store = new WorkbenchStore();
    const docBefore = JSON.stringify(store.getDoc().objects);
    const canUndo = store.getState().canUndo;
    store.beginPose('hand-l');
    const arm = store.getState().poseSession!.solve!.arm;
    store.setPoseTarget({ x: arm.root.x + 80, y: arm.root.y - 20 });
    store.cancelPose();
    expect(store.getState().poseSession).toBeNull();
    expect(JSON.stringify(store.getDoc().objects)).toBe(docBefore);
    expect(store.getState().canUndo).toBe(canUndo);
    expect(store.getState().displayDoc).toBe(store.getDoc());
  });

  it('撤销确认后，重做回到确认姿态', () => {
    const store = new WorkbenchStore();
    store.beginPose('hand-l');
    const arm = store.getState().poseSession!.solve!.arm;
    store.setPoseTarget({ x: arm.root.x + 50, y: arm.root.y + 50 });
    store.confirmPose();
    const committed = {
      upper: store.getDoc().objects['upper-arm-l'].local.rotation,
      forearm: store.getDoc().objects['forearm-l'].local.rotation,
    };
    store.undo();
    store.redo();
    expect(store.getDoc().objects['upper-arm-l'].local.rotation).toBeCloseTo(committed.upper, 9);
    expect(store.getDoc().objects['forearm-l'].local.rotation).toBeCloseTo(committed.forearm, 9);
  });

  it('写关键帧选项：确认时两段旋转关键帧来自同一求解结果', () => {
    const store = new WorkbenchStore();
    store.beginPose('hand-l');
    const arm = store.getState().poseSession!.solve!.arm;
    store.setPoseTarget({ x: arm.root.x + 70, y: arm.root.y + 30 });
    store.setPoseOptions({ writeKeyframe: true });
    expect(store.confirmPose().ok).toBe(true);

    const upper = store.getDoc().objects['upper-arm-l'];
    const forearm = store.getDoc().objects['forearm-l'];
    expect(upper.keyframes).toHaveLength(1);
    expect(forearm.keyframes).toHaveLength(1);
    // 关键帧旋转值 = 提交后的局部旋转值（同一结果）
    expect(upper.keyframes[0].values.rotation).toBeCloseTo(upper.local.rotation, 9);
    expect(forearm.keyframes[0].values.rotation).toBeCloseTo(forearm.local.rotation, 9);
    // 播放到同一时刻，采样得到的旋转与关键帧一致
    const sampled = computeViews(
      (() => {
        store.seek(0);
        return store.getState().displayDoc;
      })(),
    );
    expect(sampled['upper-arm-l'].local.rotation).toBeCloseTo(upper.local.rotation, 9);
  });
});

describe('摆姿会话：不可达/退化/出界不提交', () => {
  it('目标超出臂展：保留最后合法姿态、不伸骨、不可确认', () => {
    const store = new WorkbenchStore();
    store.beginPose('hand-l');
    const arm = store.getState().poseSession!.solve!.arm;
    const keep = store.getState().poseSession!.lastValidRotations!;
    store.setPoseTarget({ x: arm.root.x + 1000, y: arm.root.y });
    const s = store.getState().poseSession!;
    expect(s.solve!.result.status).toBe('out-of-reach');
    expect(s.canConfirm).toBe(false);
    // 幽灵骨架保持最后合法姿态（与 keep 一致），不是被拉直的骨头
    expect(s.solve!.overlay.ghostWrist).not.toBeNull();
    const before = JSON.stringify(store.getDoc().objects);
    const res = store.confirmPose();
    expect(res.ok).toBe(false);
    // 会话仍在，文档不变
    expect(store.getState().poseSession).not.toBeNull();
    expect(JSON.stringify(store.getDoc().objects)).toBe(before);
    expect(keep.forearm).toBe(0);
  });

  it('目标与根重合：退化输入，提示调整且不可确认', () => {
    const store = new WorkbenchStore();
    store.beginPose('hand-l');
    const arm = store.getState().poseSession!.solve!.arm;
    store.setPoseTarget({ x: arm.root.x, y: arm.root.y });
    const s = store.getState().poseSession!;
    expect(s.solve!.result.status).toBe('degenerate');
    expect(s.canConfirm).toBe(false);
    expect(s.solve!.result.note).toContain('重合');
  });

  it('目标出界会被标记（targetInCanvas=false）但仍按求解结果判定', () => {
    const store = new WorkbenchStore();
    store.beginPose('hand-l');
    store.setPoseTarget({ x: -40, y: 300 });
    expect(store.getState().poseSession!.targetInCanvas).toBe(false);
    store.setPoseTarget({ x: 480, y: 300 });
    expect(store.getState().poseSession!.targetInCanvas).toBe(true);
  });

  it('根点父级非均匀缩放：开启会话被拒绝并给出原因', () => {
    const store = new WorkbenchStore();
    store.setLocalProp('torso', 'scaleX', 1.5, true);
    store.setLocalProp('torso', 'scaleY', 0.7, true);
    const res = store.beginPose('hand-l');
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('非均匀缩放');
    expect(store.getState().poseSession).toBeNull();
    expect(store.getState().lastError).toContain('无法开启摆姿');
  });

  it('根在均匀缩放父下：可精确到达，确认后撤销还原（骨长按画布等比）', () => {
    const store = new WorkbenchStore();
    store.setLocalProp('torso', 'scaleX', 1.8, true);
    store.setLocalProp('torso', 'scaleY', 1.8, true);
    const before = JSON.stringify(store.getDoc().objects);
    expect(store.beginPose('hand-l').ok).toBe(true);
    const session = store.getState().poseSession!;
    expect(session.bone1).toBeCloseTo(92 * 1.8, 6);
    expect(session.scaledParent).toBe(true);
    const arm = session.solve!.arm;
    const target = { x: arm.root.x + 100, y: arm.root.y + 50 };
    store.setPoseTarget(target);
    expect(store.getState().poseSession!.canConfirm).toBe(true);
    const wrist = wristWorld(store);
    expect(wrist.x).toBeCloseTo(target.x, 4);
    expect(wrist.y).toBeCloseTo(target.y, 4);

    store.confirmPose();
    store.undo();
    expect(JSON.stringify(store.getDoc().objects)).toBe(before);
  });

  it('普通编辑会结束摆姿会话（避免预览与提交竞争）', () => {
    const store = new WorkbenchStore();
    store.beginPose('hand-l');
    expect(store.getState().poseSession).not.toBeNull();
    store.setLocalProp('pelvis', 'tx', 100, true);
    expect(store.getState().poseSession).toBeNull();
  });

  it('撤销/重做/拖动时间轴都会结束摆姿预览，避免采样覆盖预览', () => {
    const store = new WorkbenchStore();
    store.setLocalProp('pelvis', 'tx', 10, true);
    for (const act of ['undo', 'redo', 'seek'] as const) {
      store.beginPose('hand-l');
      expect(store.getState().poseSession).not.toBeNull();
      if (act === 'undo') store.undo();
      else if (act === 'redo') store.redo();
      else store.seek(0.5);
      expect(store.getState().poseSession).toBeNull();
      expect(store.getState().displayDoc).not.toBeUndefined();
    }
  });

  it('撤销/重做不可达：确认被限位排除时返回原因而不写历史', () => {
    const store = new WorkbenchStore();
    store.beginPose('hand-l');
    const arm = store.getState().poseSession!.solve!.arm;
    // 把肩角限制到一个与目标方向完全不符的区间
    store.setPoseOptions({
      limits: { shoulder: [Math.PI * 0.4, Math.PI * 0.6], elbow: [-Math.PI, Math.PI] },
    });
    store.setPoseTarget({ x: arm.root.x + 100, y: arm.root.y });
    const s = store.getState().poseSession!;
    expect(s.solve!.result.status).toBe('blocked');
    const canUndo = store.getState().canUndo;
    const res = store.confirmPose();
    expect(res.ok).toBe(false);
    expect(store.getState().canUndo).toBe(canUndo);
  });
});
