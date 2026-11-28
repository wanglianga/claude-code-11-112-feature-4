import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import App from './App';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('App 挂载与端到端冒烟', () => {
  it('首屏渲染工具栏、对象树、画布容器、时间轴与内置角色部件', () => {
    vi.useFakeTimers();
    render(<App />);

    expect(screen.getByText('角色动画工作台')).toBeTruthy();
    expect(screen.getByText('对象树（稳定编号 / 父对象 / 绘制顺序）')).toBeTruthy();
    expect(screen.getByText(/画布逻辑尺寸 960×560/)).toBeTruthy();
    // 内置角色关键部件都在对象树里
    expect(screen.getByTestId('tree-node-torso')).toBeTruthy();
    expect(screen.getByTestId('tree-node-hand-l')).toBeTruthy();
    expect(screen.getByTestId('tree-node-bg-ground')).toBeTruthy();
    // 画布坐标约定在详情中明示
    expect(screen.getByText('画布坐标约定')).toBeTruthy();
    expect(screen.getAllByText(/x 向右、y 向下/).length).toBeGreaterThan(0);
  });

  it('在对象树选中手掌后，详情显示局部值、世界矩阵与关键帧区', () => {
    vi.useFakeTimers();
    render(<App />);

    fireEvent.click(screen.getByTestId('tree-node-hand-l'));
    const details = screen.getByText(/详情：左手掌/).closest('.panel')!;
    expect(within(details as HTMLElement).getByText('世界矩阵（祖先→当前相乘结果）')).toBeTruthy();
    expect(within(details as HTMLElement).getByText(/实际访问对象视图/)).toBeTruthy();
    // 父级编号明示
    expect(within(details as HTMLElement).getByText(/forearm-l/)).toBeTruthy();
  });

  it('撤销/重做按钮随历史可用性切换，编辑后可撤销', () => {
    vi.useFakeTimers();
    render(<App />);

    const undoBtn = screen.getByText('↶ 撤销') as HTMLButtonElement;
    const redoBtn = screen.getByText('↷ 重做') as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('tree-node-hand-l'));
    // 通过添加矢量部件制造一条历史
    fireEvent.click(screen.getByText('＋椭圆'));
    expect(undoBtn.disabled).toBe(false);

    fireEvent.click(undoBtn);
    expect(undoBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(false);
    fireEvent.click(redoBtn);
    expect(redoBtn.disabled).toBe(true);
  });

  it('新父零缩放不可逆时换父被拒绝：错误横幅出现且原层级保留', () => {
    vi.useFakeTimers();
    render(<App />);

    // 1) 选中躯干，把缩放 X/Y 都改为 0，使其世界矩阵奇异
    fireEvent.click(screen.getByTestId('tree-node-torso'));
    const torsoDetails = screen.getByText(/详情：躯干/).closest('.panel')!;
    const propInputs = torsoDetails!.querySelectorAll('.prop-row input');
    fireEvent.change(propInputs[3], { target: { value: '0' } });
    fireEvent.change(propInputs[4], { target: { value: '0' } });

    // 2) 选中左大腿（父级为 pelvis），尝试换父到不可逆的 torso
    fireEvent.click(screen.getByTestId('tree-node-thigh-l'));
    const select = document.getElementById('reparent-select') as HTMLSelectElement;
    expect(select.value).toBe('pelvis');
    fireEvent.change(select, { target: { value: 'torso' } });

    // 3) 拒绝原因明示，原层级保留
    expect(screen.getByRole('alert').textContent).toContain('不可逆');
    expect(select.value).toBe('pelvis');
  });

  it('摆姿工具：进入后显示候选/排除原因，改目标后确认提交并可撤销', () => {
    vi.useFakeTimers();
    render(<App />);

    // 选中手掌 -> 进入摆姿
    fireEvent.click(screen.getByTestId('tree-node-hand-l'));
    fireEvent.click(screen.getByTestId('pose-enter'));

    // 面板出现，两骨长与准则可见
    const panel = screen.getByTestId('pose-panel');
    expect(within(panel).getByText(/摆姿工具：左上臂/)).toBeTruthy();
    expect(within(panel).getByText(/保持根点与两段骨长固定/)).toBeTruthy();

    // 把目标改到明显可达处（根右侧偏下），此时出现两个肘候选 A/B
    const sessionTarget = screen.getByTestId('pose-target-x') as HTMLInputElement;
    const sessionTargetY = screen.getByTestId('pose-target-y') as HTMLInputElement;
    const rootX = parseFloat(sessionTarget.value);
    const startY = parseFloat(sessionTargetY.value);
    fireEvent.change(screen.getByTestId('pose-target-x'), {
      target: { value: String(rootX + 60) },
    });
    // 肩点约在腕点上方 176px；把目标抬到肩下方 40px，确保在臂展内
    fireEvent.change(screen.getByTestId('pose-target-y'), {
      target: { value: String(startY - 136) },
    });
    expect(screen.getByTestId('pose-candidate-A')).toBeTruthy();
    expect(screen.getByTestId('pose-candidate-B')).toBeTruthy();
    expect(screen.getByTestId('pose-status').textContent).toMatch(/已求解|恰好伸直/);

    const confirm = screen.getByTestId('pose-confirm') as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    // 会话关闭；撤销可用
    expect(screen.queryByTestId('pose-panel')).toBeNull();
    const undoBtn = screen.getByText('↶ 撤销') as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(false);
  });

  it('摆姿：目标不可达时确认按钮禁用并提示未到目标', () => {
    vi.useFakeTimers();
    render(<App />);
    fireEvent.click(screen.getByTestId('tree-node-hand-l'));
    fireEvent.click(screen.getByTestId('pose-enter'));

    // 目标挪到画布右上角之外（远超臂展）
    fireEvent.change(screen.getByTestId('pose-target-x'), { target: { value: '950' } });
    fireEvent.change(screen.getByTestId('pose-target-y'), { target: { value: '10' } });
    expect(screen.getByTestId('pose-status').textContent).toMatch(/不可达/);
    const confirm = screen.getByTestId('pose-confirm') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
  });

  it('摆姿取消不产生历史', () => {
    vi.useFakeTimers();
    render(<App />);
    fireEvent.click(screen.getByTestId('tree-node-hand-l'));
    fireEvent.click(screen.getByTestId('pose-enter'));
    fireEvent.click(screen.getByTestId('pose-cancel'));
    expect(screen.queryByTestId('pose-panel')).toBeNull();
    const undoBtn = screen.getByText('↶ 撤销') as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);
  });
});
