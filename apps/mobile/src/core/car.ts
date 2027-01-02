/**
 * 车控通道：MQTT 连接、下发指令、收下行回执、读全车状态。
 *
 * 回执判定不靠「publish 成功」，而是等 broker 转发的车辆回执里 `msg_ref`
 * 等于本条的 `msg_id`（见 docs/research/xpeng-app-teardown.md §5.5）。因此每条
 * 指令都要带超时，UI 的「下发中 → 成功/超时」由这里驱动。
 */
import {
  buildCarMessage,
  downlinkTopics,
  isMonaTopic,
  normalizeSubackCodes,
  uplinkTopic,
  type DownlinkMessage,
} from '@xpeng/protocol/src/mqtt';
import { COMMANDS, READ_STATUS, type CommandDef } from '@xpeng/protocol/src/commands';
import type { MqttAccount, VehicleStatus } from '@xpeng/protocol/src/vehicles';
import {
  acceptPushVerdict,
  IPUSH_WINDOW_MS,
  isStatusFrame,
  statusReplySettles,
} from '@xpeng/protocol/src/status-freshness';
import {
  decideNetworkChangeAction,
  NETWORK_SWITCH_DEBOUNCE_MS,
  nextMqttReconnectDelay,
} from '@xpeng/protocol/src/mqtt-reconnect';
import { nativeTimeoutScheduler, onMqttDisconnect, onMqttMessage, onMqttReconnectDue, onNetworkChange, native, xpLog } from './native';
import {
  beginGeneration,
  createVehicleRuntime,
  isStale,
  resetForDisconnect,
  resetForSwitch,
} from '@xpeng/protocol/src/vehicle-runtime';
import { sessionStore } from './session';
import { decideDownlinkVin } from '@xpeng/protocol/src/downlink-filter';
import { assertControlAllowed } from '@xpeng/protocol/src/ai-control-gate';
import type { ControlAuthContext as BaseControlAuthContext } from '@xpeng/protocol/src/ai-contracts';
import type { ScheduleControlAuth } from '@xpeng/protocol/src/schedule-contracts';

/** 云端指令鉴权上下文：兼容既有 human / agent，并透传定时任务 schedule。 */
type ControlAuthContext = BaseControlAuthContext | ScheduleControlAuth;
import {
  downlinkLogLine,
  downlinkReasonText,
  monaDownlinkLogLine,
  mqttLinkLogLine,
  safeKeyNames,
} from '@xpeng/protocol/src/diagnostic-log';
import { diagLog, redactor } from './diag';

const CONNECTION_ID = 'car';

/**
 * 诊断行里的 `serviceType` / `msgType` token：只接受有限数字（或纯数字串），
 * 其余一律 `-`——防止脏字符串把行拼坏或变成原文出口。
 */
function numericToken(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  if (typeof value === 'string' && /^\d{1,12}$/.test(value.trim())) return value.trim();
  return '-';
}

export type LinkState = 'idle' | 'connecting' | 'online' | 'offline';

export interface CommandResult {
  msgId: string;
  ok: boolean;
  /** 车辆回执里的 msg_content；超时则为 undefined。 */
  echo?: any;
  error?: string;
}

type LinkListener = (s: LinkState, reason?: string) => void;

