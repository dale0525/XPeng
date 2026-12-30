/**
 * 小鹏友助手输入栏的纯布局计算（不依赖 react-native，供组件与 Node 单测共用）。
 *
 * 输入栏总高度 = max(输入框高度 + 输入框上下边框, 发送按钮高度)
 *              + 上下内边距 + 顶部分隔线。
 * 常规高度下输入框在 44–120dp 内按内容增高；小窗口/横屏/分屏导致可用高度不足时，
 * 先收敛输入框最大高度，再在极端紧视口下压缩上下内边距与发送按钮高度，
 * 确保输入栏整体不超出「容器高度 - 底部占用」，发送按钮不被键盘遮挡。
 */
export const COMPOSER_INPUT_MIN_HEIGHT = 44;
export const COMPOSER_INPUT_MAX_HEIGHT = 120;
export const COMPOSER_ACTION_SIZE = 44;
export const COMPOSER_VERTICAL_PADDING = 10;
export const COMPOSER_BORDER = 1;
export const COMPOSER_INPUT_BORDER = 2;
export const COMPOSER_SIDE_PADDING_MIN = 16;
export const COMPOSER_NEAR_BOTTOM_THRESHOLD = 48;
/** 紧视口下优先为消息区保留的最小可视高度（至少展示一行消息与留白）。 */
export const MIN_MESSAGE_VIEWPORT = 48;

/** 常规布局下的固定垂直 chrome：上下内边距 20dp + 输入框边框 2dp + 顶部分隔线 1dp。 */
export const COMPOSER_VERTICAL_CHROME =
  COMPOSER_VERTICAL_PADDING * 2 + COMPOSER_INPUT_BORDER + COMPOSER_BORDER;
/** 单行输入栏总高：输入框下限 44dp + 固定 chrome 23dp = 67dp。 */
export const COMPOSER_SINGLE_LINE_TOTAL = COMPOSER_INPUT_MIN_HEIGHT + COMPOSER_VERTICAL_CHROME;

export interface ComposerInputBounds {
  minHeight: number;
  maxHeight: number;
}

export interface ComposerLayout extends ComposerInputBounds {
  verticalPadding: number;
  actionHeight: number;
}

export const COMPOSER_INPUT_BOUNDS: ComposerInputBounds = {
  minHeight: COMPOSER_INPUT_MIN_HEIGHT,
  maxHeight: COMPOSER_INPUT_MAX_HEIGHT,
};

const NORMAL_LAYOUT: ComposerLayout = {
  ...COMPOSER_INPUT_BOUNDS,
  verticalPadding: COMPOSER_VERTICAL_PADDING,
  actionHeight: COMPOSER_ACTION_SIZE,
};

/** 按助手容器实际高度与当前底部占用（键盘高度或 BottomNav 让位高度）计算输入栏布局。 */
export function computeComposerLayout(containerHeight: number, bottomInset: number): ComposerLayout {
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) return NORMAL_LAYOUT;
  const inset = Number.isFinite(bottomInset) && bottomInset > 0 ? bottomInset : 0;
  const available = Math.max(0, containerHeight - inset);

  if (available > COMPOSER_SINGLE_LINE_TOTAL) {
    const reservedMessage = Math.min(MIN_MESSAGE_VIEWPORT, available - COMPOSER_SINGLE_LINE_TOTAL);
    const composerBudget = available - reservedMessage;
    const maxHeight = Math.min(COMPOSER_INPUT_MAX_HEIGHT, composerBudget - COMPOSER_VERTICAL_CHROME);
    const minHeight = Math.min(COMPOSER_INPUT_MIN_HEIGHT, maxHeight);
    return { minHeight, maxHeight, verticalPadding: COMPOSER_VERTICAL_PADDING, actionHeight: COMPOSER_ACTION_SIZE };
  }

  // 极端紧视口（H-K <= 67dp）：消息区让位为 0，先压缩上下内边距，再压缩按钮高度；
  // 输入框下限随可用高度收敛，确保输入栏整体不越界。
  const verticalPadding = Math.min(
    COMPOSER_VERTICAL_PADDING,
    Math.max(0, Math.floor((available - COMPOSER_ACTION_SIZE - COMPOSER_BORDER) / 2)),
  );
  const actionHeight = Math.max(
    0,
    Math.min(COMPOSER_ACTION_SIZE, available - verticalPadding * 2 - COMPOSER_BORDER),
  );
  const maxHeight = Math.max(
    0,
    Math.floor(available - verticalPadding * 2 - COMPOSER_BORDER - COMPOSER_INPUT_BORDER),
  );
  const minHeight = Math.min(COMPOSER_INPUT_MIN_HEIGHT, maxHeight);
  return { minHeight, maxHeight, verticalPadding, actionHeight };
}

/** 把内容期望高度夹到当前上下界内（超限交给 TextInput 内部滚动）。 */
export function clampComposerInputHeight(desiredHeight: number, bounds: ComposerInputBounds): number {
  if (!Number.isFinite(desiredHeight)) return bounds.minHeight;
  return Math.min(bounds.maxHeight, Math.max(bounds.minHeight, Math.ceil(desiredHeight)));
}

/** 输入栏左右内边距：横屏三键导航栏在侧边时，避免发送按钮与系统导航栏重叠。 */
export function composerSidePadding(
  insetLeft: number,
  insetRight: number,
): { paddingLeft: number; paddingRight: number } {
  const left = Number.isFinite(insetLeft) && insetLeft > 0 ? insetLeft : 0;
  const right = Number.isFinite(insetRight) && insetRight > 0 ? insetRight : 0;
  return {
    paddingLeft: Math.max(COMPOSER_SIDE_PADDING_MIN, left),
    paddingRight: Math.max(COMPOSER_SIDE_PADDING_MIN, right),
  };
}

/** 消息区是否停在底部 48dp 内：只有停在底部才自动跟随最新消息。 */
export function isNearConversationBottom(
  contentOffsetY: number,
  contentHeight: number,
  layoutHeight: number,
  threshold: number = COMPOSER_NEAR_BOTTOM_THRESHOLD,
): boolean {
  return contentHeight - (contentOffsetY + layoutHeight) < threshold;
}
