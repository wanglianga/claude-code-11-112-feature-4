import type { Vec2 } from './math2d';

/**
 * 两骨摆姿求解器（纯数学，无场景依赖）。
 *
 * 坐标系约定（与 README 的“局部数学坐标”一致）：
 * - 根点位于 (0, 0)，x 向右、**y 向上**（数学坐标，不是画布屏幕坐标）；
 * - 第一段骨长 L1（根 → 肘），第二段骨长 L2（肘 → 末端）；
 * - 肩角 = 第一段方向相对水平（+x）的角度，单位弧度、逆时针为正；
 * - 肘角 = 第二段相对第一段的方向差，逆时针为正；
 * - 地面线是水平线 y = groundY，要求两段骨都不得低于该线。
 *
 * 求解流程：
 * 1. 以根为圆心半径 L1、以末端为圆心半径 L2 求两圆交点，作为两个肘候选；
 * 2. 逐个校验肩角/肘角限位，以及“根-肘-末端”三段点的最低 y 不低于地面；
 * 3. 依据主准则（少关节改动 / 地面余量优先）在合法候选中选择；
 * 4. 平局时延续前一弯曲方向；接近伸直时沿用原弯向，避免抖动翻肘；
 * 5. 恰好伸直（两解重合）时合并为单解；
 * 6. 目标与根重合属于未支持退化输入；其余不可达/被限位全部排除时保留最后合法姿态。
 */

export type PoseCriterion = 'least-motion' | 'ground-clearance';

export type PoseStatus = 'solved' | 'straight' | 'out-of-reach' | 'degenerate' | 'blocked';

export type CandidateInvalidCode = 'shoulder-limit' | 'elbow-limit' | 'ground';

export interface PoseJointLimits {
  /** 肩角区间（弧度，相对水平，逆时针为正） */
  shoulder: [number, number];
  /** 肘角区间（弧度，相对第一段，逆时针为正） */
  elbow: [number, number];
}

export interface PosePreviousAngles {
  shoulder: number;
  elbow: number;
}

export interface PoseSolveInput {
  bone1: number;
  bone2: number;
  /** 末端目标（局部数学坐标，y 向上） */
  target: Vec2;
  limits: PoseJointLimits;
  /** 地面线 y（局部数学坐标） */
  groundY: number;
  /** 摆姿起点（上一次合法姿态），用于“少关节改动 / 平局弯向” */
  previous?: PosePreviousAngles | null;
  /**
   * 当前偏向的弯曲方向（+1/-1/0）。用于平局与近伸直时延续弯向；
   * 缺省取 previous.elbow 的符号。
   */
  preferredBend?: -1 | 0 | 1;
  criterion: PoseCriterion;
  /** 认为是“恰好伸直”的容差（默认随骨长缩放） */
  straightEps?: number;
  /** 接近伸直时沿用原弯向的角度阈值（弧度） */
  nearStraightAngle?: number;
}

export interface PoseCandidate {
  /** A / B（A 恒在目标方向逆时针一侧，B 在顺时针一侧；目标水平时 A 即上侧） */
  id: 'A' | 'B';
  branch: 1 | -1;
  elbow: Vec2;
  shoulderAngle: number;
  elbowAngle: number;
  /** 肘角符号：+1 逆时针弯曲、-1 顺时针弯曲、0 伸直 */
  bendSign: -1 | 0 | 1;
  /** 相对目标方向的侧向标签（上侧/下侧/伸直） */
  sideLabel: string;
  /** 两段骨的最低点相对地面的余量（>=0 表示未低于地面） */
  groundClearance: number;
  /** 与摆姿起点相比的关节变化量（|Δ肩角| + |Δ肘角|，弧度） */
  jointChange: number;
  /** 相对摆姿起点的肩角变化（弧度，带符号） */
  deltaShoulder: number;
  /** 相对摆姿起点的肘角变化（弧度，带符号） */
  deltaElbow: number;
  valid: boolean;
  reasons: string[];
  invalidCodes: CandidateInvalidCode[];
}

export interface PoseReach {
  min: number;
  max: number;
  distance: number;
}

