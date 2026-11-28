import { describe, expect, it } from 'vitest';
import { createInitialDocument } from './character';
import { computeViews } from './scene';
import { degToRad } from './pose';
import type { PoseOptions } from './poseScene';
import {
  buildPosePreviewDoc,
  defaultPoseOptions,
  forwardKinematics,
  inspectPoseArm,
  posePointToWorld,
  solvePoseArm,
  worldToPoseTarget,
} from './poseScene';

function setup() {
  const doc = createInitialDocument();
  const views = computeViews(doc);
  return { doc, views };
}

function opts(over: Partial<PoseOptions> = {}): PoseOptions {
  // 地面线用画布世界坐标 y（向下为正）；默认放到画布底部以下的“无限低”
  return { ...defaultPoseOptions(), groundY: 100000, ...over };
}

describe('摆姿场景换算：骨长、末端与同一求解结果', () => {
  it('骨长取自画布实际长度（上臂 92 / 前臂 84），根在肩点', () => {
    const { doc, views } = setup();
    const arm = inspectPoseArm(doc, views, 'upper-arm-l');
    expect('error' in arm).toBe(false);
    if ('error' in arm) return;
    expect(arm.upperId).toBe('upper-arm-l');
    expect(arm.forearmId).toBe('forearm-l');
    expect(arm.handId).toBe('hand-l');
    expect(arm.bone1).toBeCloseTo(92, 9);
    expect(arm.bone2).toBeCloseTo(84, 9);
    expect(arm.root).toEqual(views['upper-arm-l'].worldPosition);
  });

  it('求解后由同一结果生成的预览：末端精确到达目标，两段骨长不变', () => {
    const { doc, views } = setup();
    const arm = inspectPoseArm(doc, views, 'upper-arm-l');
    if ('error' in arm) throw new Error(arm.error);
    const target = { x: arm.root.x + 60, y: arm.root.y + 40 };
    const solve = solvePoseArm(doc, views, 'upper-arm-l', target, opts());
    if ('error' in solve) throw new Error(solve.error);
    expect(solve.result.targetReached).toBe(true);
    const preview = buildPosePreviewDoc(
      doc,
      arm.upperId,
      arm.forearmId,
      solve.localRotations!,
    );
    const pv = computeViews(preview);
    const wrist = pv[arm.handId].worldPosition;
    const elbow = pv[arm.forearmId].worldPosition;
    expect(wrist.x).toBeCloseTo(target.x, 6);
    expect(wrist.y).toBeCloseTo(target.y, 6);
    expect(Math.hypot(elbow.x - arm.root.x, elbow.y - arm.root.y)).toBeCloseTo(92, 6);
    expect(Math.hypot(wrist.x - elbow.x, wrist.y - elbow.y)).toBeCloseTo(84, 6);
    // 幽灵骨架与预览一致
    expect(solve.overlay.ghostWrist!.x).toBeCloseTo(wrist.x, 6);
    expect(solve.overlay.ghostWrist!.y).toBeCloseTo(wrist.y, 6);
  });

  it('画布 y 向下 ↔ 局部数学 y 向上 的转换互为逆运算', () => {
    const root = { x: 100, y: 200 };
    const world = { x: 150, y: 150 };
    const math = worldToPoseTarget(root, world);
    expect(math).toEqual({ x: 50, y: 50 });
    expect(posePointToWorld(root, math)).toEqual(world);
  });

  it('地面线以世界 y 提供：根下方地面会排除下侧解', () => {
    const { doc, views } = setup();
    const arm = inspectPoseArm(doc, views, 'upper-arm-l');
    if ('error' in arm) throw new Error(arm.error);
    // 目标在根正右方；下侧解肘在根下方，地面设在根下 10px 会排除它
    const target = { x: arm.root.x + 100, y: arm.root.y };
    const solve = solvePoseArm(doc, views, 'upper-arm-l', target, opts({ groundY: arm.root.y + 10 }));
    if ('error' in solve) throw new Error(solve.error);
    const b = solve.result.candidates.find((c) => c.id === 'B');
    // A 在数学上方 = 画布上方；B 在画布下方。地面在根下方 10，B 的肘下探更深。
    expect(b?.valid ?? false).toBe(false);
    expect(b?.invalidCodes).toContain('ground');
  });

  it('根点父级为均匀缩放时骨长等比、仍精确到达；带旋转也正确换算', () => {
    const { doc: base } = setup();
    const doc = structuredClone(base);
    doc.objects['torso'].local.rotation = 0.6;
    doc.objects['torso'].local.scaleX = 1.7;
    doc.objects['torso'].local.scaleY = 1.7;
    const views = computeViews(doc);
    const arm = inspectPoseArm(doc, views, 'upper-arm-l');
    if ('error' in arm) throw new Error(arm.error);
    expect(arm.scaledParent).toBe(true);
    expect(arm.bone1).toBeCloseTo(92 * 1.7, 6);
    expect(arm.parentRotation).toBeCloseTo(0.6, 9);

    const target = { x: arm.root.x + 90, y: arm.root.y - 30 };
    const solve = solvePoseArm(doc, views, 'upper-arm-l', target, opts());
    if ('error' in solve) throw new Error(solve.error);
    expect(solve.result.targetReached).toBe(true);
    const preview = buildPosePreviewDoc(doc, arm.upperId, arm.forearmId, solve.localRotations!);
    const wrist = computeViews(preview)[arm.handId].worldPosition;
    expect(wrist.x).toBeCloseTo(target.x, 5);
    expect(wrist.y).toBeCloseTo(target.y, 5);
  });

  it('根点父级非均匀缩放/镜像/零缩放时拒绝并说明原因', () => {
    const { doc, views } = setup();
    const nonUniform = structuredClone(doc);
    nonUniform.objects['torso'].local.scaleX = 1.5;
    expect(inspectPoseArm(nonUniform, computeViews(nonUniform), 'upper-arm-l')).toHaveProperty('error');

    const mirrored = structuredClone(doc);
    mirrored.objects['torso'].local.scaleX = -1;
    expect(inspectPoseArm(mirrored, computeViews(mirrored), 'upper-arm-l')).toHaveProperty('error');

    const zero = structuredClone(doc);
    zero.objects['torso'].local.scaleX = 0;
    zero.objects['torso'].local.scaleY = 0;
    expect(inspectPoseArm(zero, computeViews(zero), 'upper-arm-l')).toHaveProperty('error');

    expect('error' in inspectPoseArm(doc, views, 'upper-arm-l')).toBe(false);
  });

  it('上臂自身非均匀缩放会拒绝；均匀缩放正常且精确到达', () => {
    // 非均匀自缩放：前臂旋转会把骨拉成椭圆，必须拒绝
    const { doc } = setup();
    const skewed = structuredClone(doc);
    skewed.objects['upper-arm-l'].local.scaleX = 1.5;
    skewed.objects['upper-arm-l'].local.scaleY = 0.5;
    const rejected = inspectPoseArm(skewed, computeViews(skewed), 'upper-arm-l');
    expect('error' in rejected && rejected.error).toContain('上臂自身缩放');

    // 均匀自缩放：骨长等比、精确到达
    const uniform = structuredClone(doc);
    uniform.objects['upper-arm-l'].local.scaleX = 2;
    uniform.objects['upper-arm-l'].local.scaleY = 2;
    const uViews = computeViews(uniform);
    const arm = inspectPoseArm(uniform, uViews, 'upper-arm-l');
    if ('error' in arm) throw new Error(arm.error);
    expect(arm.bone1).toBeCloseTo(184, 6);
    const target = { x: arm.root.x + 100, y: arm.root.y + 80 };
    const solve = solvePoseArm(uniform, uViews, 'upper-arm-l', target, opts());
    if ('error' in solve) throw new Error(solve.error);
    expect(solve.result.targetReached).toBe(true);
    const wrist = computeViews(
      buildPosePreviewDoc(uniform, arm.upperId, arm.forearmId, solve.localRotations!),
    )[arm.handId].worldPosition;
    expect(wrist.x).toBeCloseTo(target.x, 5);
    expect(wrist.y).toBeCloseTo(target.y, 5);
  });

  it('非手部对象无法进入摆姿', () => {
    const { doc, views } = setup();
    const r = inspectPoseArm(doc, views, 'torso');
    expect('error' in r).toBe(true);
  });

  it('未到目标：幽灵骨架保持最后合法姿态，不伸骨', () => {
    const { doc, views } = setup();
    const arm = inspectPoseArm(doc, views, 'upper-arm-l');
    if ('error' in arm) throw new Error(arm.error);
    const last = { upper: 0.4, forearm: -0.9 };
    const target = { x: arm.root.x + 1000, y: arm.root.y };
    const solve = solvePoseArm(doc, views, 'upper-arm-l', target, opts(), last);
    if ('error' in solve) throw new Error(solve.error);
    expect(solve.result.status).toBe('out-of-reach');
    const fk = forwardKinematics(arm, last);
    expect(solve.overlay.ghostElbow!.x).toBeCloseTo(fk.elbow.x, 9);
    expect(solve.overlay.ghostWrist!.y).toBeCloseTo(fk.wrist.y, 9);
    // 幽灵手腕到根的距离仍为 L1（不与不可达目标重合）
    const d = Math.hypot(
      solve.overlay.ghostWrist!.x - arm.root.x,
      solve.overlay.ghostWrist!.y - arm.root.y,
    );
    expect(d).toBeLessThanOrEqual(arm.bone1 + arm.bone2 + 1e-6);
    expect(solve.overlay.reached).toBe(false);
  });

  it('近伸直时延续会话弯向（preferredBend 透传）', () => {
    const { doc, views } = setup();
    const arm = inspectPoseArm(doc, views, 'upper-arm-l');
    if ('error' in arm) throw new Error(arm.error);
    // 目标放在极接近满臂展处（偏差约 0.4°，落在近伸直阈值内）
    const nearMax = arm.bone1 + arm.bone2 - 0.001;
    const target = { x: arm.root.x, y: arm.root.y - nearMax };
    const solve = solvePoseArm(doc, views, 'upper-arm-l', target, opts({ limits: { shoulder: [degToRad(-180), degToRad(180)], elbow: [degToRad(-180), degToRad(180)] } }), null, -1);
    if ('error' in solve) throw new Error(solve.error);
    expect(solve.result.nearStraight).toBe(true);
    expect(solve.result.selected!.bendSign).toBe(-1);
  });
});
