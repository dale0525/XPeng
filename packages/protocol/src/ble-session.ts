import { buildTbox, deriveAuth1Payload } from './ble.ts';
import { concat } from './bytes.ts';
import { createV2AuthCipher, verifyV2AuthReply } from './ble-v2-verify.ts';
import { V2VerifyReplyReceiver } from './ble-v2-reply.ts';
import { createJsTimeoutScheduler, type TimeoutScheduler } from './timers.ts';

export interface BleTransportConnectOptions {
  /** 取消信号：权限检查/建连返回后若已释放，立即中止，不再调用原生建连。 */
  signal?: AbortSignal;
  /** 连接代次：原生/桥接按代次过滤迟到事件与释放，绝不误关新连接。 */
  generation?: number;
}

export interface BleTransportDisconnectOptions {
  /** 只释放该代次持有的原生连接；缺省按旧行为释放当前 MAC 连接。 */
  generation?: number;
}

export interface BleTransport {
  /** Resolves only after CCCD subscription succeeds. */
  connect(mac: string, options?: BleTransportConnectOptions): Promise<void>;
  write(data: Uint8Array): Promise<void>;
  disconnect(options?: BleTransportDisconnectOptions): Promise<void>;
  onData(callback: (data: Uint8Array) => void): () => void;
  onDisconnect(callback: (reason: string) => void): () => void;
}

/** 一次三段握手所需的材料，命令与常驻重鉴权共用。 */
type BleHandshakeOptions = {
  mac: string;
  /** Explicit createAuthKey keyString for the target module; transport/bridge addresses may differ. */
  keyMac: string;
  appN: Uint8Array;
  timeoutMs?: number;
  signal?: AbortSignal;
} & ({
  createAuthCipher(appN: Uint8Array, carN: Uint8Array): Promise<Uint8Array>;
  verifyKey?: never;
  verifyRandom?: never;
} | {
  /** Explicit V2 path: authenticate the vehicle's encrypted rand+1 reply before commands. */
  verifyKey: string;
  /** Independent uint32 challenge; not appN or carN. */
  verifyRandom: number;
  createAuthCipher?: never;
});

export type BleCommandOptions = BleHandshakeOptions & {
  frame: Uint8Array;
  commandCode: number;
  /**
   * Wait for the car's `0x0070` control ACK. Defaults to true.
   *
   * RPA activation (commandCode 0x03) has no 0x0070 reply in a full captured
   * session — the car only answers with 0318/0225 status frames — so that path
   * passes false. Everything else keeps the ACK contract.
   */
  expectCommandAck?: boolean;
};

export interface BleCommandAck { code: number; commandCode: number }

/** 车端明确拒绝鉴权（不是普通断连/超时/超距）。 */
export class BleAuthenticationRejectedError extends Error {
  constructor(message = 'BLE authentication rejected') {
    super(message);
    this.name = 'BleAuthenticationRejectedError';
  }
}

export function isBleAuthenticationRejectedError(error: unknown): error is BleAuthenticationRejectedError {
  return error instanceof BleAuthenticationRejectedError
    || (error instanceof Error && error.name === 'BleAuthenticationRejectedError');
}

export type BleStage = 'connecting' | 'authenticating' | 'authenticated' | 'command' | 'disconnected';

type Waiter = { accept(data: Uint8Array): boolean; resolve(data: Uint8Array): void;
  reject(error: Error): void; cancel: () => void };

/** One connection per operation; no replay of third-handshake material. */
export class BleSession {
  private transport: BleTransport;
  private active = false;
  private waiter?: Waiter;
  private disconnected?: Error;
  private readonly onStage?: (stage: BleStage) => void;
  private readonly timeouts: TimeoutScheduler;
  private readonly onDiagnostic?: (message: string) => void;
  private diagnosticGen = 0;
  private diagnosticStage: BleStage | 'idle' = 'idle';
  /** 本次操作已向车端发出的写帧计数（execute/authenticate 开头清零）。只读暴露给调用方。 */
  private writesSentCount = 0;