export interface PoseSolveResult {
  status: PoseStatus;
  candidates: PoseCandidate[];
  selected: PoseCandidate | null;
  /** 实际输入的末端目标（局部数学坐标） */
  target: Vec2;
  /** 求解实际使用的末端位置（仅在容差内被夹到可达边界时与 target 有极小差异） */
  effectiveTarget: Vec2;
  /** 是否真正到达目标（不可达 / 被排除时为 false） */
  targetReached: boolean;
  /** 两解是否因恰好伸直而合并 */
  mergedStraight: boolean;
  /** 是否处于接近伸直、按原弯向取解的区间 */
  nearStraight: boolean;
  note: string;
  reach: PoseReach;
}

const TWO_PI = Math.PI * 2;

/** 把角度归一化到 (-π, π] */
export function wrapPi(angle: number): number {
  let a = angle % TWO_PI;
  if (a <= -Math.PI) a += TWO_PI;
  if (a > Math.PI) a -= TWO_PI;
  return a;
}

export function radToDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

export function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * 角度 angle 是否落在 [min, max] 内。
 * 区间以 min 为起点逆时针展开，允许宽度 0..2π、允许跨 ±π；
 * 宽度 >= 2π 视为全开。输入角度可超出 ±π（会先归一到相对 min 的 [0, 2π)）。
 */
export function angleInRange(angle: number, min: number, max: number): boolean {
  const span = max - min;
  if (span >= TWO_PI - 1e-12) return true;
  if (span < -1e-12) return false;
  const offset = ((((angle - min) % TWO_PI) + TWO_PI) % TWO_PI);
  return offset <= span + 1e-9;
}

function fmtDeg(rad: number): string {
  return `${radToDeg(rad).toFixed(1)}°`;
}

function signOf(x: number, eps = 1e-12): -1 | 0 | 1 {
  if (x > eps) return 1;
  if (x < -eps) return -1;
  return 0;
}

function formatRange(range: [number, number]): string {
  return `[${fmtDeg(range[0])}, ${fmtDeg(range[1])}]`;
}

interface RawCandidate {
  id: 'A' | 'B';
  branch: 1 | -1;
  elbow: Vec2;
  shoulderAngle: number;
  elbowAngle: number;
  sideLabel: string;
}

function buildCandidate(
  id: 'A' | 'B',
  branch: 1 | -1,
  elbow: Vec2,
  target: Vec2,
  dir: Vec2,
): RawCandidate {
  const shoulderAngle = Math.atan2(elbow.y, elbow.x);
  const secondAngle = Math.atan2(target.y - elbow.y, target.x - elbow.x);
  const elbowAngle = wrapPi(secondAngle - shoulderAngle);
  const cross = dir.x * elbow.y - dir.y * elbow.x;
  // A 恒为目标方向逆时针（左）侧，B 为顺时针（右）侧；目标水平时左=上、右=下。
  const sideLabel = Math.abs(cross) <= 1e-9 ? '伸直' : cross > 0 ? '左侧(逆时针)' : '右侧(顺时针)';
  return { id, branch, elbow, shoulderAngle, elbowAngle, sideLabel };
}