class CarLink {
  private state: LinkState = 'idle';
  private listeners = new Set<LinkListener>();
  /**
   * 等待中的请求。回调返回**是否终结这次等待**：只有终结才删条目。
   *
   * 车端对一次查询会回两段（`msg_ref` 相同）：先是只带 `digital_vehicle` 的确认帧，
   * 无 `instant`；0.17–0.42 s 后才是带 `instant` 的完整快照（实测
   * `work/live/p2-probe.jsonl:1-2`）。若第一段就到点删条目，第二段永远配不上。
   */
  private pending = new Map<string, (r: CommandResult) => boolean>();
  /**
   * 每条在途请求的超时计时取消函数。
   *
   * 超时改由原生 Handler 计时（RN setTimeout 在后台/息屏会暂停，会让按钮永远停在
   * 「下发中」）。计时成功/回执/发布失败后必须取消，否则原生侧会攒下一堆已无用的
   * 计时器，还会在旧 id 上误触发。
   */
  private pendingTimers = new Map<string, () => void>();
  private unsubs: Array<() => void> = [];
  private account: MqttAccount | null = null;
  private statusListeners = new Set<(s: VehicleStatus) => void>();
  /**
   * 「当前这辆车」的全部运行时状态（vin/uid/最后状态/推送去重/延迟/代次）。
   *
   * 集中成一个对象而不是散成字段：切车与断开只需要调一次 `resetForSwitch` /
   * `resetForDisconnect`，漏清某一项的可能性就从「靠人记住」变成「不存在」。
   * 规则与清理结果在 `@xpeng/protocol/src/vehicle-runtime`（纯函数、有单测）。
   */
  private readonly runtime = createVehicleRuntime();
  /** 自动重连到期时刻（ms）；用于防止断线退避把更早的切网重连推迟。 */
  private reconnectDueAt = 0;
  /** 连续断线重连次数（0 起始）；连上或切网时清零。 */
  private reconnectCount = 0;
  /** 系统当前是否有可用默认网络；无网时暂停退避，等 onAvailable 立刻拉起。 */
  private networkAvailable = true;
  /** `connecting` 途中发生了切网/恢复，等本次建连落地后立刻在新网络上补连。 */
  private pendingNetworkReconnect = false;
  /** 原生默认网络变化监听的退订句柄；仅在显式 disconnect 时撤掉。 */
  private netUnsub: (() => void) | null = null;
  constructor() {
    // 原生退避计时器到点 → 触发重连。放构造器（而非 connect 内）注册，保证只注册一次，
    // 不会随每次重连重复叠加。计时全部在原生侧，后台不再依赖会被冻结的 JS 定时器。
    onMqttReconnectDue((e) => {
      if (e.id !== CONNECTION_ID) return;
      this.reconnectDueAt = 0;
      if (!this.runtime.vin || sessionStore.current.kind !== 'active') return;
      if (this.state === 'connecting') return;
      void this.connect(this.runtime.vin, Number(this.runtime.uid));
    });
  }

  get linkState(): LinkState {
    return this.state;
  }

  get status(): VehicleStatus | null {
    return this.runtime.lastStatus;
  }

  /** 当前链路指向的车辆 VIN；空串表示尚未选中/已断开。供下发前切车校验。 */
  get vin(): string {
    return this.runtime.vin;
  }

  /** 最近一次读状态的往返耗时（毫秒）。 */
  get latencyMs(): number | null {
    return this.runtime.rtt;
  }

  /** 最近一次本地采纳车况状态的时间（ms）；未采纳/切车后为 null。 */
  get lastStatusAt(): number | null {
    return typeof this.runtime.lastStatusAt === 'number' ? this.runtime.lastStatusAt : null;
  }

  /** 当前连续断线重连尝试次数（0 起始）；连上或切网时清零。 */
  get reconnectAttempt(): number {
    return this.reconnectCount;
  }

  /** MQTT 凭据到期时间（毫秒时间戳）；未连过则为 null。 */
  get credentialsExpireAt(): number | null {
    return this.account?.expireTime ?? null;
  }

  subscribe(fn: LinkListener): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  subscribeStatus(fn: (s: VehicleStatus) => void): () => void {
    this.statusListeners.add(fn);
    if (this.runtime.lastStatus) fn(this.runtime.lastStatus);
    return () => this.statusListeners.delete(fn);
  }

  private setState(s: LinkState, reason?: string) {
    this.state = s;
    for (const fn of this.listeners) fn(s, reason);
  }

  private clearReconnectTimer() {
    this.reconnectDueAt = 0;
    // 取消原生退避计时器（没有在跑时是空操作）。RN 的 setTimeout 后台被冻结，
    // 见 scheduleReconnect：计时全部放原生 Handler。
    void native.cancelMqttReconnect(CONNECTION_ID).catch(() => {});
  }

  private clearPendingTimer(msgId: string): void {
    const cancel = this.pendingTimers.get(msgId);
    if (!cancel) return;
    this.pendingTimers.delete(msgId);
    cancel();
  }

  private ensureNetworkListener() {
    if (this.netUnsub) return;
    this.netUnsub = onNetworkChange((e) => {
      this.networkAvailable = e.available;
      const decision = decideNetworkChangeAction({
        hasSession: Boolean(this.runtime.vin) && sessionStore.current.kind === 'active',
        state: this.state,
        available: e.available,
        switched: e.switched,
      });
      xpLog(
        'mqtt',
        `network change available=${e.available} switched=${e.switched} state=${this.state} -> ${decision}`,
      );
      if (decision === 'pause') {
        this.clearReconnectTimer();
        return;
      }
      if (decision === 'defer-after-connect') {
        this.pendingNetworkReconnect = true;
        return;
      }
      if (decision === 'reconnect-now') {
        this.reconnectCount = 0;
        this.scheduleReconnect(NETWORK_SWITCH_DEBOUNCE_MS, 'network-change');
      }
    });
  }

