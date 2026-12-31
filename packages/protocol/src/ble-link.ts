/**
 * 常驻 BLE 连接：把「一条命令一条连接」改成「一条连接多条命令」。
 *
 * 官方 App 也是这样，但真正的约束比「保持连接」更深一层：**车端要求连上后立刻
 * 完成三段认证，不发就约 5 秒断开**（实测：连上后 4.88–4.93 s 车端 `status=19`
 * 主动断开，连续 8 个周期波动 <0.05 s，是固定计时器不是抢连接槽）。而认证材料
 * 是一次性的——`BleV2MaterialService.take()` 每条消息只能用一次、失败也不归还。
 *
 * 因此「保持」= 连上即认证 + 周期性重鉴权（每轮重新取一条材料），不是「只建连」。
 * 官方 App 一次 65 分钟抓包里自动重鉴权 31 轮、中位间隔约 127 秒，同此机制。
 *
 * 计时为什么可注入：RN 的 `setTimeout` 走宿主(View)时钟，Activity 退到后台后会被
 * 暂停，息屏后台时重连与重鉴权的定时器一次都不触发（实测被踢后数分钟零重连）。
 * 所以接入层注入一套原生计时（前台服务持唤醒锁时主线程消息照常执行），本类只调度
 * 延迟、不关心底层是 JS 还是原生。
 *
 * 职责边界：
 * - `hold()` 之后由本类持有连接：连上→认证→按 `reauthIntervalMs` 重鉴权，
 *   断开按指数退避重连，直到 `release()`；
 * - `execute()` 在 hold 期间复用已认证的连接，不碰建连与断开；
 * - 未 hold 时 `execute()` 仍是一条命令一条连接，与 `BleSession` 原行为一致。
 *
 * 不把这件事塞进 `BleSession`：它的 `execute()` 在 `finally` 必断是刻意的契约
 * （认证材料不可重放），常驻需要的是另一个连接生命周期，两者混在一起会让
 * 「一次操作一次连接」这条已有契约失去保护。
 */
import {
  BleSession, isBleAuthenticationRejectedError, type BleCommandAck, type BleCommandOptions,
  type BleStage, type BleTransport, type BleTransportConnectOptions,
} from './ble-session.ts';
import type { TimeoutScheduler } from './timers.ts';

export type BleLinkState =
  | { kind: 'idle' }
  | { kind: 'connecting'; mac: string }
  | { kind: 'authenticating'; mac: string }
  | { kind: 'connected'; mac: string }
  | { kind: 'backoff'; mac: string; retryInMs: number; attempts: number };

/** 释放动作的可观测结果（只含脱敏 token，绝不带对端地址/帧内容）。 */
export type BleLinkReleaseResult = 'executed' | 'skipped_stale_gen' | 'error';

/** 一次认证握手所需材料，由调用方每条重新提供（材料一次性）。 */
export type BleLinkAuthMaterial = {
  appN: Uint8Array;
  keyMac: string;
} & ({
  createAuthCipher(appN: Uint8Array, carN: Uint8Array): Promise<Uint8Array>;
  verifyKey?: never;
  verifyRandom?: never;
} | {
  verifyKey: string;
  verifyRandom: number;
  createAuthCipher?: never;
});

/**
 * 延迟驱动。`retry`/`reauth` 各留一个待触发的把手，`cancel*` 取消当前待触发项。
 * 接入层用原生计时实现它，避免 RN 的 setTimeout 在后台被暂停。
 */
export interface BleLinkTimers {
  retry(mac: string, delayMs: number, run: () => void): void;
  reauth(mac: string, delayMs: number, run: () => void): void;
  cancelRetry(): void;
  cancelReauth(): void;
}

