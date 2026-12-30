import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
  Platform,
  type HostInstance,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { createInputRevealController } from './keyboard-input-reveal';

/**
 * 软键盘从屏幕底边到键盘顶边的实际覆盖高度（dp），未弹出时为 0。
 *
 * Android targetSdk 36 + RN 0.88 强制 edge-to-edge（`decorFitsSystemWindows=false`）：
 * `windowSoftInputMode="adjustResize"` 不再压缩窗口，IME 以 WindowInsets 盖在内容之上。
 * RN 的 `keyboardDidShow` 按 `ime.bottom - systemBars.bottom` 上报高度，少了一个底部
 * 导航栏 inset（全面屏手势条 / 三键导航栏）；这里在 Android 上补回 `insets.bottom`，
 * 否则输入栏仍会压进键盘一个导航栏高度。iOS 键盘高度本身已含底部安全区，不再叠加。
 */
export function useKeyboardInset(): number {
  const insets = useSafeAreaInsets();
  const [rawHeight, setRawHeight] = useState(0);

  useEffect(() => {
    const setHeight = (height: number): void => setRawHeight(height);
    const showSub =
      Platform.OS === 'ios'
        ? Keyboard.addListener('keyboardWillShow', (event) => setHeight(event.endCoordinates.height))
        : Keyboard.addListener('keyboardDidShow', (event) => setHeight(event.endCoordinates.height));
    const hideSub =
      Platform.OS === 'ios'
        ? Keyboard.addListener('keyboardWillHide', () => setHeight(0))
        : Keyboard.addListener('keyboardDidHide', () => setHeight(0));
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  if (rawHeight <= 0) return 0;
  return Platform.OS === 'android' ? rawHeight + Math.max(insets.bottom, 0) : rawHeight;
}


/**
 * 让滚动容器内当前聚焦的输入框在软键盘弹出/切换焦点/动态布局变化后自动滚入可视区。
 *
 * 调用方需先用 `useKeyboardInset()` 收缩滚动视口（如根容器 paddingBottom 或
 * SheetShell 的 avoidKeyboard），这里只在「已避开键盘的视口」内测量输入框与
 * 滚动容器位置并补足滚动偏移；不依赖 RN 内置 Keyboard metrics，避免 edge-to-edge
 * Android 下少算一个底部导航栏高度。适用于 ScrollView 与 FlatList（传
 * `() => listRef.current?.getNativeScrollRef() ?? null`）。
 *
 * 纯状态机在 `keyboard-input-reveal.ts`，便于 Node 单测覆盖重开/实例切换与合并重测。
 */
export interface KeyboardInputReveal {
  onInputFocus: (input: HostInstance | null) => void;
  onInputBlur: (input: HostInstance | null) => void;
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  scheduleReveal: () => void;
  reset: () => void;
}

export function useKeyboardInputReveal(
  getScroll: () => ScrollViewInstance | null,
  keyboardInset: number,
  margin = 16,
): KeyboardInputReveal {
  const keyboardInsetRef = useRef(keyboardInset);
  keyboardInsetRef.current = keyboardInset;
  const getScrollRef = useRef(getScroll);
  getScrollRef.current = getScroll;
  const controller = useMemo(
    () =>
      createInputRevealController({
        getScroll: () => getScrollRef.current(),
        getKeyboardInset: () => keyboardInsetRef.current,
        margin,
      }),
    [margin],
  );

  // 每次渲染后核对滚动实例：Modal 隐藏卸载 FlatList 或重开换实例时，
  // 旧的滚动偏移/焦点引用/待执行定时器全部作废，避免把旧偏移带入新实例。
  useEffect(() => {
    controller.syncScrollInstance();
  });

  // 键盘弹出/高度变化会改变滚动视口高度，等布局稳定后重新把聚焦输入框滚入视口。
  useEffect(() => {
    controller.scheduleReveal();
  }, [keyboardInset, controller]);

  const onInputFocus = useCallback(
    (input: HostInstance | null) => {
      controller.onInputFocus(input);
    },
    [controller],
  );

  const onInputBlur = useCallback(
    (input: HostInstance | null) => {
      controller.onInputBlur(input);
    },
    [controller],
  );

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      controller.onScroll(event.nativeEvent.contentOffset.y);
    },
    [controller],
  );

  const scheduleReveal = useCallback(() => {
    controller.scheduleReveal();
  }, [controller]);

  const reset = useCallback(() => {
    controller.reset();
  }, [controller]);

  return { onInputFocus, onInputBlur, onScroll, scheduleReveal, reset };
}