function evaluateCandidate(
  raw: RawCandidate,
  input: PoseSolveInput,
  effectiveTarget: Vec2,
): PoseCandidate {
  const { limits, groundY } = input;
  const reasons: string[] = [];
  const invalidCodes: CandidateInvalidCode[] = [];

  if (!angleInRange(raw.shoulderAngle, limits.shoulder[0], limits.shoulder[1])) {
    invalidCodes.push('shoulder-limit');
    reasons.push(
      `肩角 ${fmtDeg(raw.shoulderAngle)} 超出限位 ${formatRange(limits.shoulder)}`,
    );
  }
  if (!angleInRange(raw.elbowAngle, limits.elbow[0], limits.elbow[1])) {
    invalidCodes.push('elbow-limit');
    reasons.push(
      `肘角 ${fmtDeg(raw.elbowAngle)} 超出限位 ${formatRange(limits.elbow)}`,
    );
  }

  // 两段骨均为直线段，最低点必在端点（根、肘、末端）上。
  const minY = Math.min(0, raw.elbow.y, effectiveTarget.y);
  const groundClearance = minY - groundY;
  if (groundClearance < -1e-9) {
    invalidCodes.push('ground');
    reasons.push(
      `骨段低于地面 y=${groundY.toFixed(2)}（最低 y=${minY.toFixed(2)}，余量 ${groundClearance.toFixed(2)}）`,
    );
  }

  const prev = input.previous ?? null;
  const deltaShoulder = prev ? wrapPi(raw.shoulderAngle - prev.shoulder) : 0;
  const deltaElbow = prev ? wrapPi(raw.elbowAngle - prev.elbow) : 0;
  const jointChange = Math.abs(deltaShoulder) + Math.abs(deltaElbow);

  return {
    id: raw.id,
    branch: raw.branch,
    elbow: { ...raw.elbow },
    shoulderAngle: raw.shoulderAngle,
    elbowAngle: raw.elbowAngle,
    bendSign: signOf(raw.elbowAngle),
    sideLabel: raw.sideLabel,
    groundClearance,
    jointChange,
    deltaShoulder,
    deltaElbow,
    valid: reasons.length === 0,
    reasons,
    invalidCodes,
  };
}

function blownMessage(input: PoseSolveInput, bone1: number, bone2: number): string {
  const prev = input.previous;
  if (prev) {
    return `所有候选均被关节限位或地面排除，保留最后合法姿态（肩 ${fmtDeg(prev.shoulder)} / 肘 ${fmtDeg(prev.elbow)}）。`;
  }
  return `所有候选均被关节限位或地面排除（骨长 ${bone1.toFixed(2)} / ${bone2.toFixed(2)}），未生成新姿态。`;
}

