/**
 * 会话：一次登录永久有效，靠后台定时续期维持。
 *
 * 续期策略（对应「token 自动续期、续期失败时提示重新登录」）：
 * - accessToken 真实寿命约 2.5 h，比声明的 7200 s 宽约 33 分钟；
 * - 每 30 分钟续一次，成功就覆盖本地 RT（服务端会轮换 RT，旧的立即失效）；
 * - 只有服务端明确拒收令牌（`/sso/app/v3/token/refresh` 返回 1201xxxx）时才切 `relogin`
 *   停定时器；切网断连、超时等瞬时故障保留 `active` 与蓝牙上下文，待网络恢复后再续。
 */
import { XpApi } from '@xpeng/protocol/src/api';
import { ApiError } from '@xpeng/protocol/src/api';
import {
  CODE_TOKEN_EXPIRED,
  coldStartAction,
  decideRefreshFailure,
  refreshSession,
  type Session,
} from '@xpeng/protocol/src/session';
import { native, StorageKey, xpLog } from './native';
import { nativeHttp } from './transport';
import { SerialCallQueue } from './serial-call-queue';

export const REFRESH_INTERVAL_MS = 30 * 60 * 1000;

export type SessionState =
  | { kind: 'loading' }
  | { kind: 'anonymous' }
  | { kind: 'active'; session: Session; lastRefreshAt: number }
  | { kind: 'relogin'; reason: string };

type Listener = (s: SessionState) => void;
export type SessionInvalidatedListener = (uid: number | string | null) => void;

class SessionStore {
  private state: SessionState = { kind: 'loading' };
  private listeners = new Set<Listener>();
  private timer: ReturnType<typeof setInterval> | null = null;
  readonly api = new XpApi(nativeHttp);
  private deviceIdValue = '';
  private lastRefreshAt = 0;
  private readonly requestQueue = new SerialCallQueue();
  private invalidatedListeners = new Set<SessionInvalidatedListener>();
  private lastInvalidatedUidValue: number | string | null = null;
  /** 会话生命周期代次：init / adopt / logout 与转入 relogin 时递增，在途异步结果据此丢弃。 */
  private lifecycleGen = 0;

  get deviceId(): string {
    return this.deviceIdValue;
  }

  get current(): SessionState {
    return this.state;
  }