export interface BleLinkOptions {
  /** 首次重连等待；之后按 2 的幂翻倍。 */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /**
   * 重鉴权周期。车端约每 5 s 踢掉「连上不认证」的连接；实测一次认证后连接稳定
   * 保持约 120 s，与官方 App 的 ~127 s 重鉴权周期吻合，故取 120 s。
   */
  reauthIntervalMs?: number;
  /** 退避/重鉴权的计时驱动；不给则用 JS setTimeout（前台/测试场景足够）。 */
  timers?: BleLinkTimers;
  /**
   * 会话内握手/指令回执超时的计时驱动。
   *
   * 与 `timers` 分开：退避/重鉴权只关心「多久后重跑」，而这里关心「多久没回包就
   * 判超时」。两者都由原生 Handler 实现，但超时还必须能取消（成功后别再把计时留着）。
   */
  timeouts?: TimeoutScheduler;
  onStateChange?(state: BleLinkState): void;
  /** 操作阶段由 `BleSession` 发出，供 UI 显示「认证中/指令中」。 */
  onStage?(stage: BleStage): void;
  /**
   * 判定「重试没有意义」的错误（权限被拒、蓝牙关闭、设备不支持）。
   *
   * 常驻重连是无限退避的，所以缺了这条判据时，用户拒绝一次蓝牙权限就会变成
   * 每 30 s 一次的无效重连。
   */
  isPermanentError?(error: unknown): boolean;
  /** 脱敏链路诊断（代次/阶段/耗时/帧类型与长度/接受或忽略原因/释放结果）。 */
  onDiagnostic?(line: string): void;
  /** 车端明确拒绝鉴权（不限普通断连/超时）；单次命令的拒收由 execute 抛错给调用方。 */
  onAuthRejected?(context: 'hold' | 'reauth'): void;
}

const DEFAULT_BASE_DELAY_MS = 1000;
/**
 * 退避上限。
 *
 * 2026-11-20 由 30 s 降到 10 s：车辆整天不在蓝牙范围时，这个退避会一直空转——
 * 实测一天白跑 1219 次建连失败（每次 = 退避 30 s + 建连超时 3 s ≈ 33 s 一轮）。
 * 它只影响"链路掉了之后多久重试一次"，与解锁（走扫描态）无关，所以缩短不会
 * 让解锁变慢；闭锁已经有云端 MQTT 兜底，也不必靠高频重连来保证送达。
 */
const DEFAULT_MAX_DELAY_MS = 10_000;
const DEFAULT_REAUTH_INTERVAL_MS = 120_000;

/** 默认计时：直接回落 JS setTimeout（会被 RN 后台暂停，故接入层要覆盖）。 */
export function defaultBleLinkTimers(): BleLinkTimers {
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let reauthTimer: ReturnType<typeof setTimeout> | undefined;
  const clear = (t: ReturnType<typeof setTimeout> | undefined) => { if (t !== undefined) clearTimeout(t); };
  return {
    retry(_mac, delayMs, run) {
      clear(retryTimer);
      retryTimer = setTimeout(() => { retryTimer = undefined; run(); }, delayMs);
    },
    reauth(_mac, delayMs, run) {
      clear(reauthTimer);
      reauthTimer = setTimeout(() => { reauthTimer = undefined; run(); }, delayMs);
    },
    cancelRetry() { clear(retryTimer); retryTimer = undefined; },
    cancelReauth() { clear(reauthTimer); reauthTimer = undefined; },
  };
}

/** 固定诊断错误码白名单：绝不透传任意原始错误消息/帧内容。 */
const DIAGNOSTIC_TOKENS = new Set([
  'link_released', 'authentication_failed', 'transport_drop', 'connect_failed',
  'auth_material_unavailable', 'permanent_error', 'release', 'stale_connect',
  'stale_release', 'material', 'after_material', 'material_unavailable',
  'epoch_changed', 'no_slot', 'slot_changed', 'timeout', 'cancelled',
  'permission_denied', 'unsupported', 'bluetooth_off', 'link_authenticating',
  'link_not_connected', 'busy', 'auth_failed', 'disconnected', 'other',
]);

