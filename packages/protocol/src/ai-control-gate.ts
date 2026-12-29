/**
 * 双物理出口安全闸（Issue #35）。
 *
 * 目标：封死 4 条云端路径与 4 条 BLE 写帧路径，任何 AI（`origin === 'agent'`）
 * 发起的动作都必须经过本闸；人类（`origin === 'human'`，缺省）一律直通，零行为回归。
 *
 * 设计要点：
 * - 风险分级表是唯一真源：`classifyCommandRisk`，未知命令 fail-closed 判 `forbidden`；
 * - 敏感动作走一次性确认凭证：60s TTL、强绑定 `uid + vin + commandId + canonicalArgsHash`、
 *   严格单次消费（防重放）；`forbidden` 即便持票也一律硬拒；
 * - BLE 全部写帧收敛到 `authorizedBleWrite`：`human` 直通；`agent` 对 summon / pile /
 *   三代高危渠道硬拒，v2 渠道需一次性 `writeNonce`。
 *
 * 纯 TS、零 IO、可注入 `now`（便于无 sleep 的确定性单测）。
 */
import type {
  ActionRiskLevel,
  AgentControlAuth,
  AiErrorCode,
  ConfirmationTicket,
  ControlAuthContext,
  ControlOrigin,
} from './ai-contracts.ts';

/** 一次性确认凭证有效期：60 秒。 */
export const CONFIRMATION_TICKET_TTL_MS = 60_000;

/** BLE 写帧一次性允许标记有效期：5 秒（短期，就近消费）。 */
export const BLE_WRITE_NONCE_TTL_MS = 5_000;

/** 只读命令（状态查询与能力列表）：AI 可直执。 */
export const READONLY_COMMAND_IDS: readonly string[] = [
  'status.read',
  'status.query',
  'read.status',
  'capabilities.list',
  'vehicle.capabilities',
  'vehicle.snapshot',
];

/** 低风险命令：AI 可直执（无需确认卡）。 */
export const LOW_RISK_COMMAND_IDS: readonly string[] = [
  'door.lock',
  'window.up',
  'shade.open',
  'shade.close',
  'hvac.on',
  'hvac.off',
  'hvac.temp',
  'hvac.quickCool',
  'hvac.quickWarm',
  'hvac.highTemp',
  'hvac.defrostFront.on',
  'hvac.defrostFront.off',
  'hvac.defrostRear.on',
  'hvac.defrostRear.off',
  'mirror.heatOn',
  'mirror.heatOff',
  'steering.heatOn',
  'steering.heatOff',
  'light.flash',
  'sentinel.on',
  'sentinel.off',
];

/** 低风险命令前缀（座椅加热/通风等按座区动态生成的 id）。 */
const LOW_RISK_PREFIXES: readonly string[] = ['seat.'];

/** 敏感命令：AI 强制 60s 一次性确认卡。 */
export const SENSITIVE_COMMAND_IDS: readonly string[] = [
  'door.unlock',
  'trunk.open',
  'trunk.close',
  'window.down',
  'light.horn',
  'temp.park',
  'remote.start',
];

/** 敏感命令前缀：`remoteView.*`（远程查看/拉流/切视角）。 */
const SENSITIVE_PREFIXES: readonly string[] = ['remoteView.'];

/** 禁止命令前缀：直线召唤 / 充电桩 / 三代蓝牙高危动作 —— 永不注册且物理出口硬拒。 */
const FORBIDDEN_PREFIXES: readonly string[] = ['summon.', 'pile.', 'bleV3.', 'ble-v3.', 'ble.v3.', 'v3.'];

/** 结构化拒绝错误：携带稳定 `code`，供界面/日志分流。 */
export class ControlGateError extends Error {
  readonly code: AiErrorCode;

  constructor(code: AiErrorCode, message: string) {
    super(message);
    this.name = 'ControlGateError';
    this.code = code;
  }
}

