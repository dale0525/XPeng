/**
 * 远程启动窗口的 UI 视图：订阅 store 快照 + 1Hz 时钟。
 *
 * App 是唯一订阅点（只在这里调 `useRemoteStartWindow`），车控页与车身控制 Sheet 通过
 * props 拿同一份视图，避免多处各建一个 interval 造成倒计时不同步。倒计时不递减本地
 * 计数，每秒按 `Date.now()` 重算，时钟回拨/挂起后也不会漂。
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { remoteStartStore } from '../core/remote-start-store';
import {
  litSegments as litSegmentsAt,
  phaseOf,
  remainingSec as remainingSecAt,
  type RemoteStartPhase,
} from '../core/remote-start';

export interface RemoteStartWindow {
  active: boolean;
  remainingSec: number;
  phase: RemoteStartPhase;
  litSegments: number;
  /** 调试接缝的在线门禁覆盖：null = 走真实判定。 */
  mockOnline: boolean | null;
}

export function useRemoteStartWindow(): RemoteStartWindow {
  const snapshot = useSyncExternalStore(remoteStartStore.subscribe, remoteStartStore.getSnapshot);
  const active = snapshot.expiresAt !== null;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return undefined;
    // 窗口刚开启/恢复时先取一次当前时间：否则会沿用进入前的旧时钟渲染一帧错值。
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, snapshot.expiresAt]);

  const remaining = active ? remainingSecAt(snapshot.expiresAt, now) : 0;
  return {
    active,
    remainingSec: remaining,
    phase: active ? phaseOf(remaining) : 'normal',
    litSegments: active ? litSegmentsAt(remaining) : 0,
    mockOnline: snapshot.mockOnline,
  };
}
