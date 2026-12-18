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

class SessionStore {
  private state: SessionState = { kind: 'loading' };
  private listeners = new Set<Listener>();
  private timer: ReturnType<typeof setInterval> | null = null;
  readonly api = new XpApi(nativeHttp);
  private deviceIdValue = '';
  private lastRefreshAt = 0;
  private readonly requestQueue = new SerialCallQueue();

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

  private set(s: SessionState) {
    this.state = s;
    for (const fn of this.listeners) fn(s);
  }

  /** 设备号首次启动生成一次并固定：密钥池与设备指纹都依赖它。 */
  async init(): Promise<void> {
    let di = await native.storageGet(StorageKey.deviceId);
    if (!di) {
      di = randomDeviceId();
      await native.storageSet(StorageKey.deviceId, di);
    }
    this.deviceIdValue = di;

    const raw = await native.storageGet(StorageKey.session);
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
      await native.storageRemove(StorageKey.session);
      this.set({ kind: 'relogin', reason: '登录已失效，请重新登录' });
      return;
    }
    if (action === 'refresh') {
      // 先续期再置 active：避免 App 首屏业务请求与预热各触发一次 refresh。
      // 瞬时断网时 refreshNowUnqueued 会回落为 active，认证失效则已切 relogin。
      try {
        await this.requestQueue.run(() => this.refreshNowUnqueued(saved.session));
      } catch {
        // 状态已在 refreshNowUnqueued 中按失败类型落定
      }
    } else {
      this.set({ kind: 'active', session: saved.session, lastRefreshAt: saved.lastRefreshAt });
    }
    if (this.state.kind === 'active') this.startTimer();
  }

  async adopt(session: Session): Promise<void> {
    await this.persist(session);
    this.set({ kind: 'active', session, lastRefreshAt: Date.now() });
    xpLog('adopt', `login atExpiresInS=${Math.round((session.expiresAt - Date.now()) / 1000)} rtExpiresInS=${Math.round((session.refreshExpiresAt - Date.now()) / 1000)}`);
    this.startTimer();
  }

  /**
   * 仅演示模式（`__DEV__`）的最小 dev hook：注入一个虚构的 active 会话，绕过真实登录
   * 与续期。不落盘、不启动续期定时器——演示态不依赖任何真实网络。
   */
  adoptDemoSession(session: Session): void {
    this.stopTimer();
    this.lastRefreshAt = Date.now();
    this.set({ kind: 'active', session, lastRefreshAt: this.lastRefreshAt });
    xpLog('adopt', 'demo session injected');
  }

  async logout(): Promise<void> {
    this.stopTimer();
    await native.storageRemove(StorageKey.session);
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
        const renewed = await this.refreshNowUnqueued(s.session);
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

  private async refreshNowUnqueued(current: Session): Promise<Session> {
    const started = Date.now();
    xpLog('refresh', `start atLen=${current.accessToken.length} rtLen=${current.refreshToken.length} rtIsJwt=${current.refreshToken.startsWith('eyJ')}`);
    try {
      const next = await refreshSession(this.api, this.deviceIdValue, current);
      await this.persist(next);
      this.lastRefreshAt = Date.now();
      this.set({ kind: 'active', session: next, lastRefreshAt: this.lastRefreshAt });
      xpLog('refresh', `ok costMs=${Date.now() - started} newAtLen=${next.accessToken.length} newRtLen=${next.refreshToken.length} atExpiresInS=${Math.round((next.expiresAt - this.lastRefreshAt) / 1000)} rtExpiresInS=${Math.round((next.refreshExpiresAt - this.lastRefreshAt) / 1000)}`);
      return next;
    } catch (e) {
      const reason = e instanceof ApiError ? `${e.code} ${e.desc}` : String(e);
      const decision = decideRefreshFailure(e);
      if (decision === 'relogin') {
        this.stopTimer();
        xpLog('refresh', `FAIL costMs=${Date.now() - started} reason=${reason} -> relogin`, 'w');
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

  private async persist(session: Session) {
    await native.storageSet(
      StorageKey.session,
      JSON.stringify({ session, lastRefreshAt: Date.now() }),
    );
    await native.storageSet(StorageKey.lastRefresh, String(Date.now()));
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