  private scheduleReconnect(delayMs: number, trigger: string) {
    if (!this.runtime.vin || sessionStore.current.kind !== 'active') return;
    const dueAt = Date.now() + delayMs;
    // 已有更早的重连在排队（例如切网 500 ms 防抖）时，不要被较长的断线退避往后推。
    if (this.reconnectDueAt !== 0 && this.reconnectDueAt <= dueAt) return;
    this.clearReconnectTimer();
    this.reconnectDueAt = dueAt;
    xpLog('mqtt', `schedule reconnect in ${delayMs}ms (${trigger})`);
    // 计时放原生 Handler：RN 的 setTimeout 在后台被冻结，2026-11-29 实测断线后
    // 10.5 小时零重连（期间 appstate 一次都没回 active）。到点时原生发
    // xpeng-mqtt-reconnect-due 事件，由 constructor 里注册的监听触发 connect。
    void native.scheduleMqttReconnect(CONNECTION_ID, delayMs).catch((e) => {
      xpLog('mqtt', `schedule reconnect failed: ${e instanceof Error ? e.message : String(e)}`, 'w');
    });
  }

  private scheduleBackoffReconnect(trigger: string) {
    if (!this.networkAvailable) {
      xpLog('mqtt', `skip backoff reconnect (${trigger}): network unavailable`);
      return;
    }
    if (!this.runtime.vin || sessionStore.current.kind !== 'active') return;
    const delayMs = nextMqttReconnectDelay(this.reconnectCount);
    this.reconnectCount += 1;
    this.scheduleReconnect(delayMs, `${trigger}#${this.reconnectCount}`);
  }

  private async closeSocket(): Promise<void> {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    await native.mqttDisconnect(CONNECTION_ID).catch(() => {});
  }

