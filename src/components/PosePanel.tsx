import type { WorkbenchStore } from '../core/store';
import { useWorkbenchStore } from '../hooks/useStore';
import { degToRad, radToDeg, type PoseCriterion, type PoseJointLimits } from '../core/pose';
import type { PoseOptions } from '../core/poseScene';

interface Props {
  store: WorkbenchStore;
}

const CANVAS_W = 960;
const CANVAS_H = 560;

function fmt(n: number, digits = 2): string {
  if (!Number.isFinite(n)) return String(n);
  return Number(n.toFixed(digits)).toString();
}

function deg(rad: number): string {
  return `${radToDeg(rad).toFixed(1)}°`;
}

function RangeInput(props: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  id: string;
}): React.ReactElement {
  return (
    <label className="pose-range" htmlFor={props.id}>
      <span>{props.label}</span>
      <input
        id={props.id}
        type="number"
        step={5}
        value={fmt(radToDeg(props.value), 1)}
        onChange={(e) => {
          const v = parseFloat(e.target.value);
          if (Number.isFinite(v)) props.onChange(degToRad(v));
        }}
      />
      <span className="unit">°</span>
    </label>
  );
}

export function PosePanel({ store }: Props): React.ReactElement | null {
  const state = useWorkbenchStore(store);
  const session = state.poseSession;
  if (!session) return null;

  const opts = session.options;
  const solve = session.solve;
  const result = solve?.result ?? null;
  const limits = opts.limits;

  const updateLimits = (patch: Partial<PoseJointLimits>): void => {
    store.setPoseOptions({ limits: { ...limits, ...patch } });
  };

  const patch = (p: Partial<PoseOptions>): void => store.setPoseOptions(p);

  const statusText: Record<string, string> = {
    solved: '已求解',
    straight: '恰好伸直（两解合并）',
    'out-of-reach': '不可达',
    degenerate: '退化输入',
    blocked: '候选全部被排除',
  };

  return (
    <div className="panel pose-panel" data-testid="pose-panel">
      <h3>摆姿工具：{session.armName}（两骨 IK）</h3>
      {session.error && (
        <p className="pose-error" role="alert" data-testid="pose-error">
          {session.error}
        </p>
      )}

      <p className="pose-hint">
        保持根点与两段骨长固定（L1={fmt(session.bone1)}，L2={fmt(session.bone2)}）。求解用局部数学坐标（y 向上），
        再转回画布。输入末端目标、关节区间和地面线，求两圆交点作为肘候选，并逐个验角限与两段不低于地面。
        {session.scaledParent && '（根点父级带均匀缩放，骨长已按画布等比换算。）'}
      </p>

      <section className="pose-section">
        <h4>末端目标（画布坐标）</h4>
        <div className="pose-target-grid">
          <label className="pose-range">
            <span>X</span>
            <input
              type="number"
              step={1}
              data-testid="pose-target-x"
              value={fmt(session.targetWorld.x)}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (Number.isFinite(v)) store.setPoseTarget({ x: v, y: session.targetWorld.y });
              }}
            />
          </label>
          <label className="pose-range">
            <span>Y</span>
            <input
              type="number"
              step={1}
              data-testid="pose-target-y"
              value={fmt(session.targetWorld.y)}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (Number.isFinite(v)) store.setPoseTarget({ x: session.targetWorld.x, y: v });
              }}
            />
          </label>
        </div>
        <p className={session.targetInCanvas ? 'muted' : 'pose-error'} data-testid="pose-target-bounds">
          {session.targetInCanvas
            ? '目标在画布内；也可直接在画布上拖动橙色目标圆点。'
            : `目标出界：X 需在 [0, ${CANVAS_W}]、Y 需在 [0, ${CANVAS_H}]；出界目标将无法到达。`}
        </p>
      </section>

      <section className="pose-section">
        <h4>主准则</h4>
        <div className="pose-radio-row">
          <label>
            <input
              type="radio"
              name="pose-criterion"
              checked={opts.criterion === 'least-motion'}
              onChange={() => patch({ criterion: 'least-motion' as PoseCriterion })}
            />
            少关节改动
          </label>
          <label>
            <input
              type="radio"
              name="pose-criterion"
              checked={opts.criterion === 'ground-clearance'}
              onChange={() => patch({ criterion: 'ground-clearance' as PoseCriterion })}
            />
            地面余量优先
          </label>
        </div>
        <p className="muted">
          两者到同一末端，差别在动作幅度与肘间隙上的取舍；平局时延续前一弯曲方向。
        </p>
      </section>

      <section className="pose-section">
        <h4>关节限位（相对水平 / 相对第一段）</h4>
        <div className="pose-limit-grid">
          <RangeInput
            id="pose-sh-min"
            label="肩 min"
            value={limits.shoulder[0]}
            onChange={(v) => updateLimits({ shoulder: [v, limits.shoulder[1]] })}
          />
          <RangeInput
            id="pose-sh-max"
            label="肩 max"
            value={limits.shoulder[1]}
            onChange={(v) => updateLimits({ shoulder: [limits.shoulder[0], v] })}
          />
          <RangeInput
            id="pose-el-min"
            label="肘 min"
            value={limits.elbow[0]}
            onChange={(v) => updateLimits({ elbow: [v, limits.elbow[1]] })}
          />
          <RangeInput
            id="pose-el-max"
            label="肘 max"
            value={limits.elbow[1]}
            onChange={(v) => updateLimits({ elbow: [limits.elbow[0], v] })}
          />
        </div>
      </section>

      <section className="pose-section">
        <h4>地面线</h4>
        <label className="pose-range">
          <span>地面 y</span>
          <input
            type="number"
            step={5}
            data-testid="pose-ground"
            value={fmt(opts.groundY)}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              if (Number.isFinite(v)) patch({ groundY: v });
            }}
          />
        </label>
        <p className="muted">地面为水平线；要求两段骨的所有点都不低于该线。</p>
      </section>

      <section className="pose-section">
        <h4>求解结果</h4>
        {result ? (
          <>
            <p className="pose-status" data-testid="pose-status">
              状态：{statusText[result.status] ?? result.status}
              {result.nearStraight ? '（近伸直按原弯向）' : ''}
            </p>
            <p className="pose-note" data-testid="pose-note">
              {result.note}
            </p>
            <table className="pose-table">
              <thead>
                <tr>
                  <th>候选</th>
                  <th>肘点(画布)</th>
                  <th>肩角</th>
                  <th>肘角</th>
                  <th>地面余量</th>
                  <th>关节变化</th>
                  <th>结论</th>
                </tr>
              </thead>
              <tbody>
                {result.candidates.map((c) => {
                  const isSelected = result.selected?.id === c.id;
                  return (
                    <tr
                      key={c.id}
                      className={c.valid ? (isSelected ? 'selected-row' : '') : 'invalid-row'}
                      data-testid={`pose-candidate-${c.id}`}
                    >
                      <td>
                        {c.id}（{c.sideLabel}）
                      </td>
                      <td>
                        ({fmt(c.elbow.x)}, {fmt(c.elbow.y)})
                      </td>
                      <td>{deg(c.shoulderAngle)}</td>
                      <td>{deg(c.elbowAngle)}</td>
                      <td>{fmt(c.groundClearance)}</td>
                      <td>{deg(c.jointChange)}</td>
                      <td>
                        {c.valid
                          ? isSelected
                            ? '✔ 采用'
                            : '合法（未选）'
                          : `✖ ${c.reasons.join('；')}`}
                      </td>
                    </tr>
                  );
                })}
                {result.mergedStraight && (
                  <tr>
                    <td colSpan={7} className="muted">
                      两圆交点重合：伸直双解已合并为单解。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            <p className="muted">
              实际关节变化：
              {result.selected
                ? `肩 ${deg(result.selected.deltaShoulder)}，肘 ${deg(result.selected.deltaElbow)}`
                : '（无合法解，未提交姿态）'}
              {!result.targetReached && ' · 未到目标：画布红色标记为不可达，骨头保持最后合法姿态。'}
            </p>
          </>
        ) : (
          <p className="pose-error">求解失败：{session.error ?? '未知原因'}</p>
        )}
      </section>

      <section className="pose-section">
        <label className="pose-check">
          <input
            type="checkbox"
            checked={opts.writeKeyframe}
            onChange={(e) => patch({ writeKeyframe: e.target.checked })}
            data-testid="pose-write-kf"
          />
          确认时在 t={state.playTime.toFixed(2)}s 同时写入两段旋转关键帧
        </label>
        <div className="pose-actions">
          <button
            className="primary"
            disabled={!session.canConfirm}
            onClick={() => {
              const res = store.confirmPose();
              if (!res.ok) store.dismissError();
            }}
            data-testid="pose-confirm"
          >
            ✔ 确认提交姿态
          </button>
          <button onClick={() => store.cancelPose()} data-testid="pose-cancel">
            ✖ 取消（恢复）
          </button>
        </div>
        <p className="muted">
          预览不写帧；确认才一次性提交（单条历史，可撤销）；取消恢复会话开始前的姿态。
        </p>
      </section>
    </div>
  );
}