  /** 本次/最近一次操作已发出去的写帧数；用于「零写帧才归还材料」的判据。 */
  get writesSent(): number { return this.writesSentCount; }

  constructor(
    transport: BleTransport,
    onStage?: (stage: BleStage) => void,
    timeouts: TimeoutScheduler = createJsTimeoutScheduler(),
    onDiagnostic?: (message: string) => void,
  ) {
    this.transport = transport;
    this.onStage = onStage;
    this.timeouts = timeouts;
    this.onDiagnostic = onDiagnostic;
  }

  /** 链路代次只用于脱敏诊断行（不参与协议判定）；常驻链路每次重连由 BleLink 更新。 */
  setDiagnosticGeneration(gen: number): void {
    this.diagnosticGen = Number.isFinite(gen) ? Math.max(0, Math.trunc(gen)) : 0;
  }

  private emitStage(stage: BleStage): void {
    this.diagnosticStage = stage;
    this.onStage?.(stage);
  }

  /** 帧类型白名单：仅输出已知握手指令/回执类别，未知帧一律 unknown，绝不输出原始字节或明文。 */
  private frameLabel(frame: Uint8Array): string {
    if (frame.length < 2) return 'unknown';
    const kind = ((frame[0] << 8) | frame[1]) >>> 0;
    switch (kind) {
      case 0xef01: return 'auth';
      case 0xed11: return 'command';
      case 0x0281: return 'verify';
      case 0x0800: return 'auth_ack';
      case 0x0070: return 'ack';
      default: return 'unknown';
    }
  }

  private diag(message: string): void {
    try {
      this.onDiagnostic?.(`gen=${this.diagnosticGen} phase=${this.diagnosticStage} ${message}`);
    } catch {
      // 诊断回调异常不得影响协议收发。
    }
  }