function diagnosticToken(raw: unknown): string {
  const text = (raw instanceof Error ? raw.message : String(raw ?? '')).trim();
  if (DIAGNOSTIC_TOKENS.has(text)) return text;
  const gatt = /^GATT disconnected:\s*(\d+)/i.exec(text);
  if (gatt) return `gatt_disconnected_${gatt[1]}`;
  const lower = text.toLowerCase();
  if (lower.includes('permission')) return 'permission_denied';
  if (lower.includes('not supported')) return 'unsupported';
  if (lower.includes('switched off') || lower.includes('bluetooth off')) return 'bluetooth_off';
  if (lower.includes('authenticating')) return 'link_authenticating';
  if (lower.includes('not connected')) return 'link_not_connected';
  if (lower.includes('already running')) return 'busy';
  if (lower.includes('timeout')) return 'timeout';
  if (lower.includes('cancelled') || lower.includes('aborted')) return 'cancelled';
  if (lower.includes('material') || lower.includes('no unused')) return 'material_unavailable';
  if (lower.includes('disconnect')) return 'disconnected';
  if (lower.includes('verify') || lower.includes('auth') || lower.includes('invalid') || lower.includes('handshake')) return 'auth_failed';
  return 'other';
}

function frameLabel(data: Uint8Array): string {
  if (data.length < 2) return 'unknown';
  const kind = ((data[0] << 8) | data[1]) >>> 0;
  if (kind === 0xef01) return data.length >= 3 && data[2] === 0x04 ? 'auth_appn' : data.length >= 3 && data[2] === 0x10 ? 'auth_verify' : 'unknown';
  if (kind === 0xed11) return 'command';
  return 'unknown';
}

export class BleLink {
  private readonly transport: BleTransport;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly reauthIntervalMs: number;
  private readonly timers: BleLinkTimers;
  private readonly onStateChange?: (state: BleLinkState) => void;
  private readonly onStage?: (stage: BleStage) => void;
  private readonly isPermanentError?: (error: unknown) => boolean;
  private readonly onDiagnostic?: (line: string) => void;
  private readonly onAuthRejected?: (context: 'hold' | 'reauth') => void;
  private readonly session: BleSession;
  private mac = '';
  private held = false;
  /** 底层 GATT 槽当前由本代次占用；只有 release 出结果（executed/error/skipped）后才清。 */
  private slotGen: number | null = null;
  /** 当前逻辑连接代次：所有物理连接（含非持链临时连接）共用单调分配器，从 1 起唯一。 */
  private epoch = 0;
  private nextConnectionGen = 1;
  /** 非持链临时连接本次占用的代次；用于把 connect/disconnect/事件过滤绑定到同一实例。 */
  private activeSessionGen: number | null = null;
  /** 在途临时操作：hold 必须等它按自己的代次收尾，release 必须取消它。 */
  private ephemeral?: { gen: number; controller: AbortController; done: Promise<void> };
  /** hold 请求序号：release/切车递增，等待 ephemeral.done 的旧 hold 醒来后据此作废。 */
  private holdSeq = 0;
  private transportOpen = false;
  private authenticated = false;
  private authGen: number | null = null;
  private authAbort?: AbortController;
  private authPromise?: Promise<void>;
  private connectAbort?: { gen: number; controller: AbortController };
  private activeConnect?: { gen: number; promise: Promise<void> };
  private pendingRelease: Promise<void> = Promise.resolve();
  private connectionStartedAt = Date.now();
  private attempts = 0;
  private offDrop?: () => void;
  private state: BleLinkState = { kind: 'idle' };
  /** 认证材料的提供者；由接入层注入，每条重鉴权都会调用一次取新材料。 */
  private readonly authMaterial: (mac: string) => Promise<BleLinkAuthMaterial>;

