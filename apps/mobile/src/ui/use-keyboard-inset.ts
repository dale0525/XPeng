import { useEffect, useState } from 'react';
import { Keyboard, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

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