  /** 取凭据 → 连 broker → 订阅。凭据每次签发都会作废旧凭据，所以每次连接都重取。 */
  async connect(vin: string, uid: number, opts: { force?: boolean } = {}): Promise<void> {
    if (this.state === 'connecting' && !opts.force) return;
    this.clearReconnectTimer();
    this.pendingNetworkReconnect = false;
    this.runtime.vin = vin;
    this.runtime.uid = String(uid);
    const gen = beginGeneration(this.runtime);
    this.ensureNetworkListener();
    // 续期成功或切网重连时 App 会从 online 态重跑连接：必须先断干净旧 socket 再重取，
    // 否则旧凭据/旧接口的读取循环还会留着。注意这里不清空 vin 与网络监听。
    if (this.state === 'online') {
      xpLog('mqtt', 'reconnect: disconnect previous socket first');
      await this.closeSocket();
      // 关旧 socket 期间可能已经切车（switchVehicle 会自己建新链）：这一次连接属于上一辆车，
      // 继续往下走会把新车的 runtime 覆盖成旧车，并把旧凭据插回新链路。
      if (gen !== this.runtime.generation) return;
    }
    this.setState('connecting');
    // 每次重连都会重新注册两个原生监听；不先撤掉旧的，回前台重连几次后同一条
    // 下行会被处理多遍（状态合并重复、pending 被同一 msg_ref 命中两次）。
    for (const u of this.unsubs) u();
    this.unsubs = [];
    try {
      const account = await sessionStore.call<MqttAccount>(
        '/biz/v5/mqtt/createMqttAccount/app',
        {},
      );
      // 取凭据期间可能已经切车/登出：这一次连接的凭据属于上一辆车，丢掉。
      if (gen !== this.runtime.generation) return;
      this.account = account;
      const [host, portText] = account.serverSsl.split(':');
      const topics: Record<string, string> = {};
      downlinkTopics(this.runtime.uid, account.clientId.split(':').pop() ?? '').forEach((t, i) => {
        topics[String(i)] = t;
      });

      this.unsubs.push(
        onMqttMessage((e) => {
          if (gen !== this.runtime.generation) return;
          if (e.id === CONNECTION_ID) this.handleDownlink(e.topic, e.payload);
        }),
        onMqttDisconnect((e) => {
          if (e.id !== CONNECTION_ID) return;
          // 旧代次的断线通知不能改新车状态：切车时 closeSocket 关掉旧链路同样会回一条
          // disconnect，照单处理会把刚进入 connecting 的新车直接刷成 offline 并排一次无意义的退避。
          if (gen !== this.runtime.generation) return;
          this.setState('offline', e.reason);
          this.failAllPending('连接断开');
          this.scheduleBackoffReconnect('disconnect');
        }),
      );

      // 返回契约恒为 CONNACK 返回码（数字）：旧 JS 的 `rc !== 0` 判据在新原生下照常成立。
      const rc = await native.mqttConnect(
        CONNECTION_ID,
        host,
        Number(portText || 8883),
        `${account.clientId}:2.0:V5.19.0:com.xpengmobile`,
        account.username,
        account.password,
        topics,
      );
      if (gen !== this.runtime.generation) {
        // 握手期间已切车：这次连接的凭据与 socket 都作废，什么也不要写。
        //
        // 注意**不要**在这里调 mqttDisconnect：CONNECTION_ID 是共享的，新连接
        // 可能已经用同一个 id 建好了，这一刀会关掉新连接（原生侧 mqttConnect 自己会
        // `clients.remove(id)?.disconnect()` 清掉旧 client）。
        return;
      }
      if (rc !== 0) {
        // 失败时原生不会订阅（rc!=0 不 subscribe），SUBACK 必然为空；诊断行直接记 sub=none，
        // 不为了取摘要去 await 可选原生方法。
        diagLog(
          mqttLinkLogLine(redactor, {
            rc,
            topics: Object.keys(topics).length,
            topicList: Object.values(topics),
            subCodes: [],
          }),
        );
        xpLog('mqtt', `connect refused rc=${rc}`, 'w');
        this.setState('offline', `broker 拒绝连接（返回码 ${rc}）`);
        this.finishConnectWithRetry('refused');
        return;
      }
      xpLog('mqtt', `connect ok host=${host} topics=${Object.keys(topics).length}`);
      this.reconnectCount = 0;
      // 先上线，再补诊断：SUBACK 取值是可选原生方法，绝不能阻塞连接状态机
      // （旧原生壳没有该方法；新原生异常/挂起时也只是这条诊断缺失，sub=none）。
      this.setState('online');
      void this.logMqttLink(rc, topics, gen);
      if (this.pendingNetworkReconnect) {
        this.pendingNetworkReconnect = false;
        this.scheduleReconnect(NETWORK_SWITCH_DEBOUNCE_MS, 'deferred-network-switch');
        return;
      }
      await this.readStatus().catch(() => {
        // 首次读状态失败不阻断连接；用户可手动刷新
      });
    } catch (e) {
      if (gen !== this.runtime.generation) return;
      this.setState('offline', e instanceof Error ? e.message : String(e));
      this.finishConnectWithRetry('connect-error');
    }
  }

  /**
   * 上线后补记 `mqttlink` 诊断（连接返回码 + 订阅条数 + 通道类别前缀 + SUBACK 摘要）。
   *
   * 必须与 `setState('online')` 解耦：`mqttLastSuback` 是可选原生方法，若它缺失、reject
   * 或挂在原生队列里，`connect()` 也不能因此停在 connecting。取不到就按空表记 `sub=none`。
   */
  private async logMqttLink(
    rc: number,
    topics: Record<string, string>,
    gen: number,
  ): Promise<void> {
    let subCodes: number[] = [];
    try {
      if (typeof native.mqttLastSuback === 'function') {
        subCodes = normalizeSubackCodes(await native.mqttLastSuback(CONNECTION_ID));
      }
    } catch {
      subCodes = [];
    }
    if (gen !== this.runtime.generation) return;
    diagLog(
      mqttLinkLogLine(redactor, {
        rc,
        topics: Object.keys(topics).length,
        topicList: Object.values(topics),
        subCodes,
      }),
    );
  }

  private finishConnectWithRetry(reason: string) {
    if (this.pendingNetworkReconnect) {
      this.pendingNetworkReconnect = false;
      this.reconnectCount = 0;
      this.scheduleReconnect(NETWORK_SWITCH_DEBOUNCE_MS, 'deferred-network-switch');
      return;
    }
    this.scheduleBackoffReconnect(reason);
  }

  async disconnect(): Promise<void> {
    this.clearReconnectTimer();
    this.pendingNetworkReconnect = false;
    this.reconnectCount = 0;
    // 代次递增并清空 vin/uid/状态在同一个纯函数里完成：递增之后，任何在途回调都不再
    // 可能写进已清空的状态。
    resetForDisconnect(this.runtime);
    this.failAllPending('连接已断开');
    this.netUnsub?.();
    this.netUnsub = null;
    await this.closeSocket();
    this.setState('idle');
  }