  constructor(
    transport: BleTransport,
    authMaterial: (mac: string) => Promise<BleLinkAuthMaterial>,
    options: BleLinkOptions = {},
  ) {
    this.transport = transport;
    this.authMaterial = authMaterial;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.reauthIntervalMs = options.reauthIntervalMs ?? DEFAULT_REAUTH_INTERVAL_MS;
    this.timers = options.timers ?? defaultBleLinkTimers();
    this.onStateChange = options.onStateChange;
    this.onStage = options.onStage;
    this.isPermanentError = options.isPermanentError;
    this.onDiagnostic = options.onDiagnostic;
    this.onAuthRejected = options.onAuthRejected;
    // 会话层拿到的永远是这层代理：hold 期间它把 connect 变成幂等、把 disconnect
    // 变成空操作，于是 `BleSession` 不用知道自己是在常驻模式下工作。
    this.session = new BleSession({
      connect: (mac, options) => this.connectThroughSession(mac, options),
      write: (data) => this.transport.write(data),
      disconnect: () => this.disconnectThroughSession(),
      // 旧代次的迟到帧只留一条脱敏诊断，绝不投进新代次的 waiter。
      onData: (cb) => {
        const gen = this.currentSessionGen();
        return this.transport.onData((data) => {
          if (gen !== this.currentSessionGen() || (this.held && !this.transportOpen)) {
            this.linkDiag(
              gen,
              this.phase,
              `rx frame=${frameLabel(data)} len=${data.length} accepted=false reason=stale_gen`,
            );
            return;
          }
          cb(data);
        });
      },
      onDisconnect: (cb) => {
        const gen = this.currentSessionGen();
        return this.transport.onDisconnect((reason) => {
          if (gen !== this.currentSessionGen()) return;
          cb(reason);
        });
      },
    }, (stage) => this.onStage?.(stage), options.timeouts, (message) => {
      this.emitDiag(`link ${message} t=+${Math.max(0, Date.now() - this.connectionStartedAt)}ms`);
    });
  }

  private allocateConnectionGen(): number {
    const gen = this.nextConnectionGen;
    this.nextConnectionGen += 1;
    return gen;
  }
  private currentSessionGen(): number {
    return this.activeSessionGen ?? this.epoch;
  }

  /** 只有认证完成后才算「已连接可用」；连接中/认证中不是可用链路。 */
  get connected(): boolean { return this.authenticated && this.transportOpen; }
  /** 是否处于 held（含连接中/认证中/退避重连），用于扫描与建连互斥判断。 */
  get holding(): boolean { return this.held; }
  get authenticating(): boolean { return this.state.kind === 'authenticating' || this.authGen !== null; }
  get current(): BleLinkState { return this.state; }
  get generation(): number { return this.epoch; }
  get phase(): 'idle' | 'connecting' | 'authenticating' | 'ready' | 'backoff' {
    if (this.connected) return 'ready';
    switch (this.state.kind) {
      case 'connecting': return 'connecting';
      case 'authenticating': return 'authenticating';
      case 'backoff': return 'backoff';
      default: return 'idle';
    }
  }

  /**
   * 持有连接。立即发起一次连接并认证；失败不抛给调用方，而是进入退避重连，
   * 因为常驻连接的意义就是「不需要用户再点一次」。
   */
  async hold(mac: string): Promise<void> {
    const holdSeq = ++this.holdSeq;
    const pendingEphemeral = this.ephemeral;
    if (pendingEphemeral) {
      await pendingEphemeral.done;
      if (holdSeq !== this.holdSeq) return;
    }
    const target = mac.toUpperCase();
    if (this.held && this.mac !== target) {
      const releasing = this.release();
      // release() 入口同步递增 holdSeq；等待关闭期间若外部再次 release/切车，本次 hold 作废。
      const afterReleaseSeq = this.holdSeq;
      await releasing;
      if (this.holdSeq !== afterReleaseSeq) return;
    }
    this.mac = target;
    this.held = true;
    this.timers.cancelRetry();
    if (this.connected) return;
    if (this.activeConnect && this.activeConnect.gen === this.epoch) {
      await this.activeConnect.promise;
      return;
    }
    this.connectionStartedAt = Date.now();
    await this.startConnect();
  }

  /** 放手：取消退避与重鉴权、断连并归还底层槽，之后不再自动重连；返回可观测的释放结果。 */
  async release(): Promise<BleLinkReleaseResult> {
    this.holdSeq += 1;
    const gen = this.epoch;
    const slot = this.slotGen;
    const pendingAuth = this.authPromise;
    this.held = false;
    this.attempts = 0;
    this.timers.cancelRetry();
    this.timers.cancelReauth();
    this.offDrop?.();
    this.offDrop = undefined;
    this.linkDiag(gen, this.phase, 'event=release_request');
    this.abortAuth('link released');
    this.abortConnect('link released');
    this.abortEphemeral('link released');
    this.epoch = this.allocateConnectionGen();
    this.authGen = null;
    this.authenticated = false;
    this.transportOpen = false;
    this.setState({ kind: 'idle' });
    // 槽位先同步标记并真正发起断开，新 hold 的连接任务会等这个释放屏障完成。
    const releaseTask = slot !== null && this.slotGen === slot
      ? this.disconnectSlot(slot, 'release')
      : this.logReleaseWithoutSlot(gen, slot);
    if (pendingAuth) await pendingAuth.catch(() => {});
    const outcome = await releaseTask;
    return outcome;
  }

