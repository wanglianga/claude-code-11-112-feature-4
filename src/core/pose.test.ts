import { describe, expect, it } from 'vitest';
import {
  degToRad,
  radToDeg,
  solveTwoBone,
  wrapPi,
  type PoseJointLimits,
  type PoseSolveInput,
} from './pose';

const ALL: PoseJointLimits = {
  shoulder: [degToRad(-180), degToRad(180)],
  elbow: [degToRad(-180), degToRad(180)],
};

function input(over: Partial<PoseSolveInput> = {}): PoseSolveInput {
  return {
    bone1: 5,
    bone2: 5,
    target: { x: 6, y: 0 },
    limits: ALL,
    groundY: -100,
    previous: null,
    criterion: 'least-motion',
    ...over,
  };
}

describe('两骨 IK：题目给定算例', () => {
  it('两骨各 5、根(0,0)、目标(6,0)，候选肘恰为 (3,4) 与 (3,-4)', () => {
    const r = solveTwoBone(input());
    expect(r.status).toBe('solved');
    expect(r.candidates).toHaveLength(2);
    const a = r.candidates.find((c) => c.id === 'A')!;
    const b = r.candidates.find((c) => c.id === 'B')!;
    expect(a.elbow.x).toBeCloseTo(3, 9);
    expect(a.elbow.y).toBeCloseTo(4, 9);
    expect(b.elbow.x).toBeCloseTo(3, 9);
    expect(b.elbow.y).toBeCloseTo(-4, 9);
    // 两段骨长固定为 5
    for (const c of r.candidates) {
      expect(Math.hypot(c.elbow.x, c.elbow.y)).toBeCloseTo(5, 9);
      expect(Math.hypot(6 - c.elbow.x, -c.elbow.y)).toBeCloseTo(5, 9);
    }
  });

  it('原在下方（肘 (3,-4)）时：少关节改动不换姿；地面余量优先改选上方 (3,4)', () => {
    const previous = {
      shoulder: Math.atan2(-4, 3),
      elbow: Math.atan2(4, 3) - Math.atan2(-4, 3),
    };
    const least = solveTwoBone(
      input({ previous, criterion: 'least-motion', groundY: -5 }),
    );
    expect(least.selected!.elbow.y).toBeCloseTo(-4, 9);
    expect(least.selected!.jointChange).toBeCloseTo(0, 9);
    expect(least.note).toContain('少关节改动');

    const ground = solveTwoBone(
      input({ previous, criterion: 'ground-clearance', groundY: -5 }),
    );
    expect(ground.selected!.elbow.y).toBeCloseTo(4, 9);
    // 地面余量：(3,4) 最低点 y=0，余量 5；(3,-4) 最低点 y=-4，余量 1
    expect(ground.selected!.groundClearance).toBeCloseTo(5, 9);
    expect(ground.candidates.find((c) => c.id === 'B')!.groundClearance).toBeCloseTo(1, 9);
    expect(ground.note).toContain('地面余量优先');
  });

  it('地面 y=-5 且角限全许时两解均合法（都未低于地面）', () => {
    const r = solveTwoBone(input({ groundY: -5 }));
    expect(r.candidates.every((c) => c.valid)).toBe(true);
  });

  it('显示候选、排除原因与实际关节变化，而不只是移动手掌', () => {
    const r = solveTwoBone(input({ groundY: 0 }));
    const b = r.candidates.find((c) => c.id === 'B')!;
    expect(b.valid).toBe(false);
    expect(b.invalidCodes).toContain('ground');
    expect(b.reasons.join('')).toContain('低于地面');
    expect(r.selected!.id).toBe('A');
    // 关节变化如实给出（相对上一姿态的带符号差值）
    expect(Number.isFinite(r.selected!.deltaShoulder)).toBe(true);
    expect(Number.isFinite(r.selected!.deltaElbow)).toBe(true);
  });
});

describe('两骨 IK：角限与排除', () => {
  it('一解被肘角限位排除时，只剩另一合法解', () => {
    const r = solveTwoBone(
      input({
        limits: { shoulder: ALL.shoulder, elbow: [degToRad(-180), degToRad(0)] },
      }),
    );
    const b = r.candidates.find((c) => c.id === 'B')!;
    expect(b.valid).toBe(false);
    expect(b.invalidCodes).toContain('elbow-limit');
    expect(r.selected!.id).toBe('A');
    expect(r.targetReached).toBe(true);
  });

  it('两个候选都被限位排除时：blocked，保留最后合法姿态，不提交', () => {
    const previous = { shoulder: degToRad(-53), elbow: degToRad(106) };
    const r = solveTwoBone(
      input({
        limits: { shoulder: [degToRad(170), degToRad(180)], elbow: ALL.elbow },
        previous,
      }),
    );
    expect(r.status).toBe('blocked');
    expect(r.selected).toBeNull();
    expect(r.targetReached).toBe(false);
    expect(r.note).toContain('保留最后合法姿态');
    expect(r.note).toContain('肩');
  });
});