  /**
   * 切车：把「这辆车」的全部运行时状态清干净，再按新车重建连接。
   *
   * 为什么不能只改 `vin` 就复用旧连接：
   * - **状态会串**：`lastStatus` 是增量合并的，旧车的锁态/电量会留在界面与组件快照里；
   * - **回执会串**：`pending` 里旧车的在途请求会被新车回执命中（同一账号、同一
   *   broker，`msg_ref` 不看 vin），把 A 车的回执当成 B 车的结果；
   * - **过期推送会串**：`seenPushIds`、`ignorePushesUntil`、`statusQueryAt` 都是按车
   *   语义的，不清理会让新车的真实变化被当成「过期推送」丢掉。
   *
   * 顺序：递增代次 → 清运行时 → 请 UI 进入连接中 → 关旧 socket → 连新车。代次在
   * 最前面：代次一变，旧连接任何 await 落地时都会被丢弃。
   */
  async switchVehicle(nextVin: string, uid: number): Promise<void> {
    const target = nextVin.trim();
    if (!target) return;
    // 上一辆车排着的重连不能再落地：它会在新车刚建链时把旧 vin/旧凭据的 connect 插进来
    // （`reconnectDueAt` 不清就是一颗定时炸弹）。计数器一并复位，否则新车接手的是旧车的
    // 退避档位，第一次断线就要等 30 秒。
    this.clearReconnectTimer();
    this.reconnectCount = 0;
    this.pendingNetworkReconnect = false;
    // 一次调用清完全部按车状态并取到新代次（见 vehicle-runtime 的 resetForSwitch）。
    const gen = resetForSwitch(this.runtime, target, String(uid));
    // `pending` 里的等待者必须**结束**而不是丢弃：调用方（车控按钮、组件任务）正
    // await 着它，静默丢弃会让按钮永远停在「下发中」。
    this.failAllPending('已切换车辆');
    // UI 立刻离开「在线」：否则切车后的第一秒仍显示旧车的在线点，且 send 会往旧链路上发。
    this.setState('connecting');
    await this.closeSocket();
    if (isStale(this.runtime, gen)) return;
    xpLog('mqtt', `switch vehicle generation=${gen}`);
    await this.connect(target, uid, { force: true });
  }

  /**
   * 回到前台或急需发云端指令时补状态。
   *
   * 即使已有断线退避与切网监听，回前台仍保留立刻补连与补读状态：
   * 1. 若当前正在长退避（例如 30 s），回前台立刻清退避重连，不必让用户等；
   * 2. 即使连接没断，界面上的车况也可能是进后台前的旧值，补读一次确保界面最新。
   */
  async resume(): Promise<void> {
    if (!this.runtime.vin || sessionStore.current.kind !== 'active') return;
    if (this.state === 'online') {
      await this.readStatus().catch(() => {});
      return;
    }
    if (this.state === 'connecting') return;
    this.clearReconnectTimer();
    this.reconnectCount = 0;
    xpLog('mqtt', `resume, previous=${this.state}`);
    await this.connect(this.runtime.vin, Number(this.runtime.uid));
  }