export function solveTwoBone(input: PoseSolveInput): PoseSolveResult {
  const bone1 = Math.abs(input.bone1);
  const bone2 = Math.abs(input.bone2);
  const maxReach = bone1 + bone2;
  const minReach = Math.abs(bone1 - bone2);
  const scale = Math.max(maxReach, 1e-9);
  const target = { x: input.target.x, y: input.target.y };
  const distance = Math.hypot(target.x, target.y);
  const reach: PoseReach = { min: minReach, max: maxReach, distance };

  const straightEps = input.straightEps ?? 1e-6 * scale;
  const nearStraightAngle = input.nearStraightAngle ?? degToRad(1.2);
  const reachEps = 1e-6 * scale;
  const degenerateEps = 1e-6 * scale;

  const baseResult = (partial: Partial<PoseSolveResult>): PoseSolveResult => ({
    status: 'solved',
    candidates: [],
    selected: null,
    target,
    effectiveTarget: { ...target },
    targetReached: false,
    mergedStraight: false,
    nearStraight: false,
    note: '',
    reach,
    ...partial,
  });

  if (!(bone1 > 1e-9) || !(bone2 > 1e-9)) {
    return baseResult({
      status: 'degenerate',
      note: `骨长非法（L1=${bone1}, L2=${bone2}），请先恢复两段骨长再摆姿。`,
    });
  }

  // 目标与根重合：方向不确定，属于未支持的退化输入，提示调整而不提交。
  if (distance <= degenerateEps) {
    return baseResult({
      status: 'degenerate',
      note: '末端目标与根点重合，肘弯曲方向无法确定；请把目标拖离根点后再提交。',
    });
  }

  // 内外可达半径之外：不伸骨，保留最后合法姿态。
  if (distance > maxReach + reachEps) {
    return baseResult({
      status: 'out-of-reach',
      note: `目标距根 ${distance.toFixed(3)}，超出可达最大臂展 ${maxReach.toFixed(3)}；保留最后合法姿态，不拉伸骨长，红色标记为未到目标。`,
    });
  }
  if (distance < minReach - reachEps) {
    return baseResult({
      status: 'out-of-reach',
      note: `目标距根 ${distance.toFixed(3)}，小于两骨长差 ${minReach.toFixed(3)}；保留最后合法姿态，不压缩骨长，红色标记为未到目标。`,
    });
  }

  // 容差内夹到可达边界，避免边界抖动；记录实际使用的末端位置。
  const d = Math.min(Math.max(distance, minReach), maxReach);
  const dir = { x: target.x / distance, y: target.y / distance };
  const effectiveTarget = { x: dir.x * d, y: dir.y * d };

  const a = (bone1 * bone1 - bone2 * bone2 + d * d) / (2 * d);
  const hSq = bone1 * bone1 - a * a;
  const h = Math.sqrt(Math.max(0, hSq));
  const base = { x: dir.x * a, y: dir.y * a };
  const perp = { x: -dir.y * h, y: dir.x * h };

  const mergedStraight = h <= straightEps;
  const raws: RawCandidate[] = mergedStraight
    ? [buildCandidate('A', 1, base, effectiveTarget, dir)]
    : [
        buildCandidate('A', 1, { x: base.x + perp.x, y: base.y + perp.y }, effectiveTarget, dir),
        buildCandidate('B', -1, { x: base.x - perp.x, y: base.y - perp.y }, effectiveTarget, dir),
      ];

  const candidates = raws.map((raw) => evaluateCandidate(raw, input, effectiveTarget));
  const valid = candidates.filter((c) => c.valid);

  if (valid.length === 0) {
    return baseResult({
      status: 'blocked',
      candidates,
      effectiveTarget,
      note: blownMessage(input, bone1, bone2),
    });
  }

  const prev = input.previous ?? null;
  const prevSign =
    input.preferredBend !== undefined ? input.preferredBend : prev ? signOf(prev.elbow) : 0;
  const nearStraight =
    candidates.length === 2 &&
    Math.abs(candidates[0].elbowAngle) <= nearStraightAngle &&
    Math.abs(candidates[1].elbowAngle) <= nearStraightAngle;

  const tieEps = 1e-6;
  let selected: PoseCandidate;
  let note: string;

  if (nearStraight && prevSign !== 0) {
    // 接近伸直：两解几乎重合，强行沿用原弯曲方向，避免抖动翻肘。
    selected =
      valid.find((c) => c.bendSign === prevSign) ??
      valid[0];
    note = `接近伸直：两解几乎重合，沿用原弯曲方向（肘角 ${prevSign > 0 ? '逆时针' : '顺时针'}），避免翻肘抖动。`;
  } else if (input.criterion === 'ground-clearance') {
    const sorted = [...valid].sort((x, y) => y.groundClearance - x.groundClearance);
    selected = sorted[0];
    if (
      sorted.length > 1 &&
      Math.abs(sorted[0].groundClearance - sorted[1].groundClearance) <= tieEps
    ) {
      const tied = sorted.filter(
        (c) => Math.abs(c.groundClearance - sorted[0].groundClearance) <= tieEps,
      );
      selected =
        (prevSign !== 0 && tied.find((c) => c.bendSign === prevSign)) || tied[0];
      note = '地面余量相同：平局延续前一弯曲方向。';
    } else {
      note = `地面余量优先：选择余量 ${selected.groundClearance.toFixed(2)} 的${selected.sideLabel}解。`;
    }
  } else {
    const sorted = [...valid].sort((x, y) => x.jointChange - y.jointChange);
    selected = sorted[0];
    if (
      sorted.length > 1 &&
      Math.abs(sorted[0].jointChange - sorted[1].jointChange) <= tieEps
    ) {
      const tied = sorted.filter(
        (c) => Math.abs(c.jointChange - sorted[0].jointChange) <= tieEps,
      );
      selected =
        (prevSign !== 0 && tied.find((c) => c.bendSign === prevSign)) || tied[0];
      note = '关节改动相同：平局延续前一弯曲方向。';
    } else {
      note = `少关节改动优先：选择关节变化 ${fmtDeg(selected.jointChange)} 的${selected.sideLabel}解。`;
    }
  }

  return baseResult({
    status: mergedStraight ? 'straight' : 'solved',
    candidates,
    selected,
    effectiveTarget,
    targetReached: true,
    mergedStraight,
    nearStraight,
    note: mergedStraight
      ? `目标恰在臂展边界，两圆交点重合，两解合并为伸直解（肩 ${fmtDeg(selected.shoulderAngle)} / 肘 ${fmtDeg(selected.elbowAngle)}）。`
      : note,
  });
}