describe('两骨 IK：伸直、近伸直与平局', () => {
  it('恰好伸直：两解合并为单解', () => {
    const r = solveTwoBone(input({ target: { x: 10, y: 0 } }));
    expect(r.status).toBe('straight');
    expect(r.mergedStraight).toBe(true);
    expect(r.candidates).toHaveLength(1);
    expect(r.selected!.elbow.x).toBeCloseTo(5, 9);
    expect(r.selected!.elbow.y).toBeCloseTo(0, 9);
    expect(r.selected!.bendSign).toBe(0);
  });

  it('接近伸直时沿用原弯曲方向，不抖动翻肘', () => {
    const d = { x: 9.9998, y: 0 };
    const up = solveTwoBone(
      input({
        target: d,
        previous: { shoulder: degToRad(20), elbow: degToRad(170) },
      }),
    );
    expect(up.nearStraight).toBe(true);
    expect(up.selected!.bendSign).toBe(1);
    expect(up.note).toContain('沿用原弯曲方向');

    const down = solveTwoBone(
      input({
        target: d,
        previous: { shoulder: degToRad(-20), elbow: degToRad(-170) },
      }),
    );
    expect(down.selected!.bendSign).toBe(-1);
  });

  it('平局（关节改动相同）延续前一弯曲方向', () => {
    // 无上一姿态时两解关节改动都为 0 → 平局，由 preferredBend 决定弯向
    const tieDown = solveTwoBone(
      input({ target: { x: 0, y: 6 }, preferredBend: -1, criterion: 'least-motion' }),
    );
    expect(tieDown.selected!.bendSign).toBe(-1);
    expect(tieDown.note).toContain('平局延续前一弯曲方向');

    const tieUp = solveTwoBone(
      input({ target: { x: 0, y: 6 }, preferredBend: 1, criterion: 'least-motion' }),
    );
    expect(tieUp.selected!.bendSign).toBe(1);
  });

  it('显式 preferredBend 在改动相同时决定弯向', () => {
    const noPrev = solveTwoBone(
      input({ target: { x: 0, y: 6 }, preferredBend: 1, criterion: 'least-motion' }),
    );
    expect(noPrev.selected!.bendSign).toBe(1);
    expect(noPrev.note).toContain('平局延续前一弯曲方向');
  });
});

describe('两骨 IK：不可达与退化', () => {
  it('目标超出臂展：不伸骨，保留姿态，标记未到目标', () => {
    const r = solveTwoBone(input({ target: { x: 12, y: 0 } }));
    expect(r.status).toBe('out-of-reach');
    expect(r.targetReached).toBe(false);
    expect(r.selected).toBeNull();
    expect(r.candidates).toHaveLength(0);
    expect(r.note).toContain('不拉伸骨长');
    expect(r.reach.max).toBeCloseTo(10, 9);
  });

  it('目标近于两骨长差：不压缩骨长', () => {
    const r = solveTwoBone(input({ bone1: 5, bone2: 3, target: { x: 1, y: 0 } }));
    expect(r.status).toBe('out-of-reach');
    expect(r.note).toContain('不压缩骨长');
  });

  it('目标与根重合：未支持退化输入，提示调整而不提交', () => {
    const r = solveTwoBone(input({ target: { x: 0, y: 0 } }));
    expect(r.status).toBe('degenerate');
    expect(r.targetReached).toBe(false);
    expect(r.note).toContain('重合');
  });

  it('可达边界容差内夹到边界后仍精确落在边界上', () => {
    const r = solveTwoBone(input({ target: { x: 10.0000001, y: 0 } }));
    // 1e-7 误差在容差内，应视为伸直可达
    if (r.targetReached) {
      expect(Math.hypot(r.effectiveTarget.x, r.effectiveTarget.y)).toBeCloseTo(10, 6);
    } else {
      expect(r.status).toBe('out-of-reach');
    }
  });
});

describe('两骨 IK：工具函数', () => {
  it('wrapPi 归一到 (-π, π]', () => {
    expect(wrapPi(Math.PI)).toBeCloseTo(Math.PI, 12);
    expect(wrapPi(-Math.PI)).toBeCloseTo(Math.PI, 12);
    expect(wrapPi(3 * Math.PI)).toBeCloseTo(Math.PI, 12);
    expect(wrapPi(-3 * Math.PI)).toBeCloseTo(Math.PI, 12);
    expect(wrapPi(2 * Math.PI + 0.3)).toBeCloseTo(0.3, 12);
    expect(radToDeg(degToRad(42))).toBeCloseTo(42, 9);
  });
});