  /** 上次成功续期的时间（毫秒时间戳）。 */
  get lastRefresh(): number {
    return this.lastRefreshAt;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  /** 最近一次会话失效（relogin / 显式 logout）前捕获的账号 uid；无则 null。 */
  get lastInvalidatedUid(): number | string | null {
    return this.lastInvalidatedUidValue;
  }

  /**
   * 订阅会话失效事件（因过期/拒收转入 relogin 或显式 logout），回调收到失效前捕获的 uid。
   * 不依赖界面生命周期，Headless 入口也能据 uid 清理账号缓存。返回取消订阅函数。
   */
  onSessionInvalidated(fn: SessionInvalidatedListener): () => void {
    this.invalidatedListeners.add(fn);
    return () => this.invalidatedListeners.delete(fn);
  }

  private notifyInvalidated(uid: number | string | null): void {
    this.lastInvalidatedUidValue = uid;
    for (const fn of this.invalidatedListeners) {
      try {
        fn(uid);
      } catch {
        // 清理监听失败不得阻断会话态切换。
      }
    }
  }

  private set(s: SessionState) {
    this.state = s;
    for (const fn of this.listeners) fn(s);
  }

  /** 设备号首次启动生成一次并固定：密钥池与设备指纹都依赖它。 */
  async init(): Promise<void> {
    this.lifecycleGen += 1;
    const gen = this.lifecycleGen;
    let di = await native.storageGet(StorageKey.deviceId);
    if (gen !== this.lifecycleGen) return;
    if (!di) {
      di = randomDeviceId();
      await native.storageSet(StorageKey.deviceId, di);
      if (gen !== this.lifecycleGen) return;
    }
    this.deviceIdValue = di;

    const raw = await native.storageGet(StorageKey.session);
    if (gen !== this.lifecycleGen) return;
    if (!raw) {
      xpLog('init', 'no saved session -> anonymous');
      this.set({ kind: 'anonymous' });
      return;
    }
    const saved = JSON.parse(raw) as { session: Session; lastRefreshAt: number };
    this.lastRefreshAt = saved.lastRefreshAt;
    const action = coldStartAction(saved.session);
    const atRemain = Number.isFinite(saved.session.expiresAt) ? String(saved.session.expiresAt - Date.now()) : 'n/a(legacy)';
    const rtRemain = Number.isFinite(saved.session.refreshExpiresAt) ? String(saved.session.refreshExpiresAt - Date.now()) : 'n/a(legacy)';
    xpLog('init', `coldStart=${action} atRemainMs=${atRemain} rtRemainMs=${rtRemain}`);
    if (action === 'relogin') {
      if (gen !== this.lifecycleGen) return;
      this.lifecycleGen += 1;
      const reloginGen = this.lifecycleGen;
      this.notifyInvalidated(saved.session.uid ?? null);
      await native.storageRemove(StorageKey.session);
      if (reloginGen !== this.lifecycleGen) return;
      this.set({ kind: 'relogin', reason: '登录已失效，请重新登录' });
      return;
    }
    if (action === 'refresh') {
      // 先续期再置 active：避免 App 首屏业务请求与预热各触发一次 refresh。
      // 瞬时断网时 refreshNowUnqueued 会回落为 active，认证失效则已切 relogin。
      // 入队前固定代次：排队期间若已 adopt 新会话，旧冷启续期必须整体丢弃。
      const startGen = this.lifecycleGen;
      try {
        await this.requestQueue.run(() => this.refreshNowUnqueued(saved.session, startGen));
      } catch {
        // 状态已在 refreshNowUnqueued 中按失败类型落定
      }
      if (gen !== this.lifecycleGen) return;
    } else {
      if (gen !== this.lifecycleGen) return;
      this.set({ kind: 'active', session: saved.session, lastRefreshAt: saved.lastRefreshAt });
    }
    if (this.state.kind === 'active') this.startTimer();
  }

  async adopt(session: Session): Promise<void> {
    this.lifecycleGen += 1;
    const gen = this.lifecycleGen;
    const persisted = await this.persist(session, gen);
    if (!persisted || gen !== this.lifecycleGen) return;
    this.set({ kind: 'active', session, lastRefreshAt: Date.now() });
    xpLog('adopt', `login atExpiresInS=${Math.round((session.expiresAt - Date.now()) / 1000)} rtExpiresInS=${Math.round((session.refreshExpiresAt - Date.now()) / 1000)}`);
    this.startTimer();
  }

  /**
   * 仅演示模式（`__DEV__`）的最小 dev hook：注入一个虚构的 active 会话，绕过真实登录
   * 与续期。不落盘、不启动续期定时器——演示态不依赖任何真实网络。
   */
  adoptDemoSession(session: Session): void {
    this.lifecycleGen += 1;
    this.stopTimer();
    this.lastRefreshAt = Date.now();
    this.set({ kind: 'active', session, lastRefreshAt: this.lastRefreshAt });
    xpLog('adopt', 'demo session injected');
  }

  async logout(): Promise<void> {
    this.lifecycleGen += 1;
    const gen = this.lifecycleGen;
    const uid = this.state.kind === 'active' ? this.state.session.uid : null;
    this.notifyInvalidated(uid ?? null);
    this.stopTimer();
    await native.storageRemove(StorageKey.session);
    if (gen !== this.lifecycleGen) return;
    xpLog('logout', 'session cleared');
    this.set({ kind: 'anonymous' });
  }

  /**
   * 打一个业务接口；遇到 12010101 就续期后重试一次。
   * 仅服务端明确拒收令牌时才切 `relogin`；网络异常保留 `active`，调用方只需处理抛出的错误。
   *
   * 服务端密钥池按 deviceId 只认最近一次下发，并发取池会使先发出的签名失效，
   * 因此全部业务请求必须串行经过这条队列。
   *
   * `opts.retryOnExpired === false` 时禁用内建续期重试，把 12010101 原样抛给调用方：
   * 远程启动服务层需要自己控制「最多刷新一次 + 重试一次」，避免内层续期与服务层
   * `refreshNow` 叠乘成两次续期。此时队列仍照常串行。
   */
  call<T = any>(path: string, body?: unknown, opts?: { retryOnExpired?: boolean }): Promise<T> {
    return this.requestQueue.run(() => this.callNow<T>(path, body, opts));
  }

  private async callNow<T = any>(
    path: string,
    body?: unknown,
    opts?: { retryOnExpired?: boolean },
  ): Promise<T> {
    // 发起业务请求前固定代次：请求在途期间若已登出/换号/重登，过期重试触发的续期
    // 不得捕获新会话的代次并去覆盖或踢掉新会话。
    const startGen = this.lifecycleGen;
    const s = this.state;
    if (s.kind !== 'active') throw new Error('未登录');
    try {
      const r = await this.api.call(path, {
        deviceId: this.deviceIdValue,
        accessToken: s.session.accessToken,
        uid: s.session.uid,
        body,
      });
      return r.json.data as T;
    } catch (e) {
      if (e instanceof ApiError && e.code === CODE_TOKEN_EXPIRED) {
        if (opts?.retryOnExpired === false) throw e;
        xpLog('call', `code=${e.code} desc=${e.desc} -> refresh and retry once`);
        const renewed = await this.refreshNowUnqueued(s.session, startGen);
        const r = await this.api.call(path, {
          deviceId: this.deviceIdValue,
          accessToken: renewed.accessToken,
          uid: renewed.uid,
          body,
        });
        return r.json.data as T;
      }
      throw e;
    }
  }

  /** 立刻续期。认证拒收时切 `relogin`，瞬时异常保留 `active`，均向外抛错。 */
  async refreshNow(): Promise<Session> {
    return this.requestQueue.run(() => {
      const s = this.state;
      if (s.kind !== 'active') throw new Error('未登录，无法续期');
      return this.refreshNowUnqueued(s.session);
    });
  }

  private async refreshNowUnqueued(current: Session, startGen?: number): Promise<Session> {
    const gen = startGen ?? this.lifecycleGen;
    const started = Date.now();
    if (gen !== this.lifecycleGen) {
      xpLog('refresh', `stale start discarded costMs=${Date.now() - started}`, 'w');
      throw new Error('会话已变更，已丢弃过期续期结果');
    }
    xpLog('refresh', `start atLen=${current.accessToken.length} rtLen=${current.refreshToken.length} rtIsJwt=${current.refreshToken.startsWith('eyJ')}`);
    try {
      const next = await refreshSession(this.api, this.deviceIdValue, current);
      if (gen !== this.lifecycleGen) {
        xpLog('refresh', `stale success discarded costMs=${Date.now() - started}`, 'w');
        throw new Error('会话已变更，已丢弃过期续期结果');
      }
      const persisted = await this.persist(next, gen);
      if (!persisted || gen !== this.lifecycleGen) {
        xpLog('refresh', `stale success discarded costMs=${Date.now() - started}`, 'w');
        throw new Error('会话已变更，已丢弃过期续期结果');
      }
      this.lastRefreshAt = Date.now();
      this.set({ kind: 'active', session: next, lastRefreshAt: this.lastRefreshAt });
      xpLog('refresh', `ok costMs=${Date.now() - started} newAtLen=${next.accessToken.length} newRtLen=${next.refreshToken.length} atExpiresInS=${Math.round((next.expiresAt - this.lastRefreshAt) / 1000)} rtExpiresInS=${Math.round((next.refreshExpiresAt - this.lastRefreshAt) / 1000)}`);
      return next;
    } catch (e) {
      // 续期期间已登出/重登/进入 relogin：这是旧会话的任务，彻底丢弃，
      // 不得停新会话的定时器、不得把新会话踢回 relogin、不得通知失效。
      if (gen !== this.lifecycleGen) {
        const staleReason = e instanceof ApiError ? `${e.code} ${e.desc}` : String(e);
        xpLog('refresh', `stale failure discarded costMs=${Date.now() - started} reason=${staleReason}`, 'w');
        throw e;
      }
      const reason = e instanceof ApiError ? `${e.code} ${e.desc}` : String(e);
      const decision = decideRefreshFailure(e);
      if (decision === 'relogin') {
        this.lifecycleGen += 1;
        this.stopTimer();
        xpLog('refresh', `FAIL costMs=${Date.now() - started} reason=${reason} -> relogin`, 'w');
        this.notifyInvalidated(current.uid ?? null);
        this.set({ kind: 'relogin', reason });
      } else {
        xpLog('refresh', `FAIL costMs=${Date.now() - started} reason=${reason} -> keep-active`, 'w');
        // 冷启动 action==='refresh' 时 state 仍在 loading，瞬时断网需回落为 active，
        // 避免首屏卡死在加载态且后续切网重连无法拉起。
        if (this.state.kind === 'loading') {
          this.set({ kind: 'active', session: current, lastRefreshAt: this.lastRefreshAt });
        }
      }
      throw e;
    }
  }

  private async persist(session: Session, gen?: number): Promise<boolean> {
    if (gen !== undefined && gen !== this.lifecycleGen) return false;
    await native.storageSet(
      StorageKey.session,
      JSON.stringify({ session, lastRefreshAt: Date.now() }),
    );
    if (gen !== undefined && gen !== this.lifecycleGen) return false;
    await native.storageSet(StorageKey.lastRefresh, String(Date.now()));
    if (gen !== undefined && gen !== this.lifecycleGen) return false;
    return true;
  }

  private startTimer() {
    this.stopTimer();
    this.timer = setInterval(() => {
      xpLog('timer', `interval fired everyMs=${REFRESH_INTERVAL_MS}`);
      this.refreshNow().catch(() => {
        // 认证失效已切 relogin；瞬时网络异常保留 active 等下轮或下次请求重试
      });
    }, REFRESH_INTERVAL_MS);
  }

  private stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function randomDeviceId(): string {
  let out = '';
  for (let i = 0; i < 32; i++) out += '0123456789abcdef'[Math.floor(Math.random() * 16)];
  return out;
}

export const sessionStore = new SessionStore();