  /**
   * 常驻模式下由本类掌握连接；未 hold 时退回 `BleSession` 的一次性行为。
   *
   * 退避窗口里用户点了车控，不能直接报「未连接」——那会把「保持连接」变成
   * 「连接断了就别用」。这里立刻补一次连接（含认证）再执行，失败才报错。
   *
   * 认证未完成时禁止任何命令抢占同一 `BleSession`：直接拒绝为
   * `BLE link authenticating`，绝不能让两个操作撞成 `already running`。
   */
  async execute(options: BleCommandOptions): Promise<BleCommandAck> {
    if (this.held && options.mac.toUpperCase() !== this.mac) {
      // 手上连着 A 车，用户去控 B 车：不换连接就是往 A 车的链路上发 B 车的指令。
      await this.hold(options.mac);
    }
    if (this.held) {
      if (this.authenticating) {
        this.linkDiag(this.epoch, this.phase, 'event=execute_rejected reason=link_authenticating');
        throw new Error('BLE link authenticating');
      }
      if (!this.connected) {
        this.timers.cancelRetry();
        await this.startConnect();
        if (this.authenticating) {
          this.linkDiag(this.epoch, this.phase, 'event=execute_rejected reason=link_authenticating');
          throw new Error('BLE link authenticating');
        }
        if (!this.connected) throw new Error('BLE link is not connected');
      }
      this.timers.cancelReauth();
      this.session.setDiagnosticGeneration(this.epoch);
      try {
        return await this.session.execute(options);
      } finally {
        this.scheduleReauth();
      }
    }
    if (this.activeSessionGen !== null) throw new Error('BLE operation already running');
    const gen = this.allocateConnectionGen();
    const controller = new AbortController();
    const callerSignal = options.signal;
    const forwardAbort = (): void => {
      if (!controller.signal.aborted) controller.abort(callerSignal?.reason);
    };
    if (callerSignal?.aborted) controller.abort(callerSignal.reason);
    else callerSignal?.addEventListener('abort', forwardAbort, { once: true });
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const ephemeral = { gen, controller, done };
    this.epoch = gen;
    this.activeSessionGen = gen;
    this.ephemeral = ephemeral;
    this.connectionStartedAt = Date.now();
    this.session.setDiagnosticGeneration(gen);
    try {
      return await this.session.execute({ ...options, signal: controller.signal });
    } finally {
      callerSignal?.removeEventListener('abort', forwardAbort);
      if (this.activeSessionGen === gen) this.activeSessionGen = null;
      if (this.ephemeral === ephemeral) this.ephemeral = undefined;
      resolveDone();
    }
  }

  private async connectThroughSession(mac: string, options?: BleTransportConnectOptions): Promise<void> {
    const ephemeralGen = this.activeSessionGen;
    if (ephemeralGen !== null) {
      const signal = this.ephemeral?.gen === ephemeralGen
        ? this.ephemeral.controller.signal
        : options?.signal;
      await this.transport.connect(mac, { ...options, generation: ephemeralGen, signal });
      return;
    }
    if (this.held) {
      // hold 期间连接已由 hold()/退避负责建好；会话只复用，不重建。
      if (this.connected && mac.toUpperCase() === this.mac) return;
      throw new Error(this.authenticating ? 'BLE link authenticating' : 'BLE link is reconnecting');
    }
    const gen = this.currentSessionGen();
    await this.transport.connect(mac, { ...options, generation: gen });
  }