/** 动作风险分级：显式白名单 + 前缀族；任何未知命令 fail-closed 归入 `forbidden`。 */
export function classifyCommandRisk(commandId: string): ActionRiskLevel {
  const id = typeof commandId === 'string' ? commandId.trim() : '';
  if (!id) return 'forbidden';
  if (READONLY_COMMAND_IDS.includes(id)) return 'readonly';
  if (LOW_RISK_COMMAND_IDS.includes(id)) return 'low';
  if (LOW_RISK_PREFIXES.some((prefix) => id.startsWith(prefix))) return 'low';
  if (SENSITIVE_COMMAND_IDS.includes(id)) return 'sensitive';
  if (SENSITIVE_PREFIXES.some((prefix) => id.startsWith(prefix))) return 'sensitive';
  if (FORBIDDEN_PREFIXES.some((prefix) => id.startsWith(prefix))) return 'forbidden';
  // fail-closed：未知命令按更高风险拦截。
  return 'forbidden';
}

/** 稳定 32 位 FNV-1a（不引第三方依赖）。 */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 递归归一化参数：对象键排序、数值有限化、undefined → null，保证键序无关。 */
function normalizeArgs(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value as number) ? value : null;
  if (type === 'string' || type === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => normalizeArgs(item));
  if (type === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) out[key] = normalizeArgs(source[key]);
    return out;
  }
  return String(value);
}

/** 规范化参数的稳定字符串（键序无关；`undefined`/`NaN` 归一为 null）。 */
export function canonicalizeArgs(args: Record<string, unknown> | null | undefined): string {
  return JSON.stringify(normalizeArgs(args ?? {}));
}