  /**
   * 下发一条指令并等待回执。默认 20 s 超时（实测车端回执 3–12 s）。
   *
   * `auth` 为控制来源：缺省 `{ origin: 'human' }` 直通，零行为回归；`origin === 'agent'`
   * 时必过 `assertControlAllowed`（敏感动作需一次性凭证，禁止动作硬拒），被拒时以
   * `CommandResult.error` 返回结构化拒绝信息，绝不默发。
   */
  async send(
    def: CommandDef,
    timeoutMs = 20_000,
    auth: ControlAuthContext = { origin: 'human' },
  ): Promise<CommandResult> {
    if (auth.origin !== 'human') {
      try {
        const scheduleAuth = auth.origin === 'schedule' ? auth : null;
        assertControlAllowed(auth, def.id, this.runtime.vin, Date.now(), {
          uid: this.runtime.uid,
          args: def.msgContent,
          ...(scheduleAuth
            ? { epoch: scheduleAuth.epoch, boundPileMac: scheduleAuth.boundPileMac }
            : {}),
        });
      } catch (error) {
        return { msgId: '', ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    if (this.state !== 'online') {
      return { msgId: '', ok: false, error: '连接未就绪' };
    }
    const gen = this.runtime.generation;
    const vin = this.runtime.vin;
    const { payload, msgId } = buildCarMessage(
      this.runtime.uid,
      vin,
      def.serviceType,
      def.msgContent,
    );
    const waiter = new Promise<CommandResult>((resolve) => {
      this.pending.set(msgId, (r) => {
        resolve(gen === this.runtime.generation ? r : { msgId, ok: false, error: '车辆已切换' });
        return true;
      });
      this.pendingTimers.set(msgId, nativeTimeoutScheduler.schedule(timeoutMs, () => {
        if (this.pending.delete(msgId)) {
          this.pendingTimers.delete(msgId);
          resolve({ msgId, ok: false, error: '车辆未回执（超时）' });
        }
      }));
    });
    try {
      await native.mqttPublish(CONNECTION_ID, uplinkTopic(this.runtime.uid), payload);
    } catch (e) {
      this.pending.delete(msgId);
      this.clearPendingTimer(msgId);
      return { msgId, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    return waiter;
  }

  /** 读全车状态（只读通道 service_type:19 / cmd_type:2）。 */
  async readStatus(timeoutMs = 15_000): Promise<VehicleStatus | null> {
    if (this.state !== 'online') return null;
    const gen = this.runtime.generation;
    const { payload, msgId } = buildCarMessage(
      this.runtime.uid,
      this.runtime.vin,
      READ_STATUS.serviceType,
      READ_STATUS.msgContent,
    );
    const t0 = Date.now();
    const got = new Promise<VehicleStatus | null>((resolve) => {
      this.pending.set(msgId, (r) => {
        // 切车后旧请求的回执一律作废：它读的是上一辆车。
        if (gen !== this.runtime.generation) {
          resolve(null);
          return true;
        }
        // 无 `instant` 只是查询被受理的确认帧，不是结果：不终结，继续等第二段。
        // 2026-11-30 实测：若在此判 null 并删条目，随后 0.17–0.42 s 到达的完整快照
        // 就配不上了，续期每 30 s 必失败一次（全天 1117 次）。
        if (!statusReplySettles({ ok: r.ok, echo: r.echo })) return false;
        if (!r.ok || !r.echo) {
          resolve(null);
          return true;
        }
        // st=19 的回执把整包状态直接放在 msg_content 里（顶层就是 msg/code/instant/
        // interval/digital_vehicle），没有额外的 status 子键。
        // 派发由 handleDownlink 统一做，这里只负责结束等待。
        resolve(r.echo as VehicleStatus);
        return true;
      });
      this.pendingTimers.set(msgId, nativeTimeoutScheduler.schedule(timeoutMs, () => {
        if (this.pending.delete(msgId)) {
          this.pendingTimers.delete(msgId);
          // 查询超时是「状态没到」最常见的一种：体检报告要能把它与「帧到了但没 instant」
          // 区分开，所以单独落一条 drop 行（只有耗时，没有报文）。
          diagLog(`statusdrop reason=timeout elapsedMs=${Date.now() - t0}`);
          resolve(null);
        }
      }));
    });
    this.runtime.statusQueryAt = t0;
    try {
      await native.mqttPublish(CONNECTION_ID, uplinkTopic(this.runtime.uid), payload);
    } catch (error) {
      // 发布失败必须立刻删掉等待条目：留着它既不会被回执命中（没发出去），也拿不到超时
      // 回调的删除（timer 仍会跑，但 `pending.delete` 返回 false 时 resolve 永远不会发生），
      // 而 Map 条目会一直留到进程退出。
      this.pending.delete(msgId);
      this.clearPendingTimer(msgId);
      // 发布失败：本次查询根本没发出去，必须清掉 statusQueryAt，否则接下来 6s
      // 的预查在途守卫会误丢所有真实主动推送。
      this.runtime.statusQueryAt = null;
      // 发不出去也是「状态没到」的一种（与超时分开记，避免把网络/连接问题误读成车端不回）。
      diagLog(`statusdrop reason=publish-failed elapsedMs=${Date.now() - t0}`);
      xpLog(
        'mqtt',
        `readStatus publish failed: ${error instanceof Error ? error.message : String(error)}`,
        'w',
      );
      return null;
    }
    const status = await got;
    // 只有真的拿到回执、且这次查询没被切车作废才算往返：否则 null / 超时值会污染延迟显示。
    if (status && gen === this.runtime.generation) this.runtime.rtt = Date.now() - t0;
    return gen === this.runtime.generation ? status : null;
  }

  private handleDownlink(topic: string, payload: string) {
    let msg: DownlinkMessage | null;
    try {
      msg = JSON.parse(payload);
    } catch {
      return;
    }
    // broker 上任何东西都可能进来（例如别处发的 `null`）。非对象报文没有 vin 也没有
    // msg_content，后面每个 `.` 取值都是空指针——先挡掉，别让一条脏报文打断整条链路。
    if (!msg || typeof msg !== 'object') return;

    // MONA（DiDi Davinci）通道只做只读诊断：记一条脱敏结构行后立刻返回，绝不进入
    // Xmart 的 vin 判定 / 新鲜度守卫 / 状态合并 / pending 配对 / 回执逻辑。
    if (isMonaTopic(topic)) {
      diagLog(monaDownlinkLogLine(redactor, { topic, msg }));
      return;
    }

    const content = msg.msg_content as Record<string, any> | undefined;

    // 多车串车的第一道闸门：先看 vin，再决定要不要碰状态。
    //
    // 订阅主题是按**账号**的（`Xmart/Msg/User/<uid>`），账号下两辆车的回执与主动推送
    // 走同一批主题。只按 `msg_ref` 配对、按内容合并，会把另一辆车的增量状态写进当前
    // 车的界面（用户看到 B 车窗户开着，操作的却是 A 车）。这里逐条判定并留痕：
    // 「为什么没更新」必须能在日志里查到，否则只剩猜。
    const vinDecision = decideDownlinkVin(msg?.vin, this.runtime.vin);
    diagLog(
      downlinkLogLine(redactor, {
        topic,
        serviceType: msg?.service_type,
        msgType: msg?.msg_type,
        msgVin: msg?.vin,
        currentVin: this.runtime.vin,
        accepted: vinDecision.accept,
        matchedCurrent: vinDecision.matchedCurrent,
        hasVin: vinDecision.hasVin,
      }),
    );
    if (!vinDecision.accept) {
      // 异车消息：不合并进 lastStatus、不通知 statusListeners、不刷新组件快照。
      return;
    }

    // 车辆会主动推 st=19 状态（命令回执，以及定时推送）。
    // 这些推送的 msg_ref 不一定等于我们发出的 msg_id，但内容正是界面要的数据，
    // 所以先无条件采纳，再去配对等待中的请求。
    //
    // 注意是**增量**推送：只带变化的那几个子域（例如开遮阳帘只回 window），
    // 必须合并进上一份状态，直接替换会把 solarRoof / trunkPower / chargeStatistics
    // 这些没推的域清空（实测：点一次遮阳帘，太阳能天窗与电动尾门全变成「—」）。
    const resolve = this.pending.get(msg.msg_ref);

    // 源头层（方案 1a）：主动 st=19 查询在途时，车端会先推一条「查询前旧快照」（常见
    // lock=1 / driver_seat=1），再回本次查询的完整回执。非回执推送在回执到达前一律
    // 判为旧快照、不采纳/不派发，避免污染实时车锁/座椅状态。回执本身 isReply，照采纳；
    // 用 statusQueryAt 判定在途，并以 IPUSH_WINDOW_MS 兜底（即使回执不来，6s 后自动恢复）。
    const statusQueryInFlight =
      resolve === undefined
      && this.runtime.statusQueryAt !== null
      && Date.now() - this.runtime.statusQueryAt <= IPUSH_WINDOW_MS;

    // 过期推送：一次 st=19 查询会让车端先推一条查询前的增量快照，再回本次查询的
    // 完整回执。回执让界面变新，那条迟到的快照随后又把它盖回旧值——实测表现为
    // 「结束充电后先显示未充电，约 1 秒后又变回充电中」。下行报文没有时间戳，
    // 无法比较新旧，只能在回执到达后的短窗口里忽略非回执推送。
    const verdict = acceptPushVerdict({
      isReply: resolve !== undefined,
      msgId: msg.msg_id,
      now: Date.now(),
      ignoreUntil: this.runtime.ignorePushesUntil,
      seen: this.runtime.seenPushIds,
      statusQueryInFlight,
    });
    const accepted = verdict.accepted;

    if (content?.instant && accepted) {
      // 首读状态经常是「推送先到、回执后到」，此时配对不到 msg_id，量不到往返。
      // 用发出查询的时刻兜底，保证设置页的延迟不是恒为「—」。
      if (this.runtime.statusQueryAt !== null) {
        this.runtime.rtt = Date.now() - this.runtime.statusQueryAt;
        this.runtime.statusQueryAt = null;
      }
      const status = mergeStatus(this.runtime.lastStatus, content as VehicleStatus);
      this.runtime.lastStatus = status;
      this.runtime.lastStatusAt = Date.now();
      // 状态链路事实：到过几帧（体检报告的 frames/at 来自这条 statusadopt 诊断行）。
      this.runtime.statusFrames += 1;
      diagLog(`statusadopt frames=${this.runtime.statusFrames}`);
      for (const fn of this.statusListeners) fn(status);
    } else if (isStatusFrame({ serviceType: msg.service_type, content })) {
      // 只有状态帧才允许记 statusdrop：「状态为什么没到」拆成两类原因——推送被新鲜度
      // 守卫丢弃（in-flight / ignore-window / replay），或帧本身没带 instant（no-instant，
      // 车端只回了受理确认帧）。只记键名与类型码，不记任何取值。
      const reason = accepted ? 'no-instant' : (verdict.reason ?? 'dropped');
      diagLog(
        `statusdrop reason=${reason}` +
          ` serviceType=${numericToken(msg.service_type)}` +
          ` msgType=${numericToken(msg.msg_type)}` +
          ` keys=${safeKeyNames(content)}`,
      );
    } else {
      // 非状态下行（st=12 等车控回执 / 其它推送）：不含 instant 是正常的，**不得**算成
      // 状态帧被丢弃，也不改报告的 lastdrop；只留一条独立 token 供排查下行是否到达。
      diagLog(
        `statusother serviceType=${numericToken(msg.service_type)}` +
          ` msgType=${numericToken(msg.msg_type)}` +
          ` keys=${safeKeyNames(content)}`,
      );
    }

    if (!resolve) return;
    const code = content?.code;
    // 本次查询的回执是权威快照：开一个短窗口挡掉紧跟着到达的过期推送。
    // 实测迟到的旧快照在回执后 3.19 s 到达，窗口取 6 s 留余量：这期间不采纳非回执推送，
    // 界面停在刚查到的权威值上。真正的变化车端会在 6 s 后再推，不会丢。
    if (content?.instant) this.runtime.ignorePushesUntil = Date.now() + IPUSH_WINDOW_MS;
    // 失败回执的原因（`msg`/`desc`/`error_message`）必须带到上层：车端把「为什么被拒」
    // 只写在这几个字段里，丢掉它等于用户与日志都只剩一个数字码。整包 `echo` 仍原样带出，
    // 字段一个不丢。原因先脱敏再截到 40 字，不进原始报文/token/VIN。
    const reason =
      code !== 200 && code !== undefined ? downlinkReasonText(redactor, content) : undefined;
    // 由回调决定是否终结：st=19 的确认帧（无 instant）不终结，等同一 msg_ref 的完整快照。
    const done = resolve({
      msgId: msg.msg_ref,
      ok: code === 200 || code === undefined,
      echo: content,
      // 无原因时文案与改动前逐字一致（`车辆返回 <code>`），有原因才追加 `：<msg>`。
      error:
        code !== 200 && code !== undefined
          ? `车辆返回 ${code}${reason ? `：${reason}` : ''}`
          : undefined,
    });
    if (done) {
      this.pending.delete(msg.msg_ref);
      this.clearPendingTimer(msg.msg_ref);
    }
  }

  private failAllPending(reason: string) {
    for (const [msgId, resolve] of Array.from(this.pending.entries())) {
      this.clearPendingTimer(msgId);
      resolve({ msgId: '', ok: false, error: reason });
    }
    this.pending.clear();
  }
}

/**
 * 把一次下行里的状态合并进已有状态。
 *
 * `instant` 下 14 个子域，推送只带变化的那些；`interval` 同理。只做两层合并：
 * 顶层子域整体替换、其内部对象按键覆盖。再深没有必要——推送的子域本身就是完整的。
 */
function mergeStatus(prev: VehicleStatus | null, next: VehicleStatus): VehicleStatus {
  if (!prev) return next;
  const merged = { ...prev, ...next } as Record<string, any>;
  for (const key of ['instant', 'interval', 'digital_vehicle']) {
    const a = (prev as Record<string, any>)[key];
    const b = (next as Record<string, any>)[key];
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      merged[key] = { ...a, ...b };
    }
  }
  return merged as VehicleStatus;
}

export const carLink = new CarLink();

export { COMMANDS };