  private async disconnectThroughSession(): Promise<void> {
    // 临时操作必须在收尾时按它自己的代次释放槽位，即使此后已有新 held 标志也不能跳过。
    const ephemeralGen = this.activeSessionGen;
    if (ephemeralGen !== null) {
      if (ephemeralGen <= 0) return;
      await this.transport.disconnect({ generation: ephemeralGen });
      return;
    }
    // hold 期间一条命令结束不能把常驻连接拆掉；断开时机归 release() 与车端。
    if (this.held) return;
    const gen = this.currentSessionGen();
    if (gen <= 0) return;
    await this.transport.disconnect({ generation: gen });
  }

  private startConnect(): Promise<void> {
    if (this.activeConnect && this.activeConnect.gen === this.epoch) return this.activeConnect.promise;
    const gen = this.allocateConnectionGen();
    this.epoch = gen;
    if (!this.connectAbort || this.connectAbort.gen !== gen) {
      this.connectAbort = { gen, controller: new AbortController() };
    }
    const task = this.connectInner(gen).finally(() => {
      if (this.activeConnect?.promise === task) this.activeConnect = undefined;
      if (this.connectAbort?.gen === gen) this.connectAbort = undefined;
    });
    this.activeConnect = { gen, promise: task };
    return task;
  }

  /** 每一代建连都重新绑定断链监听，避免 failConnection 解绑后自动重连成「聋子链路」。 */
  private armDropListener(gen: number): void {
    this.offDrop?.();
    this.offDrop = this.transport.onDisconnect((reason) => this.onTransportDrop(gen, reason));
  }

  private async connectInner(gen: number): Promise<void> {
    if (!this.held || gen !== this.epoch) return;
    this.setState({ kind: 'connecting', mac: this.mac });
    await this.pendingRelease;
    if (!this.held || gen !== this.epoch) return;
    this.slotGen = gen;
    this.connectionStartedAt = Date.now();
    this.linkDiag(gen, 'connecting', 'event=connect_start');
    this.armDropListener(gen);
    const signal = this.connectAbort?.gen === gen ? this.connectAbort.controller.signal : undefined;
    try {
      await this.transport.connect(this.mac, { signal, generation: gen });
    } catch (error) {
      if (gen !== this.epoch) {
        this.linkDiag(gen, this.phase, 'event=connect_stale reason=epoch_changed');
        await this.releaseStaleSlot(gen, 'stale_connect');
        return;
      }
      if (this.isPermanentError?.(error)) {
        // 前置条件不满足时重连只会空转：直接放手，等用户处理后重新 prepare。
        this.held = false;
        this.attempts = 0;
        this.offDrop?.();
        this.offDrop = undefined;
        this.abortConnect('permanent_error');
        this.epoch = this.allocateConnectionGen();
        this.authGen = null;
        this.setState({ kind: 'idle' });
        await this.disconnectSlot(gen, 'permanent_error');
        return;
      }
      this.linkDiag(gen, 'connecting', `event=connect_failed reason=${diagnosticToken(error)}`);
      await this.failConnection(gen, 'connect_failed');
      return;
    }
    if (gen !== this.epoch || !this.held) {
      this.linkDiag(gen, this.phase, 'event=connect_stale reason=epoch_changed');
      await this.releaseStaleSlot(gen, 'stale_connect');
      return;
    }
    this.transportOpen = true;
    this.attempts = 0;
    this.linkDiag(gen, 'authenticating', 'event=transport_connected');
    this.setState({ kind: 'authenticating', mac: this.mac });
    // 连上即认证：不发握手车端约 5 s 就断开。认证失败按退避重来。
    await this.authenticateNow(gen, 'hold');
  }

