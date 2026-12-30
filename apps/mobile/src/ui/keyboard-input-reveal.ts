/**
 * 输入框键盘避让的纯逻辑控制器（不依赖 react-native / React，供 hook 与 Node 单测共用）。
 *
 * 不变量：
 * - 滚动偏移只由真实 onScroll 事件更新；发出 scrollTo 后不预写偏移，避免滚动未执行时误记；
 * - 滚动实例变化或 reset（弹窗隐藏/重开）时偏移归零、聚焦输入与未触发定时器清空；
 * - scheduleReveal 合并重复触发：每次先清旧定时器再重建，且仅在仍有聚焦输入且键盘可见时测量。
 */
export interface RevealInputRect {
  y: number;
  height: number;
}

export interface RevealViewportRect {
  y: number;
  height: number;
}

export interface RevealInput {
  measureInWindow(cb: (x: number, y: number, width: number, height: number) => void): void;
}

export interface RevealScroll {
  measureInWindow(cb: (x: number, y: number, width: number, height: number) => void): void;
  scrollTo(options: { y: number; animated?: boolean }): void;
}

export type RevealTimerHandle = ReturnType<typeof setTimeout>;

export interface InputRevealControllerOptions {
  getScroll: () => RevealScroll | null;
  getKeyboardInset: () => number;
  margin?: number;
  delayMs?: number;
  scheduleTimer?: (callback: () => void, delayMs: number) => RevealTimerHandle;
  cancelTimer?: (timer: RevealTimerHandle) => void;
}

export interface InputRevealController {
  syncScrollInstance: () => void;
  onInputFocus: (input: RevealInput | null) => void;
  onInputBlur: (input: RevealInput | null) => void;
  onScroll: (offsetY: number) => void;
  scheduleReveal: () => void;
  reset: () => void;
}

/** 按输入框/滚动视口位置与当前真实偏移，计算需要滚动到的绝对偏移；无需滚动返回 null。 */
export function computeRevealScrollY(
  currentOffsetY: number,
  input: RevealInputRect,
  viewport: RevealViewportRect,
  margin: number,
): number | null {
  if (!(viewport.height > 0)) return null;
  const topLimit = viewport.y + margin;
  const bottomLimit = viewport.y + viewport.height - margin;
  let delta = 0;
  if (input.y < topLimit) delta = input.y - topLimit;
  else if (input.y + input.height > bottomLimit) delta = input.y + input.height - bottomLimit;
  if (Math.abs(delta) < 1) return null;
  const current = Number.isFinite(currentOffsetY) && currentOffsetY > 0 ? currentOffsetY : 0;
  const next = Math.max(0, current + delta);
  return Math.abs(next - current) < 1 ? null : next;
}

export function createInputRevealController(
  options: InputRevealControllerOptions,
): InputRevealController {
  const margin = options.margin ?? 16;
  const delayMs = options.delayMs ?? 80;
  const scheduleTimer =
    options.scheduleTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const cancelTimer = options.cancelTimer ?? ((timer: RevealTimerHandle) => clearTimeout(timer));

  let offsetY = 0;
  let focused: RevealInput | null = null;
  let timer: RevealTimerHandle | null = null;
  let trackedScroll: RevealScroll | null = null;
  let hasTrackedScroll = false;

  const clearTimer = (): void => {
    if (timer !== null) {
      cancelTimer(timer);
      timer = null;
    }
  };

  const syncScrollInstance = (): void => {
    const next = options.getScroll();
    if (hasTrackedScroll && next === trackedScroll) return;
    hasTrackedScroll = true;
    trackedScroll = next;
    offsetY = 0;
    focused = null;
    clearTimer();
  };

  const reset = (): void => {
    clearTimer();
    focused = null;
    offsetY = 0;
  };

  const measureAndScroll = (input: RevealInput): void => {
    if (options.getKeyboardInset() <= 0) return;
    const scroll = options.getScroll();
    if (!scroll) return;
    input.measureInWindow((_ix, iy, _iw, ih) => {
      if (options.getKeyboardInset() <= 0 || options.getScroll() !== scroll) return;
      scroll.measureInWindow((_sx, sy, _sw, sh) => {
        if (options.getKeyboardInset() <= 0 || options.getScroll() !== scroll) return;
        const next = computeRevealScrollY(
          offsetY,
          { y: iy, height: ih },
          { y: sy, height: sh },
          margin,
        );
        if (next === null) return;
        // 不预写 offsetY：只有真实 onScroll 事件才能确认滚动已发生及最终偏移。
        scroll.scrollTo({ y: next, animated: true });
      });
    });
  };

  const scheduleReveal = (): void => {
    clearTimer();
    if (focused === null || options.getKeyboardInset() <= 0) return;
    timer = scheduleTimer(() => {
      timer = null;
      if (focused === null || options.getKeyboardInset() <= 0) return;
      measureAndScroll(focused);
    }, delayMs);
  };

  const onInputFocus = (input: RevealInput | null): void => {
    focused = input;
    if (input === null) {
      clearTimer();
      return;
    }
    scheduleReveal();
  };

  const onInputBlur = (input: RevealInput | null): void => {
    if (input !== null && focused !== input) return;
    focused = null;
    clearTimer();
  };

  const onScroll = (nextOffsetY: number): void => {
    offsetY = Number.isFinite(nextOffsetY) && nextOffsetY > 0 ? nextOffsetY : 0;
  };

  return { syncScrollInstance, onInputFocus, onInputBlur, onScroll, scheduleReveal, reset };
}