/** 规范化参数的短哈希：两轮 FNV 拼接成 16 位 hex，用于凭证强绑定。 */
export function canonicalArgsHash(args: Record<string, unknown> | null | undefined): string {
  const canonical = canonicalizeArgs(args);
  const a = fnv1a(`a\u0000${canonical}`);
  const b = fnv1a(`b\u0000${canonical}`);
  return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`;
}

interface ActiveTicket extends ConfirmationTicket {
  consumed: boolean;
}

const activeTickets = new Map<string, ActiveTicket>();
const activeNonces = new Map<string, { expiresAt: number }>();
let ticketSeq = 0;
let nonceSeq = 0;

/** 清空所有凭证/标记（仅测试用，避免用例间状态串扰）。 */
export function resetControlGate(): void {
  activeTickets.clear();
  activeNonces.clear();
  for (const state of activeGrantStates) state.active = false;
  activeGrantStates.clear();
  ticketSeq = 0;
  nonceSeq = 0;
}

export interface IssueConfirmationTicketInput {
  uid: string | number;
  vin: string;
  commandId: string;
  args?: Record<string, unknown>;
  now?: number;
  /** 可选上限：派生票不得晚于父确认记录的可信过期时刻。 */
  expiresAtCap?: number;
}

/**
 * 签发一张一次性确认凭证（60s TTL，强绑定 uid + vin + commandId + canonicalArgsHash）。
 * 仅供「界面弹出确认卡」时由引擎调用；消费发生在 `assertControlAllowed`。
 */
export function issueConfirmationTicket(input: IssueConfirmationTicketInput): ConfirmationTicket {
  const now = input.now ?? Date.now();
  const uid = String(input.uid);
  const vin = String(input.vin);
  const commandId = String(input.commandId);
  const argsHash = canonicalArgsHash(input.args ?? {});
  ticketSeq += 1;
  const ticketId = `tk_${fnv1a(`${uid}|${vin}|${commandId}|${argsHash}|${now}|${ticketSeq}`).toString(16).padStart(8, '0')}${ticketSeq.toString(16)}`;
  const expiresAt =
    typeof input.expiresAtCap === 'number' && Number.isFinite(input.expiresAtCap)
      ? Math.min(now + CONFIRMATION_TICKET_TTL_MS, input.expiresAtCap)
      : now + CONFIRMATION_TICKET_TTL_MS;
  const ticket: ConfirmationTicket = {
    ticketId,
    uid,
    vin,
    commandId,
    argsHash,
    issuedAt: now,
    expiresAt,
  };
  activeTickets.set(ticketId, { ...ticket, consumed: false });
  return ticket;
}

/**
 * 校验一次控制是否被允许：人类直通；AI 敏感动作须持有效且匹配的一次性凭证。
 *
 * @param auth      控制来源上下文；`undefined`/`human` 直通。
 * @param commandId 稳定命令 id（风险分级与凭证绑定的键）。
 * @param vin       目标车 VIN（凭证强绑定）。
 * @param now       当前时刻（ms，可注入以便确定性测试）。
 * @param context   额外上下文（uid 与原始参数，用于凭证绑定校验）。
 * @throws ControlGateError `forbidden` / `confirmation_required` / `confirmation_expired`。
 */
export function assertControlAllowed(
  auth: ControlAuthContext | null | undefined,
  commandId: string,
  vin: string | null | undefined,
  now: number = Date.now(),
  context: { uid?: string | number; args?: Record<string, unknown> } = {},
): void {
  const origin: ControlOrigin = auth?.origin ?? 'human';
  if (origin === 'human') return;

  const risk = classifyCommandRisk(commandId);
  if (risk === 'forbidden') {
    throw new ControlGateError('forbidden', `禁止动作：${commandId}（AI 永不执行）`);
  }
  if (risk === 'readonly' || risk === 'low') return;

  const agentAuth = auth as AgentControlAuth;
  if (agentAuth.uid != null && context.uid != null && String(agentAuth.uid) !== String(context.uid)) {
    throw new ControlGateError('confirmation_required', `发起者 UID 与目标账号不匹配：${commandId}`);
  }
  if (agentAuth.vin != null && vin != null && String(agentAuth.vin) !== String(vin)) {
    throw new ControlGateError('confirmation_required', `发起者 VIN 与目标车辆不匹配：${commandId}`);
  }

  const ticket = agentAuth.ticket ?? null;
  if (!ticket) {
    throw new ControlGateError('confirmation_required', `敏感动作需要一次性确认：${commandId}`);
  }
  if (ticket.commandId !== commandId) {
    throw new ControlGateError('confirmation_required', '确认凭证与动作不匹配');
  }
  if (context.uid != null && String(ticket.uid) !== String(context.uid)) {
    throw new ControlGateError('confirmation_required', '确认凭证与账号不匹配');
  }
  if (vin != null && ticket.vin !== String(vin)) {
    throw new ControlGateError('confirmation_required', '确认凭证与车辆不匹配');
  }
  const expectedHash = canonicalArgsHash(context.args ?? {});
  if (ticket.argsHash !== expectedHash) {
    throw new ControlGateError('confirmation_required', '确认凭证与参数不匹配');
  }

  const record = activeTickets.get(ticket.ticketId);
  if (
    !record ||
    record.consumed ||
    record.uid !== ticket.uid ||
    record.vin !== ticket.vin ||
    record.commandId !== ticket.commandId ||
    record.argsHash !== ticket.argsHash
  ) {
    throw new ControlGateError('confirmation_required', '确认凭证不存在或已被使用');
  }
  if (now >= record.expiresAt) {
    throw new ControlGateError('confirmation_expired', '确认凭证已过期（超过 60 秒）');
  }
  // 严格单次消费即销毁。
  record.consumed = true;
  activeTickets.delete(ticket.ticketId);
}

/**
 * 消费校验的一次性授权并返回协议表内**可信记录**的 `expiresAt`。
 *
 * 与 `assertControlAllowed` 的校验/消费语义完全一致，但额外返回记录过期时刻；
 * 调用方必须使用该值（而不是票面上的 `ticket.expiresAt`）作为派生票的硬上限。
 */
export function consumeControlAuth(
  auth: ControlAuthContext | null | undefined,
  commandId: string,
  vin: string | null | undefined,
  now: number = Date.now(),
  context: { uid?: string | number; args?: Record<string, unknown> } = {},
): { expiresAt: number } {
  const origin: ControlOrigin = auth?.origin ?? 'human';
  if (origin === 'human') return { expiresAt: now + CONFIRMATION_TICKET_TTL_MS };

  const risk = classifyCommandRisk(commandId);
  if (risk === 'forbidden') {
    throw new ControlGateError('forbidden', `禁止动作：${commandId}（AI 永不执行）`);
  }
  if (risk === 'readonly' || risk === 'low') {
    return { expiresAt: now + CONFIRMATION_TICKET_TTL_MS };
  }

  const agentAuth = auth as AgentControlAuth;
  if (agentAuth.uid != null && context.uid != null && String(agentAuth.uid) !== String(context.uid)) {
    throw new ControlGateError('confirmation_required', `发起者 UID 与目标账号不匹配：${commandId}`);
  }
  if (agentAuth.vin != null && vin != null && String(agentAuth.vin) !== String(vin)) {
    throw new ControlGateError('confirmation_required', `发起者 VIN 与目标车辆不匹配：${commandId}`);
  }
  const ticket = agentAuth.ticket ?? null;
  if (!ticket) {
    throw new ControlGateError('confirmation_required', `敏感动作需要一次性确认：${commandId}`);
  }
  if (ticket.commandId !== commandId) {
    throw new ControlGateError('confirmation_required', '确认凭证与动作不匹配');
  }
  if (context.uid != null && String(ticket.uid) !== String(context.uid)) {
    throw new ControlGateError('confirmation_required', '确认凭证与账号不匹配');
  }
  if (vin != null && ticket.vin !== String(vin)) {
    throw new ControlGateError('confirmation_required', '确认凭证与车辆不匹配');
  }
  const expectedHash = canonicalArgsHash(context.args ?? {});
  if (ticket.argsHash !== expectedHash) {
    throw new ControlGateError('confirmation_required', '确认凭证与参数不匹配');
  }
  const record = activeTickets.get(ticket.ticketId);
  if (
    !record ||
    record.consumed ||
    record.uid !== ticket.uid ||
    record.vin !== ticket.vin ||
    record.commandId !== ticket.commandId ||
    record.argsHash !== ticket.argsHash
  ) {
    throw new ControlGateError('confirmation_required', '确认凭证不存在或已被使用');
  }
  if (now >= record.expiresAt) {
    throw new ControlGateError('confirmation_expired', '确认凭证已过期（超过 60 秒）');
  }
  record.consumed = true;
  activeTickets.delete(ticket.ticketId);
  return { expiresAt: record.expiresAt };
}

/**
 * 撤销一张尚未消费的确认票（幂等）。派生票在进入物理通道前失败时用于零残留清理；
 * 已消费/不存在的票调用本函数同样安全返回 false。
 */
export function revokeConfirmationTicket(ticketId: string): boolean {
  if (!ticketId) return false;
  return activeTickets.delete(ticketId);
}

/** 向后兼容别名：与 `consumeControlAuth` 完全等价。 */
export const consumeConfirmationTicket = consumeControlAuth;

/** 签发一个短期 BLE 写帧一次性允许标记。 */
export function issueBleWriteNonce(now: number = Date.now()): string {
  nonceSeq += 1;
  const nonce = `bn_${nonceSeq.toString(36)}_${fnv1a(`${now}|${nonceSeq}`).toString(16).padStart(8, '0')}`;
  activeNonces.set(nonce, { expiresAt: now + BLE_WRITE_NONCE_TTL_MS });
  return nonce;
}

/** 消费 BLE 写帧允许标记（单次有效；过期/不存在/重复消费均抛错）。 */
export function consumeBleWriteNonce(nonce: string, now: number = Date.now()): void {
  const record = activeNonces.get(nonce);
  if (!record) {
    throw new ControlGateError('confirmation_required', 'BLE 写帧允许标记不存在或已被使用');
  }
  activeNonces.delete(nonce);
  if (now >= record.expiresAt) {
    throw new ControlGateError('confirmation_expired', 'BLE 写帧允许标记已过期');
  }
}

/** BLE 写帧物理渠道。 */
export type BleWriteChannel = 'ble-v2' | 'summon' | 'pile' | 'ble-v3';

/** BLE 写帧请求。 */
export interface BleWriteRequest {
  channel: BleWriteChannel;
  auth?: ControlAuthContext | null;
  /** v2 通道的动作 id（提供时会再走一次 `assertControlAllowed`，敏感动作需凭证）。 */
  commandId?: string;
  vin?: string | null;
  args?: Record<string, unknown>;
  /** 预置的一次性允许标记（仅供离线测试/上层透传；未提供时由本函数新签发）。 */
  writeNonce?: string | null;
  now?: number;
}

/**
 * BLE 写帧的统一安全出口（协议层）。
 *
 * - `human`（缺省）：`write(null)`，零行为回归；
 * - `agent`：summon / pile / 三代高危渠道一律硬拒；v2 渠道先 `assertControlAllowed`
 *   （若给了 commandId），再**签发并消费**一个短期一次性允许标记 `allowance`，交给
 *   `write(allowance)` 回调（通常用于调用原生 `writeWithOrigin(..., 'agent', allowance)`）。
 *
 * 复用给定 `writeNonce`（`auth.writeNonce` 或 `request.writeNonce`）时，会经
 * `consumeBleWriteNonce` 单次消费校验：重复/过期直接抛错（防重放）。
 */
export async function authorizedBleWrite<T>(
  request: BleWriteRequest,
  write: (allowance: string | null) => Promise<T>,
): Promise<T> {
  const auth = request.auth ?? undefined;
  const origin: ControlOrigin = auth?.origin ?? 'human';
  if (origin === 'human') return write(null);

  if (request.channel === 'summon' || request.channel === 'pile' || request.channel === 'ble-v3') {
    throw new ControlGateError('forbidden', `AI 不可通过 ${request.channel} 渠道写帧`);
  }

  const agentAuth = auth as AgentControlAuth;
  const now = request.now ?? Date.now();
  if (request.commandId) {
    assertControlAllowed(agentAuth, request.commandId, request.vin ?? null, now, {
      uid: agentAuth.uid,
      args: request.args,
    });
  }
  const provided = agentAuth.writeNonce ?? request.writeNonce ?? null;
  let allowance: string;
  if (provided) {
    // 复用既有标记：单次消费校验（重复/过期即抛错）。
    consumeBleWriteNonce(provided, now);
    allowance = provided;
  } else {
    // 新签发并在 TS 侧即刻标记已用（单次），原生侧再有独立去重作纵深防御。
    allowance = issueBleWriteNonce(now);
    consumeBleWriteNonce(allowance, now);
  }
  return write(allowance);
}

/** 原生 BLE 桥的最小写帧形状（`writeWithOrigin` 可选，兼容无该方法的旧 mock/测试桥）。 */
export interface BleWriteBridge {
  write(mac: string, hex: string): Promise<void>;
  writeWithOrigin?(mac: string, hex: string, origin: string, allowance: string | null): Promise<void>;
}

/** 单个适配器（ble / summon / pile / v3）调用原生桥的完整请求。 */
export interface PerformBleWriteRequest {
  channel: BleWriteChannel;
  bridge: BleWriteBridge;
  mac: string;
  hex: string;
  auth?: ControlAuthContext | null;
  commandId?: string;
  vin?: string | null;
  args?: Record<string, unknown>;
  writeNonce?: string | null;
  now?: number;
}

/**
 * **四个 BLE 适配器统一调用的原生桥出口**（`ble.ts` / `summon.ts` / `pile.ts` /
 * `ble-v3-transport.ts` 均委派到这里，确保来源契约一致）：
 *
 * - `human`（缺省）：调既有 `bridge.write(mac, hex)`，不依赖 `writeWithOrigin`（零行为回归）；
 * - `agent`：经 `authorizedBleWrite` 校验/取一次性允许标记后调 `bridge.writeWithOrigin(mac, hex, 'agent', allowance)`；
 * - `agent` 遇 summon/pile/三代渠道：闸门抛错，**零原生桥调用**。
 */
export async function performBleWrite(request: PerformBleWriteRequest): Promise<void> {
  const { bridge, mac, hex } = request;
  const auth = request.auth ?? undefined;
  const origin: ControlOrigin = auth?.origin ?? 'human';
  if (origin === 'human') {
    await bridge.write(mac, hex);
    return;
  }
  await authorizedBleWrite(
    {
      channel: request.channel,
      auth,
      commandId: request.commandId,
      vin: request.vin,
      args: request.args,
      writeNonce: request.writeNonce,
      now: request.now,
    },
    async (allowance) => {
      if (!bridge.writeWithOrigin) {
        throw new ControlGateError('blocked', '原生 BLE 桥缺少 writeWithOrigin，拒绝 agent 写帧');
      }
      await bridge.writeWithOrigin(mac, hex, 'agent', allowance);
    },
  );
}

/**
 * BLE 操作授权生命周期上限（ms）。一次命令确认只覆盖「一次操作」，过期即失效，
 * 防止确认卡被无限期复用。帧级原生标记仍各自短期（`BLE_WRITE_NONCE_TTL_MS`）。
 */
export const BLE_OPERATION_TTL_MS = 30_000;

/** 开始一次 BLE 操作所需的上下文。 */
export interface BeginBleOperationRequest {
  channel: BleWriteChannel;
  auth?: ControlAuthContext | null;
  /** 稳定命令 id（agent 必填；human 忽略）。风险分级与凭证绑定的键。 */
  commandId?: string;
  vin?: string | null;
  args?: Record<string, unknown>;
  now?: number;
  /** 该操作允许的最大写帧数；`0`/缺省 = 不限（仅受 TTL 约束）。 */
  maxFrames?: number;
  /** grant 生命周期；缺省 `BLE_OPERATION_TTL_MS`。 */
  ttlMs?: number;
}

interface BleGrantState {
  active: boolean;
  frames: number;
  expiresAt: number;
  /** 0 = 不限。 */
  maxFrames: number;
}

const activeGrantStates = new Set<BleGrantState>();

/**
 * 操作级 BLE 授权句柄。
 *
 * - `human`（缺省）：无状态直通句柄（`isAgent === false`），所有帧由既有 `write` 直写；
 * - `agent`：句柄在**操作启动前**已过 `assertControlAllowed`（`forbidden` 硬拒、敏感动作
 *   一次性凭证在启动时即消费、强绑定 uid+vin+commandId+canonicalArgsHash）；生命周期受
 *   TTL 与可选帧预算约束。每帧经 [`nextFrameAllowance`] 领取一个新的、绑定本句柄的
 *   一次性原生标记；`finish()` / `revoke()` / 过期 / 超预算后，任何后续帧一律硬拒。
 */
export interface BleOperationGrant {
  readonly origin: ControlOrigin;
  readonly channel: BleWriteChannel;
  readonly isAgent: boolean;
  /** 领取下一帧的一次性原生标记；human 返回 `null`。失效/超预算抛错。 */
  nextFrameAllowance(now?: number): string | null;
  /** 正常结束：此后帧级授权立即失效。 */
  finish(): void;
  /** 取消/异常：立即失效（与 `finish` 等效，语义更明确）。 */
  revoke(): void;
  /** 当前是否仍有效（未结束、未过期）。 */
  isActive(now?: number): boolean;
}

/**
 * 开启一次 BLE 操作，返回操作级授权句柄。
 *
 * 语义（对齐 Issue #35 命令级验收）：
 * - `human`（缺省）：直通无开销，返回无状态句柄；
 * - `agent` + 非 `ble-v2` 渠道（summon / pile / ble-v3）：**操作启动前**即抛 `forbidden`，
 *   适配器据此在激活/写帧之前零原生调用地拒绝；
 * - `agent` + `ble-v2`：`assertControlAllowed` 在启动前一次性核验（敏感动作消费凭证）；
 *   通过后签发绑定 TTL/帧预算的 `grant`，一次确认覆盖本次操作的全部帧。
 */
export function beginBleOperation(request: BeginBleOperationRequest): BleOperationGrant {
  const auth = request.auth ?? undefined;
  const origin: ControlOrigin = auth?.origin ?? 'human';
  const channel = request.channel;

  if (origin === 'human') {
    return {
      origin,
      channel,
      isAgent: false,
      nextFrameAllowance: () => null,
      finish: () => {},
      revoke: () => {},
      isActive: () => true,
    };
  }

  if (channel !== 'ble-v2') {
    throw new ControlGateError('forbidden', `AI 不可通过 ${channel} 渠道发起操作`);
  }

  const agentAuth = auth as AgentControlAuth;
  const now = request.now ?? Date.now();
  // 启动前一次性核验：forbidden 硬拒、敏感动作消费凭证、强绑定校验（含 canonicalArgsHash）。
  assertControlAllowed(agentAuth, request.commandId ?? '', request.vin ?? null, now, {
    uid: agentAuth.uid,
    args: request.args,
  });

  const state: BleGrantState = {
    active: true,
    frames: 0,
    expiresAt: now + (request.ttlMs ?? BLE_OPERATION_TTL_MS),
    maxFrames: request.maxFrames && request.maxFrames > 0 ? request.maxFrames : 0,
  };
  activeGrantStates.add(state);

  return {
    origin,
    channel,
    isAgent: true,
    nextFrameAllowance(at?: number): string | null {
      const time = at ?? Date.now();
      if (!state.active) throw new ControlGateError('cancelled', 'BLE 操作授权已结束或撤销');
      if (time >= state.expiresAt) {
        state.active = false;
        throw new ControlGateError('confirmation_expired', 'BLE 操作授权已过期');
      }
      if (state.maxFrames > 0 && state.frames >= state.maxFrames) {
        state.active = false;
        throw new ControlGateError('blocked', 'BLE 操作超出授权帧预算');
      }
      state.frames += 1;
      const allowance = issueBleWriteNonce(time);
      // 本端即刻单次消费，原生侧再有独立去重作纵深防御。
      consumeBleWriteNonce(allowance, time);
      return allowance;
    },
    finish(): void {
      state.active = false;
      activeGrantStates.delete(state);
    },
    revoke(): void {
      state.active = false;
      activeGrantStates.delete(state);
    },
    isActive(at?: number): boolean {
      return state.active && (at ?? Date.now()) < state.expiresAt;
    },
  };
}

/**
 * 经操作授权句柄写一帧：human → 既有 `bridge.write`；agent → 校验句柄有效后领新的一次性
 * 标记并调 `bridge.writeWithOrigin(mac, hex, 'agent', allowance)`。句柄失效直接硬拒。
 */
export async function writeBleOperationFrame(
  bridge: BleWriteBridge,
  mac: string,
  hex: string,
  grant: BleOperationGrant,
  now?: number,
): Promise<void> {
  if (!grant.isAgent) {
    await bridge.write(mac, hex);
    return;
  }
  // 由 grant 统一判定：已结束/撤销 → cancelled，过期 → confirmation_expired，超预算 → blocked。
  const allowance = grant.nextFrameAllowance(now);
  if (!bridge.writeWithOrigin) {
    throw new ControlGateError('blocked', '原生 BLE 桥缺少 writeWithOrigin，拒绝 agent 写帧');
  }
  await bridge.writeWithOrigin(mac, hex, 'agent', allowance);
}

/** 一次完整多帧 BLE 操作的驱动参数（供适配器与离线假桥测试复用同一执行路径）。 */
export interface RunBleOperationRequest extends BeginBleOperationRequest {
  bridge: BleWriteBridge;
  mac: string;
  frames: readonly string[];
  /** 逐帧注入时刻（用于确定性测试过期/超预算）。返回 `undefined` 时用 `now`。 */
  nowPerFrame?: (index: number) => number | undefined;
}

/**
 * 驱动一次多帧 BLE 操作：统一 `begin → 逐帧写 → finish`，任何一帧抛错即 `revoke`。
 * 这是四个适配器共享的执行路径（`ble.ts` 使用同一 grant；`summon/pile/ble-v3` 在
 * 操作入口 `beginBleOperation` 即拦 agent）。
 */
export async function runBleOperationFrames(request: RunBleOperationRequest): Promise<{ frames: number }> {
  const grant = beginBleOperation(request);
  let count = 0;
  try {
    for (let i = 0; i < request.frames.length; i += 1) {
      const at = request.nowPerFrame ? request.nowPerFrame(i) : request.now;
      await writeBleOperationFrame(request.bridge, request.mac, request.frames[i]!, grant, at);
      count += 1;
    }
    grant.finish();
    return { frames: count };
  } catch (error) {
    grant.revoke();
    throw error;
  }
}