  /** 用一条新材料做一次三段握手；失败时按连接掉线处理（重连会重新认证）。 */
  private async authenticateNow(gen: number, context: 'hold' | 'reauth'): Promise<void> {
    if (!this.held || gen !== this.epoch || !this.transportOpen) return;
    this.authGen = gen;
    this.authenticated = false;
    this.session.setDiagnosticGeneration(gen);
    this.linkDiag(gen, 'authenticating', 'event=auth_start');
    let material: BleLinkAuthMaterial;
    try {
      material = await this.authMaterial(this.mac);
    } catch (error) {
      if (!this.held || gen !== this.epoch) {
        this.linkDiag(gen, this.phase, 'event=auth_stale reason=material');
        return;
      }
      this.linkDiag(gen, 'authenticating', `event=auth_failed reason=material_unavailable detail=${diagnosticToken(error)}`);
      await this.failConnection(gen, 'auth_material_unavailable');
      return;
    }
    if (!this.held || gen !== this.epoch || !this.transportOpen) {
      this.linkDiag(gen, this.phase, 'event=auth_stale reason=after_material');
      return;
    }
    const controller = new AbortController();
    this.authAbort = controller;
    let ok = false;
    let failure: unknown = '';
    let settledPromise: Promise<void> | undefined;
    try {
      const authPromise = this.session.authenticate({ mac: this.mac, ...material, signal: controller.signal });
      settledPromise = authPromise.then(() => undefined, () => undefined);
      this.authPromise = settledPromise;
      await authPromise;
      ok = true;
    } catch (error) {
      failure = error;
    } finally {
      if (this.authAbort === controller) this.authAbort = undefined;
      if (this.authGen === gen) this.authGen = null;
      if (settledPromise !== undefined && this.authPromise === settledPromise) this.authPromise = undefined;
    }
    if (!this.held || gen !== this.epoch || !this.transportOpen) {
      this.linkDiag(gen, this.phase, `event=auth_stale_rejected ok=${ok}`);
      return;
    }
    if (!ok) {
      this.linkDiag(gen, this.phase, `event=auth_failed reason=${diagnosticToken(failure)}`);
      if (isBleAuthenticationRejectedError(failure)) {
        try { this.onAuthRejected?.(context); } catch { /* 拒收通知失败不影响链路收尾 */ }
      }
      await this.failConnection(gen, 'authentication_failed');
      return;
    }
    this.authenticated = true;
    this.linkDiag(gen, 'ready', 'event=authenticated');
    this.setState({ kind: 'connected', mac: this.mac });
    this.scheduleReauth();
  }

  private scheduleReauth(): void {
    if (!this.held || !this.connected) return;
    this.timers.cancelReauth();
    const gen = this.epoch;
    this.timers.reauth(this.mac, this.reauthIntervalMs, () => {
      if (!this.held || gen !== this.epoch || !this.connected) return;
      void this.reauthenticate(gen);
    });
  }

  private async reauthenticate(gen: number): Promise<void> {
    if (!this.held || gen !== this.epoch || !this.connected) return;
    this.authenticated = false;
    this.linkDiag(gen, 'authenticating', 'event=reauth_start');
    this.setState({ kind: 'authenticating', mac: this.mac });
    await this.authenticateNow(gen, 'reauth');
  }

  private abortAuth(reason: string): void {
    const controller = this.authAbort;
    this.authAbort = undefined;
    if (controller && !controller.signal.aborted) {
      try { controller.abort(new Error(reason)); } catch { /* 忽略 abort 回调异常 */ }
    }
  }

  private abortConnect(reason: string): void {
    const pending = this.connectAbort;
    this.connectAbort = undefined;
    if (pending && !pending.controller.signal.aborted) {
      try { pending.controller.abort(new Error(reason)); } catch { /* 忽略 abort 回调异常 */ }
    }
  }

  private abortEphemeral(reason: string): void {
    const pending = this.ephemeral;
    if (pending && !pending.controller.signal.aborted) {
      try { pending.controller.abort(new Error(reason)); } catch { /* 忽略 abort 回调异常 */ }
    }
  }

  private onTransportDrop(gen: number, reason: string): void {
    if (gen !== this.epoch) {
      this.linkDiag(gen, this.phase, `event=drop_stale reason=${diagnosticToken(reason)}`);
      return;
    }
    if (!this.held) return;
    this.linkDiag(gen, this.phase, `event=drop reason=${diagnosticToken(reason)}`);
    void this.failConnection(gen, 'transport_drop');
  }

  /** 认证失败/异常断连/连接失败统一入口：作废代次、真正释放底层槽、再排退避。 */
  private failConnection(gen: number, reason: string): Promise<void> {
    if (gen !== this.epoch) {
      this.linkDiag(gen, this.phase, `release=skipped_stale_gen reason=${diagnosticToken(reason)}`);
      return Promise.resolve();
    }
    this.timers.cancelReauth();
    this.authenticated = false;
    this.transportOpen = false;
    this.offDrop?.();
    this.offDrop = undefined;
    this.abortAuth(reason);
    this.abortConnect(reason);
    this.epoch = this.allocateConnectionGen();
    this.authGen = null;
    const disconnect = this.disconnectSlot(gen, reason);
    if (this.held) this.scheduleRetry();
    return disconnect.then(() => undefined);
  }