  private receive(data: Uint8Array) {
    const label = `frame=${this.frameLabel(data)} len=${data.length}`;
    const pending = this.waiter;
    if (!pending) {
      this.diag(`rx ${label} accepted=false reason=no_waiter`);
      return;
    }
    try {
      if (!pending.accept(data)) {
        this.diag(`rx ${label} accepted=false reason=unexpected_phase`);
        return;
      }
      this.diag(`rx ${label} accepted=true reason=matched`);
      pending.cancel();
      this.waiter = undefined;
      pending.resolve(data);
    } catch (error) {
      this.diag(`rx ${label} accepted=false reason=invalid_frame`);
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private fail(error: Error) {
    const pending = this.waiter;
    if (!pending) return;
    pending.cancel();
    this.waiter = undefined;
    pending.reject(error);
  }

  private async exchange(frame: Uint8Array, accept: (data: Uint8Array) => boolean,
    timeoutMs: number, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    if (this.disconnected) throw this.disconnected;
    const response = new Promise<Uint8Array>((resolve, reject) => {
      this.waiter = { accept, resolve, reject, cancel: () => {} };
    });
    // 超时计时交给注入的调度器：RN 的 setTimeout 在后台/息屏会被暂停，而这里的
    // 握手/回执超时一旦不触发，execute() 的 Promise 就永久挂起、忙锁不释放。
    const pending = this.waiter!;
    pending.cancel = this.timeouts.schedule(timeoutMs, () => {
      // 旧计时器迟到时 waiter 可能已经换人：只让仍属于本条 exchange 的超时生效。
      if (this.waiter !== pending) return;
      this.diag(`timeout phase=${this.diagnosticStage} ms=${timeoutMs}`);
      this.fail(new Error('BLE response timeout'));
    });
    // Install the waiter first: a notification may precede onCharacteristicWrite.
    this.writesSentCount += 1;
    this.diag(`tx frame=${this.frameLabel(frame)} len=${frame.length}`);
    // 统一包成 Promise：预写守卫同步 throw 也必须进入 Promise.all 的拒绝通道，
    // 否则 waiter 会被 finally 的 fail() 单独拒绝而产生 unhandledRejection。
    const sent = Promise.resolve()
      .then(() => this.transport.write(frame))
      .catch((error: Error) => { this.fail(error); throw error; });
    const [, data] = await Promise.all([sent, response]);
    return data;
  }

  private findRecord(data: Uint8Array, first: number, second: number): Uint8Array | undefined {
    for (let i = 0; i + 10 <= data.length; i += 10) {
      if (data[i] === first && data[i + 1] === second) return data.subarray(i, i + 10);
    }
    return undefined;
  }

  async execute(options: BleCommandOptions): Promise<BleCommandAck> {
    if (this.active) throw new Error('BLE operation already running');
    options.signal?.throwIfAborted();
    if (options.appN.length !== 4) throw new Error('BLE app nonce must be four bytes');
    this.writesSentCount = 0;
    // 非法 V2 材料必须在建连前就失败：不要让一次注定失败的握手去动蓝牙。
    this.createAuthCipher(options);
    this.active = true;
    this.disconnected = undefined;
    const offData = this.transport.onData((data) => this.receive(data));
    const offDisconnect = this.transport.onDisconnect((reason) => {
      if (!options.signal?.aborted) this.disconnected = new Error(`BLE disconnected: ${reason}`);
      this.fail(this.disconnected!);
    });
    let connectSettled = false;
    let connectOpened = false;
    let abortClosed = false;
    let abortedDuringConnect = false;
    let abortDisconnect: Promise<void> | undefined;
    const disconnect = () => {
      try {
        return Promise.resolve(this.transport.disconnect());
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const abort = () => {
      const reason = options.signal!.reason;
      this.disconnected = reason instanceof Error ? reason : new Error(String(reason));
      this.fail(this.disconnected);
      if (!connectSettled) abortedDuringConnect = true;
      abortClosed = true;
      // 记录本次取消触发的断开 Promise，供 finally 等待其真正关闭；但绝不把它
      // 复用成迟到建连后的补断：若 connect 仍在途且迟到成功打开槽位，
      // finally 会再发起一次独立的同代次 disconnect。
      abortDisconnect = disconnect();
      void abortDisconnect.catch(() => {});
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    const timeout = options.timeoutMs ?? 5000;
    try {
      this.emitStage('connecting');
      try {
        await this.transport.connect(options.mac, { signal: options.signal });
        connectOpened = true;
      } finally {
        connectSettled = true;
      }
      this.emitStage('authenticating');
      await this.handshake(options, timeout);
      this.emitStage('authenticated');
      let ack: BleCommandAck | undefined;
      this.emitStage('command');
      if (options.expectCommandAck === false) {
        // Fire-and-forget: write the frame and return once the write is acknowledged.
        // No server ACK is waited for — RPA activation has none.
        this.writesSentCount += 1;
        this.diag(`tx frame=${this.frameLabel(options.frame)} len=${options.frame.length}`);
        await Promise.resolve().then(() => this.transport.write(options.frame));
        return { commandCode: options.commandCode, code: 200 };
      }
      await this.exchange(options.frame, (data) => {
        for (let i = 0; i + 10 <= data.length; i += 10) {
          if (data[i] === 0 && data[i + 1] === 0x70) {
            ack = { commandCode: options.commandCode, code: data[i + 6] | (data[i + 7] << 8) };
            return true;
          }
        }
        return false;
      }, timeout, options.signal);
      return ack!;
    } finally {
      this.fail(new Error('BLE operation finished'));
      options.signal?.removeEventListener('abort', abort);
      offData(); offDisconnect();
      try {
        try {
          // 先等待取消触发的 disconnect 真正完成，避免旧槽尚未关闭就放行下一次 connect。
          if (abortDisconnect) await abortDisconnect;
        } finally {
          // 取消发生在 connect 进行中且迟到建连成功时必须再断一次：早退的
          // disconnect 可能早于迟到 open，无法清掉后来才占用的同代次槽位；
          // 其余取消场景早退已闭合或 connect 自己失败，无需重复断开。
          if (!(abortClosed && (!abortedDuringConnect || !connectOpened))) await disconnect();
        }
      } finally {
        this.active = false;
        this.emitStage('disconnected');
      }
    }
  }

  /**
   * 常驻连接的「连上即认证」：握手成功即返回，**不断开**连接。
   *
   * 车端要求连上后立刻开始认证，不发就约 5 秒断开，所以常驻持有必须靠周期重鉴权
   * 维持；一次握手消耗一条一次性材料，调用方负责每条重鉴权重新取材料。
   */
  async authenticate(options: BleHandshakeOptions): Promise<void> {
    if (this.active) throw new Error('BLE operation already running');
    options.signal?.throwIfAborted();
    if (options.appN.length !== 4) throw new Error('BLE app nonce must be four bytes');
    this.writesSentCount = 0;
    // 常驻模式握手不建连（连接已由 BleLink 持有），但仍先校验材料。
    this.createAuthCipher(options);
    this.active = true;
    this.disconnected = undefined;
    const offData = this.transport.onData((data) => this.receive(data));
    const offDisconnect = this.transport.onDisconnect((reason) => {
      if (!options.signal?.aborted) this.disconnected = new Error(`BLE disconnected: ${reason}`);
      this.fail(this.disconnected!);
    });
    const abort = () => {
      const reason = options.signal!.reason;
      this.disconnected = reason instanceof Error ? reason : new Error(String(reason));
      this.fail(this.disconnected);
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    const timeout = options.timeoutMs ?? 5000;
    try {
      this.emitStage('authenticating');
      await this.handshake(options, timeout);
      this.emitStage('authenticated');
    } finally {
      this.fail(new Error('BLE authenticate finished'));
      options.signal?.removeEventListener('abort', abort);
      offData(); offDisconnect();
      this.active = false;
    }
  }

  private createAuthCipher(options: BleHandshakeOptions): {
    createAuthCipher(appN: Uint8Array, carN: Uint8Array): Promise<Uint8Array>;
    v2Cipher?: Uint8Array;
  } {
    const v2Cipher = options.verifyKey !== undefined
      ? createV2AuthCipher(options.verifyKey, options.verifyRandom!) : undefined;
    const createAuthCipher = v2Cipher ? async () => v2Cipher : options.createAuthCipher!;
    return { createAuthCipher, v2Cipher };
  }

  private async handshake(options: BleHandshakeOptions, timeout: number): Promise<void> {
    const { createAuthCipher, v2Cipher } = this.createAuthCipher(options);
    const carN = await this.exchange(concat([0xef, 1, 4], options.appN), (data) => data.length === 4, timeout, options.signal);
    const auth = await this.exchange(concat([0xef, 1, 16],
      deriveAuth1Payload(options.appN, carN, options.keyMac)),
      (data) => this.findRecord(data, 8, 0) !== undefined, timeout, options.signal);
    const authRecord = this.findRecord(auth, 8, 0)!;
    if (authRecord[2] !== 1) {
      throw new BleAuthenticationRejectedError(
        `BLE authentication rejected: ${authRecord[2].toString(16).padStart(2, '0')}`,
      );
    }
    const cipher = await createAuthCipher(options.appN, carN);
    if (cipher.length !== 16) throw new Error('BLE auth cipher must be sixteen bytes');
    const replyReceiver = v2Cipher ? new V2VerifyReplyReceiver() : undefined;
    let verifyRejection: unknown;
    try {
      await this.exchange(buildTbox(0xed, 0x11, 0, concat(cipher, [0xe0])), (data) => {
        if (!replyReceiver) return this.findRecord(data, 2, 0x81) !== undefined;
        // 0x0281 is only status; fragments may arrive with, before, or without it.
        const replyCipher = replyReceiver.accept(data);
        if (!replyCipher) return false;
        try {
          verifyV2AuthReply(options.verifyKey!, options.verifyRandom!, replyCipher);
        } catch (error) {
          verifyRejection = error;
          throw error;
        }
        return true;
      }, timeout, options.signal);
    } catch (error) {
      if (verifyRejection !== undefined && error === verifyRejection) {
        throw new BleAuthenticationRejectedError('BLE authentication rejected: vehicle verification failed');
      }
      throw error;
    }
  }
}
