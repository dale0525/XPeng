/**
 * 定时任务终审设计稿（docs/design/3b32e92b… / 05b9c889… / cc934b2b…）的视觉令牌。
 *
 * 设计稿与主 App 的 C1 铝面板色板存在一组独立取值（浅色暖纸 #FCF9F2/#F7F3EC、
 * 深色阳极 #131311/#20201E/#34322D、亮橙 #D63D00/#FF571F），因此定时任务界面统一
 * 从本文件取色，不在组件里散落硬编码 hex；所有动态色都通过 `style` 传入。
 *
 * 对比度红线：深色主题橙底徽章（AI 助手）文字必须为深炭黑 #131311，严禁白字。
 */
export type ScheduleScheme = 'light' | 'dark';

export interface ScheduleTheme {
  scheme: ScheduleScheme;
  canvas: string;
  card: string;
  cardAlt: string;
  cardElevated: string;
  hairline: string;
  text: string;
  textMuted: string;
  accent: string;
  accentInk: string;
  onAccent: string;
  primaryAction: string;
  onPrimaryAction: string;
  selectedBg: string;
  selectedText: string;
  inputBg: string;
  inputBorder: string;
  fixedBadgeBg: string;
  fixedBadgeBorder: string;
  fixedBadgeText: string;
  aiBadgeBg: string;
  aiBadgeText: string;
  successBg: string;
  successText: string;
  skippedBg: string;
  skippedText: string;
  errorBg: string;
  errorText: string;
  amberBg: string;
  amberBorder: string;
  amberText: string;
  amberPrimaryBg: string;
  amberPrimaryText: string;
  switchOnBg: string;
  switchOnThumb: string;
  switchOffBg: string;
  switchOffThumb: string;
  overlay: string;
  indicator: string;
  statusDotOk: string;
  statusDotSkip: string;
  statusDotFail: string;
  disabled: string;
}

export const SCHEDULE_DARK_ORANGE_BADGE_TEXT = '#131311';

export const SCHEDULE_LIGHT_THEME: ScheduleTheme = {
  scheme: 'light',
  canvas: '#FCF9F2',
  card: '#F7F3EC',
  cardAlt: '#EFEAE0',
  cardElevated: '#FFFFFF',
  hairline: '#C4C7C7',
  text: '#1C1B1B',
  textMuted: '#5E5C57',
  accent: '#D63D00',
  accentInk: '#AB2F00',
  onAccent: '#FFFBFF',
  primaryAction: '#1C1B1B',
  onPrimaryAction: '#FCF9F2',
  selectedBg: '#1C1B1B',
  selectedText: '#FCF9F2',
  inputBg: '#F7F3EC',
  inputBorder: '#1C1B1B',
  fixedBadgeBg: '#1C1B1B',
  fixedBadgeBorder: '#1C1B1B',
  fixedBadgeText: '#F4F0E9',
  aiBadgeBg: '#D63D00',
  aiBadgeText: '#FFFBFF',
  successBg: '#E3ECD2',
  successText: '#2F3D12',
  skippedBg: '#E8E4DA',
  skippedText: '#5B574F',
  errorBg: '#F6DDD9',
  errorText: '#8C1D14',
  amberBg: '#FEF3C7',
  amberBorder: '#B45309',
  amberText: '#78350F',
  amberPrimaryBg: '#B45309',
  amberPrimaryText: '#FFFFFF',
  switchOnBg: '#1C1B1B',
  switchOnThumb: '#FCF9F2',
  switchOffBg: '#EFEAE0',
  switchOffThumb: '#5E5C57',
  overlay: 'rgba(28,27,27,0.35)',
  indicator: '#D63D00',
  statusDotOk: '#4E5828',
  statusDotSkip: '#8C8981',
  statusDotFail: '#B8291E',
  disabled: 'rgba(28,27,27,0.35)',
};

export const SCHEDULE_DARK_THEME: ScheduleTheme = {
  scheme: 'dark',
  canvas: '#131311',
  card: '#20201E',
  cardAlt: '#2A2925',
  cardElevated: '#262522',
  hairline: '#34322D',
  text: '#F2F0EA',
  textMuted: '#B8B3AA',
  accent: '#FF571F',
  accentInk: '#FF7A45',
  onAccent: '#131311',
  primaryAction: '#F2F0EA',
  onPrimaryAction: '#171717',
  selectedBg: '#F2F0EA',
  selectedText: '#171717',
  inputBg: '#181816',
  inputBorder: '#FF571F',
  fixedBadgeBg: '#2A2925',
  fixedBadgeBorder: '#34322D',
  fixedBadgeText: '#F2F0EA',
  aiBadgeBg: '#FF571F',
  aiBadgeText: SCHEDULE_DARK_ORANGE_BADGE_TEXT,
  successBg: '#25301A',
  successText: '#B6C478',
  skippedBg: '#2A2925',
  skippedText: '#B8B3AA',
  errorBg: '#3D1A17',
  errorText: '#FFB4AB',
  amberBg: '#3B2809',
  amberBorder: '#F59E0B',
  amberText: '#FDE68A',
  amberPrimaryBg: '#F59E0B',
  amberPrimaryText: '#131311',
  switchOnBg: '#F2F0EA',
  switchOnThumb: '#131311',
  switchOffBg: '#2A2925',
  switchOffThumb: '#B8B3AA',
  overlay: 'rgba(0,0,0,0.55)',
  indicator: '#FF571F',
  statusDotOk: '#8E9B52',
  statusDotSkip: '#6B6860',
  statusDotFail: '#FF6B5E',
  disabled: 'rgba(242,240,234,0.35)',
};

export const SCHEDULE_THEMES: Record<ScheduleScheme, ScheduleTheme> = {
  light: SCHEDULE_LIGHT_THEME,
  dark: SCHEDULE_DARK_THEME,
};

export function scheduleTheme(scheme: ScheduleScheme): ScheduleTheme {
  return scheme === 'dark' ? SCHEDULE_DARK_THEME : SCHEDULE_LIGHT_THEME;
}

/** 暖琥珀风险确认弹窗双主题令牌（浅色 / 深色逐项对齐设计稿）。 */
export const SCHEDULE_AMBER_TOKENS = {
  light: {
    bg: '#FEF3C7',
    border: '#B45309',
    text: '#78350F',
  },
  dark: {
    bg: '#3B2809',
    border: '#F59E0B',
    text: '#FDE68A',
  },
} as const;