  private logReleaseWithoutSlot(gen: number, slot: number | null): Promise<BleLinkReleaseResult> {
    const result: BleLinkReleaseResult = 'skipped_stale_gen';
    this.linkDiag(
      gen,
      this.phase,
      `release=${result} reason=${slot === null ? 'no_slot' : 'slot_changed'}`,
    );
    return Promise.resolve(result);
  }

  /**
   * 真正归还当前代次的底层 GATT 槽。先同步把 slotGen 置空并立刻发起断连，
   * 保证后续新 hold 等的是同一个释放屏障；过期代次只记 skipped_stale_gen。
   */
  private disconnectSlot(gen: number, reason: string): Promise<BleLinkReleaseResult> {
    const safeReason = diagnosticToken(reason);
    if (this.slotGen !== gen) {
      this.linkDiag(gen, this.phase, `release=skipped_stale_gen reason=${safeReason}`);
      return Promise.resolve('skipped_stale_gen');
    }
    this.slotGen = null;
    this.linkDiag(gen, this.phase, `release=attempted event=release_attempted reason=${safeReason}`);
    const task = (async (): Promise<BleLinkReleaseResult> => {
      let result: BleLinkReleaseResult = 'executed';
      try {
        await this.transport.disconnect({ generation: gen });
      } catch {
        result = 'error';
      }
      this.linkDiag(gen, this.phase, `release=${result} reason=${safeReason}`);
      return result;
    })();
    this.pendingRelease = task.then(() => undefined, () => undefined);
    return task;
  }

  /** 过期代次（如权限检查期间已 release）返回后补一次定向断开，绝不占槽/不误关新代次。 */
  private releaseStaleSlot(gen: number, reason: string): Promise<void> {
    if (this.slotGen === gen) return this.disconnectSlot(gen, reason).then(() => undefined);
    if (this.slotGen !== null) {
      // 新代次已占槽：旧释放已按代次定向执行过，绝不再发无代次断开误关新链路。
      this.linkDiag(gen, this.phase, `release=skipped_stale_gen reason=${diagnosticToken(reason)}`);
      return Promise.resolve();
    }
    const safeReason = diagnosticToken(reason);
    this.linkDiag(gen, this.phase, `release=attempted event=late_connect_cleanup reason=${safeReason}`);
    const task = (async (): Promise<void> => {
      let result: BleLinkReleaseResult = 'executed';
      try {
        await this.transport.disconnect({ generation: gen });
      } catch {
        result = 'error';
      }
      this.linkDiag(gen, this.phase, `release=${result} reason=${safeReason}`);
    })();
    this.pendingRelease = task.then(() => undefined, () => undefined);
    return task;
  }

  private scheduleRetry(): void {
    if (!this.held) return;
    this.timers.cancelRetry();
    const retryInMs = Math.min(this.baseDelayMs * 2 ** this.attempts, this.maxDelayMs);
    this.attempts += 1;
    this.setState({ kind: 'backoff', mac: this.mac, retryInMs, attempts: this.attempts });
    const gen = this.epoch;
    this.timers.retry(this.mac, retryInMs, () => {
      if (!this.held || gen !== this.epoch || this.connected) return;
      if (this.activeConnect || this.slotGen !== null) return;
      void this.startConnect();
    });
  }

  private emitDiag(line: string): void {
    try { this.onDiagnostic?.(line); } catch { /* 诊断失败不影响链路 */ }
  }

  private linkDiag(gen: number, phase: string, fields: string): void {
    const elapsed = Math.max(0, Date.now() - this.connectionStartedAt);
    this.emitDiag(`link gen=${gen} phase=${phase} t=+${elapsed}ms ${fields}`);
  }

  private setState(next: BleLinkState): void {
    this.state = next;
    this.onStateChange?.(next);
  }
}
