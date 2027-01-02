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
  ControlAuthContext as BaseControlAuthContext,
  ControlOrigin as BaseControlOrigin,
} from './ai-contracts.ts';
import type {
  ScheduleControlAuth,
  ScheduleGrant,
  ScheduleMode,
  SchedulePolicy,
} from './schedule-contracts.ts';
import { normalizePileMac, normalizeSchedulePolicy } from './schedule-contracts.ts';

/** 控制来源：人（缺省直通）、AI agent（安全闸）、定时任务（schedule 三档安全闸）。 */
export type ControlOrigin = BaseControlOrigin | 'schedule';

/** 控制鉴权上下文：兼容既有 human / agent，并扩展定时任务 schedule 上下文。 */
export type ControlAuthContext = BaseControlAuthContext | ScheduleControlAuth;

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

/** 禁止命令前缀：直线召唤 / 三代蓝牙高危动作 —— 永不注册且物理出口硬拒。 */
const FORBIDDEN_PREFIXES: readonly string[] = ['summon.', 'bleV3.', 'ble-v3.', 'ble.v3.', 'v3.'];

/** 结构化拒绝错误：携带稳定 `code`，供界面/日志分流。 */
export class ControlGateError extends Error {
  readonly code: AiErrorCode;

  constructor(code: AiErrorCode, message: string) {
    super(message);
    this.name = 'ControlGateError';
    this.code = code;
  }
}

/**
 * 动作风险分级：显式白名单 + 前缀族；任何未知命令 fail-closed 归入 `forbidden`。
 *
 * 蓝牙私桩解除 L3 硬禁：仅 `pile.start` / `pile.stop` 在已绑定常用私桩 MAC（且目标 MAC
 * 若提供则必须一致）时定级为 `low`；未绑定或不匹配一律 `forbidden`，其余 `pile.*` 仍禁止。
 */
export function classifyCommandRisk(
  commandId: string,
  context: { boundPileMac?: string | null; mac?: string | null } = {},
): ActionRiskLevel {
  const id = typeof commandId === 'string' ? commandId.trim() : '';
  if (!id) return 'forbidden';
  if (READONLY_COMMAND_IDS.includes(id)) return 'readonly';
  if (LOW_RISK_COMMAND_IDS.includes(id)) return 'low';
  if (LOW_RISK_PREFIXES.some((prefix) => id.startsWith(prefix))) return 'low';
  if (SENSITIVE_COMMAND_IDS.includes(id)) return 'sensitive';
  if (SENSITIVE_PREFIXES.some((prefix) => id.startsWith(prefix))) return 'sensitive';
  if (id === 'pile.start' || id === 'pile.stop') {
    const bound = normalizePileMac(context.boundPileMac);
    if (!bound) return 'forbidden';
    if (context.mac !== undefined && context.mac !== null && String(context.mac).trim() !== '') {
      const target = normalizePileMac(context.mac);
      if (!target || target !== bound) return 'forbidden';
    }
    return 'low';
  }
  if (id.startsWith('pile.')) return 'forbidden';
  if (FORBIDDEN_PREFIXES.some((prefix) => id.startsWith(prefix))) return 'forbidden';
  // fail-closed：未知命令按更高风险拦截。
  return 'forbidden';
}

/** 定时任务控制闸门上下文（在既有 uid/args 之上增加 epoch 与绑桩信息）。 */
export interface ControlGateContext {
  uid?: string | number;
  args?: Record<string, unknown>;
  epoch?: number;
  boundPileMac?: string | null;
  mac?: string | null;
}

/** 定时任务风险分级上下文。 */
export interface ScheduleRiskContext {
  boundPileMac?: string | null;
  mac?: string | null;
  epoch?: number;
}

/** 定时任务永久排除的前缀：直线召唤 / 远程查看 / 三代蓝牙 / 云端高危。 */
const SCHEDULE_FORBIDDEN_PREFIXES: readonly string[] = [
  'summon.',
  'remoteView.',
  'bleV3.',
  'ble-v3.',
  'ble.v3.',
  'v3.',
];

interface ScheduleRiskEvaluation {
  risk: ActionRiskLevel;
  reason?: string;
}

function evaluateScheduleRisk(
  commandId: string,
  policy: unknown,
  mode: unknown,
  context: ScheduleRiskContext = {},
): ScheduleRiskEvaluation {
  const id = typeof commandId === 'string' ? commandId.trim() : '';
  if (!id) return { risk: 'forbidden', reason: '定时任务禁止空动作' };
  const normalizedPolicy = normalizeSchedulePolicy(policy);
  const effectiveMode: ScheduleMode | null = mode === 'rule' || mode === 'agent' ? mode : null;
  if (!effectiveMode) return { risk: 'forbidden', reason: '定时任务模式非法' };
  if (SCHEDULE_FORBIDDEN_PREFIXES.some((prefix) => id.startsWith(prefix))) {
    return {
      risk: 'forbidden',
      reason: `禁止动作：${id}（定时任务永久排除 summon / remoteView / 三代蓝牙）`,
    };
  }
  if (id === 'pile.start' || id === 'pile.stop') {
    const bound = normalizePileMac(context.boundPileMac);
    if (!bound) {
      return {
        risk: 'forbidden',
        reason: `未绑定常用私桩 MAC，拒绝执行 ${id}（禁止后台盲扫）`,
      };
    }
    if (context.mac !== undefined && context.mac !== null && String(context.mac).trim() !== '') {
      const target = normalizePileMac(context.mac);
      if (!target || target !== bound) {
        return {
          risk: 'forbidden',
          reason: `目标私桩 MAC 与已绑定常用私桩不匹配，拒绝执行 ${id}`,
        };
      }
    }
    return { risk: 'low' };
  }
  if (id.startsWith('pile.')) {
    return { risk: 'forbidden', reason: `禁止动作：${id}（仅允许已绑定的 pile.start / pile.stop）` };
  }
  const baseRisk = classifyCommandRisk(id);
  if (baseRisk === 'forbidden') {
    return { risk: 'forbidden', reason: `禁止动作：${id}（定时任务永不执行）` };
  }
  if (baseRisk === 'readonly' || baseRisk === 'low') return { risk: baseRisk };
  // 高敏动作：按三档策略与模式裁决（仍需在 assert 阶段校验 ScheduleGrant）。
  if (normalizedPolicy === 'deny') {
    return { risk: 'forbidden', reason: `当前定时任务安全策略为 deny，禁止高敏动作：${id}` };
  }
  if (normalizedPolicy === 'rules_only' && effectiveMode !== 'rule') {
    return {
      risk: 'forbidden',
      reason: `当前策略 rules_only 仅允许固定规则执行高敏动作：${id}`,
    };
  }
  return { risk: 'sensitive' };
}

/**
 * 定时任务场景的风险分级：三档策略 × 模式 × 绑桩上下文。
 *
 * - 非法/缺失策略 fail-closed 视为 `deny`；
 * - `summon.*` / `remoteView.*` / `bleV3.*` / `v3.*` 与未知指令恒 `forbidden`；
 * - 已绑定 `boundPileMac` 时 `pile.start` / `pile.stop` 为 `low`，未绑/不匹配 `forbidden`；
 * - 高敏动作在 `deny` 恒 `forbidden`，`rules_only` 仅 `rule` 模式为 `sensitive`，`all` 两模式
 *   均为 `sensitive`（执行前仍须校验 `ScheduleGrant`）。
 */
export function classifyScheduleRisk(
  commandId: string,
  policy: SchedulePolicy | string | null | undefined,
  mode: ScheduleMode | string | null | undefined,
  context: ScheduleRiskContext = {},
): ActionRiskLevel {
  return evaluateScheduleRisk(commandId, policy, mode, context).risk;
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

/** 递归归一化参数：对象键排序、数值有限化、undefined → null，保证键序无关。
 * 使用无原型对象避免 `__proto__` 键改写原型，并用 `WeakSet` 检测循环引用。 */
function normalizeArgs(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || value === undefined) return null;
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value as number) ? value : null;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'object') {
    if (seen.has(value as object)) {
      throw new ControlGateError('blocked', '参数包含循环引用，拒绝处理');
    }
    seen.add(value as object);
    try {
      if (Array.isArray(value)) return value.map((item) => normalizeArgs(item, seen));
      const source = value as Record<string, unknown>;
      const out: Record<string, unknown> = Object.create(null);
      for (const key of Object.keys(source).sort()) out[key] = normalizeArgs(source[key], seen);
      return out;
    } finally {
      seen.delete(value as object);
    }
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

interface ActiveScheduleGrant extends ScheduleGrant {
  consumed: boolean;
  revoked: boolean;
}

const activeScheduleGrants = new Map<string, ActiveScheduleGrant>();
let ticketSeq = 0;
let nonceSeq = 0;
let scheduleGrantSeq = 0;

/** 清空所有凭证/标记（仅测试用，避免用例间状态串扰）。 */
export function resetControlGate(): void {
  activeTickets.clear();
  activeNonces.clear();
  activeScheduleGrants.clear();
  for (const state of activeGrantStates) state.active = false;
  activeGrantStates.clear();
  ticketSeq = 0;
  nonceSeq = 0;
  scheduleGrantSeq = 0;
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

export interface IssueScheduleGrantInput {
  uid: string | number;
  vin: string;
  epoch: number;
  commandId: string;
  args?: Record<string, unknown>;
  mode: ScheduleMode;
  taskId?: string;
  slot?: string;
  now?: number;
  ttlMs?: number;
}

/**
 * 签发一张定时任务一次性授权凭证（默认 60s TTL），强绑定
 * `uid + vin + epoch + commandId + argsHash + mode`；切车/登出递增 epoch 或显式撤销后立即失效。
 */
export function issueScheduleGrant(input: IssueScheduleGrantInput): ScheduleGrant {
  const now = input.now ?? Date.now();
  const uid = typeof input.uid === 'string' ? input.uid.trim() : String(input.uid ?? '').trim();
  if (!uid) throw new ControlGateError('blocked', '签发定时任务授权失败：uid 不能为空');
  const vin = typeof input.vin === 'string' ? input.vin.trim() : '';
  if (!vin) throw new ControlGateError('blocked', '签发定时任务授权失败：vin 不能为空');
  const commandId =
    typeof input.commandId === 'string' ? input.commandId.trim() : '';
  if (!commandId) throw new ControlGateError('blocked', '签发定时任务授权失败：commandId 不能为空');
  if (typeof input.epoch !== 'number' || !Number.isFinite(input.epoch) || input.epoch < 0) {
    throw new ControlGateError('blocked', '签发定时任务授权失败：epoch 必须是非负有限数值');
  }
  const epoch = input.epoch;
  const argsHash = canonicalArgsHash(input.args ?? {});
  scheduleGrantSeq += 1;
  const grantId = `sg_${fnv1a(`${uid}|${vin}|${epoch}|${commandId}|${argsHash}|${input.mode}|${now}|${scheduleGrantSeq}`).toString(16).padStart(8, '0')}${scheduleGrantSeq.toString(16)}`;
  const ttl =
    typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs)
      ? Math.max(0, input.ttlMs)
      : CONFIRMATION_TICKET_TTL_MS;
  const grant: ScheduleGrant = {
    grantId,
    uid,
    vin,
    epoch,
    commandId,
    argsHash,
    mode: input.mode,
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    ...(input.slot !== undefined ? { slot: input.slot } : {}),
    issuedAt: now,
    expiresAt: now + ttl,
  };
  activeScheduleGrants.set(grantId, { ...grant, consumed: false, revoked: false });
  return grant;
}

/** 撤销一张定时任务授权凭证（幂等）；已消费/不存在返回 false。 */
export function revokeScheduleGrant(grantId: string): boolean {
  if (!grantId) return false;
  const record = activeScheduleGrants.get(grantId);
  if (!record) return false;
  record.revoked = true;
  activeScheduleGrants.delete(grantId);
  return true;
}

export interface RevokeScheduleGrantsFilter {
  uid?: string | number;
  vin?: string;
  taskId?: string;
  /** 只撤销 epoch ≤ maxEpoch 的旧凭证（切车/登出递增 epoch 后清理旧代次）。 */
  maxEpoch?: number;
}

/** 按条件批量撤销定时任务授权凭证，返回撤销数量。 */
export function revokeScheduleGrants(filter: RevokeScheduleGrantsFilter = {}): number {
  let removed = 0;
  for (const [grantId, record] of [...activeScheduleGrants.entries()]) {
    if (filter.uid != null && record.uid !== String(filter.uid)) continue;
    if (filter.vin != null && record.vin !== String(filter.vin)) continue;
    if (filter.taskId != null && record.taskId !== filter.taskId) continue;
    if (filter.maxEpoch != null && record.epoch > filter.maxEpoch) continue;
    record.revoked = true;
    activeScheduleGrants.delete(grantId);
    removed += 1;
  }
  return removed;
}

/** 撤销全部在途定时任务授权（切车/登出立即失效）。 */
export function revokeAllScheduleGrants(): number {
  return revokeScheduleGrants();
}

function verifyScheduleAccess(
  auth: ScheduleControlAuth,
  commandId: string,
  vin: string | null | undefined,
  now: number,
  context: ControlGateContext,
): { expiresAt: number } {
  if (auth.uid != null && context.uid != null && String(auth.uid) !== String(context.uid)) {
    throw new ControlGateError('confirmation_required', `发起者 UID 与目标账号不匹配：${commandId}`);
  }
  if (auth.vin != null && vin != null && String(auth.vin) !== String(vin)) {
    throw new ControlGateError('confirmation_required', `发起者 VIN 与目标车辆不匹配：${commandId}`);
  }
  if (auth.epoch != null && context.epoch != null && auth.epoch !== context.epoch) {
    throw new ControlGateError(
      'confirmation_required',
      `发起者 epoch 与当前车辆代次不匹配：${commandId}`,
    );
  }
  const policy = normalizeSchedulePolicy(auth.policy);
  const evaluation = evaluateScheduleRisk(commandId, policy, auth.mode, {
    boundPileMac: context.boundPileMac ?? auth.boundPileMac,
    mac: context.mac,
    epoch: context.epoch ?? auth.epoch,
  });
  if (evaluation.risk === 'forbidden') {
    throw new ControlGateError('forbidden', evaluation.reason ?? `禁止动作：${commandId}（定时任务永不执行）`);
  }
  if (evaluation.risk === 'readonly' || evaluation.risk === 'low') {
    return { expiresAt: now + CONFIRMATION_TICKET_TTL_MS };
  }

  const grant = auth.grant ?? null;
  if (!grant) {
    throw new ControlGateError('confirmation_required', `定时任务高敏动作需要一次性授权：${commandId}`);
  }
  if (grant.commandId !== commandId) {
    throw new ControlGateError('confirmation_required', '定时任务授权凭证与动作不匹配');
  }
  if (auth.taskId != null && grant.taskId != null && auth.taskId !== grant.taskId) {
    throw new ControlGateError('confirmation_required', '定时任务授权凭证与任务不匹配');
  }
  const targetUid = context.uid ?? auth.uid;
  if (targetUid == null || String(grant.uid) !== String(targetUid)) {
    throw new ControlGateError('confirmation_required', '定时任务授权凭证与账号不匹配');
  }
  const targetVin = vin ?? auth.vin;
  if (targetVin == null || grant.vin !== String(targetVin)) {
    throw new ControlGateError('confirmation_required', '定时任务授权凭证与车辆不匹配');
  }
  const targetEpoch = context.epoch ?? auth.epoch;
  if (
    typeof targetEpoch !== 'number' ||
    !Number.isFinite(targetEpoch) ||
    grant.epoch !== targetEpoch
  ) {
    throw new ControlGateError(
      'confirmation_required',
      '定时任务授权凭证与当前车辆代次（epoch）不匹配',
    );
  }
  if (grant.mode !== auth.mode) {
    throw new ControlGateError('confirmation_required', '定时任务授权凭证与任务模式不匹配');
  }
  const expectedHash = canonicalArgsHash(context.args ?? {});
  if (grant.argsHash !== expectedHash) {
    throw new ControlGateError('confirmation_required', '定时任务授权凭证与参数不匹配');
  }
  const record = activeScheduleGrants.get(grant.grantId);
  if (
    !record ||
    record.consumed ||
    record.revoked ||
    record.uid !== grant.uid ||
    record.vin !== grant.vin ||
    record.epoch !== grant.epoch ||
    record.commandId !== grant.commandId ||
    record.argsHash !== grant.argsHash ||
    record.mode !== grant.mode
  ) {
    throw new ControlGateError('confirmation_required', '定时任务授权凭证不存在或已被使用');
  }
  if (now >= record.expiresAt) {
    throw new ControlGateError('confirmation_expired', '定时任务授权凭证已过期');
  }
  record.consumed = true;
  activeScheduleGrants.delete(grant.grantId);
  return { expiresAt: record.expiresAt };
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
  context: ControlGateContext = {},
): void {
  const origin: ControlOrigin = auth?.origin ?? 'human';
  if (origin === 'human') return;
  if (origin === 'schedule') {
    verifyScheduleAccess(auth as ScheduleControlAuth, commandId, vin, now, context);
    return;
  }
  if (origin !== 'agent') {
    throw new ControlGateError('forbidden', '未知控制来源，拒绝执行');
  }

  if (commandId === 'pile.start' || commandId === 'pile.stop') {
    const bound = normalizePileMac(context.boundPileMac);
    const target = normalizePileMac(context.mac);
    if (!bound) {
      throw new ControlGateError('forbidden', '未绑定常用私桩 MAC，拒绝 AI 私桩动作（禁止后台盲扫）');
    }
    if (!target || target !== bound) {
      throw new ControlGateError('forbidden', '目标私桩 MAC 与已绑定常用私桩不匹配，拒绝 AI 私桩动作');
    }
  }
  const risk = classifyCommandRisk(commandId, {
    boundPileMac: context.boundPileMac,
    mac: context.mac,
  });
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
  context: ControlGateContext = {},
): { expiresAt: number } {
  const origin: ControlOrigin = auth?.origin ?? 'human';
  if (origin === 'human') return { expiresAt: now + CONFIRMATION_TICKET_TTL_MS };
  if (origin === 'schedule') {
    return verifyScheduleAccess(auth as ScheduleControlAuth, commandId, vin, now, context);
  }
  if (origin !== 'agent') {
    throw new ControlGateError('forbidden', '未知控制来源，拒绝执行');
  }

  if (commandId === 'pile.start' || commandId === 'pile.stop') {
    const bound = normalizePileMac(context.boundPileMac);
    const target = normalizePileMac(context.mac);
    if (!bound) {
      throw new ControlGateError('forbidden', '未绑定常用私桩 MAC，拒绝 AI 私桩动作（禁止后台盲扫）');
    }
    if (!target || target !== bound) {
      throw new ControlGateError('forbidden', '目标私桩 MAC 与已绑定常用私桩不匹配，拒绝 AI 私桩动作');
    }
  }

  const risk = classifyCommandRisk(commandId, {
    boundPileMac: context.boundPileMac,
    mac: context.mac,
  });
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

/**
 * 定时任务 BLE 渠道统一约束：
 * - summon / ble-v3 永久禁止；
 * - pile 渠道仅允许已绑定常用私桩的 pile.start / pile.stop，且目标 MAC 非空并与
 *   boundPileMac 一致；
 * - ble-v2 渠道禁止任何 pile.* 动作。
 */
function assertScheduleBleChannelAllowed(
  scheduleAuth: ScheduleControlAuth,
  channel: BleWriteChannel,
  commandId: string | undefined,
  mac: string | null | undefined,
  verb: '写帧' | '发起操作' = '写帧',
): void {
  if (channel === 'summon' || channel === 'ble-v3') {
    throw new ControlGateError('forbidden', `定时任务不可通过 ${channel} 渠道${verb}`);
  }
  const id = typeof commandId === 'string' ? commandId.trim() : '';
  if (channel === 'pile') {
    if (id !== 'pile.start' && id !== 'pile.stop') {
      throw new ControlGateError(
        'forbidden',
        `定时任务私桩渠道仅允许 pile.start / pile.stop，禁止：${id || '空动作'}`,
      );
    }
    const bound = normalizePileMac(scheduleAuth.boundPileMac);
    if (!bound) {
      throw new ControlGateError('forbidden', '未绑定常用私桩 MAC，拒绝执行私桩写帧（禁止后台盲扫）');
    }
    const target = normalizePileMac(mac);
    if (!target || target !== bound) {
      throw new ControlGateError('forbidden', '目标私桩 MAC 与已绑定常用私桩不匹配，拒绝写帧');
    }
    return;
  }
  if (channel === 'ble-v2' && id.startsWith('pile.')) {
    throw new ControlGateError('forbidden', `定时任务 ble-v2 渠道禁止执行私桩动作：${id}`);
  }
}

/** BLE 写帧请求。 */
export interface BleWriteRequest {
  channel: BleWriteChannel;
  auth?: ControlAuthContext | null;
  /** 已绑定常用私桩 MAC（agent 私桩渠道必填且须与目标 MAC 一致）。 */
  boundPileMac?: string | null;
  /** 目标蓝牙 MAC（schedule 私桩渠道必填且须与 boundPileMac 一致）。 */
  mac?: string | null;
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

  if (origin === 'schedule') {
    const rawScheduleAuth = auth as ScheduleControlAuth;
    const effectiveBound = request.boundPileMac ?? rawScheduleAuth.boundPileMac;
    const scheduleAuth: ScheduleControlAuth =
      effectiveBound === rawScheduleAuth.boundPileMac
        ? rawScheduleAuth
        : { ...rawScheduleAuth, boundPileMac: effectiveBound };
    const now = request.now ?? Date.now();
    assertScheduleBleChannelAllowed(
      scheduleAuth,
      request.channel,
      request.commandId,
      request.mac,
      '写帧',
    );
    assertControlAllowed(
      scheduleAuth,
      request.commandId ?? '',
      request.vin ?? scheduleAuth.vin ?? null,
      now,
      {
        uid: scheduleAuth.uid,
        args: request.args,
        boundPileMac: scheduleAuth.boundPileMac,
        mac: request.mac,
      },
    );
    return write(null);
  }
  if (origin !== 'agent') {
    throw new ControlGateError('forbidden', `未知控制来源，拒绝通过 ${request.channel} 渠道写帧`);
  }

  if (request.channel === 'summon' || request.channel === 'ble-v3') {
    throw new ControlGateError('forbidden', `AI 不可通过 ${request.channel} 渠道写帧`);
  }
  if (
    request.channel === 'ble-v2' &&
    typeof request.commandId === 'string' &&
    request.commandId.trim().startsWith('pile.')
  ) {
    throw new ControlGateError(
      'forbidden',
      `AI ble-v2 渠道禁止执行私桩动作：${request.commandId.trim()}`,
    );
  }
  if (request.channel === 'pile') {
    if (request.commandId !== 'pile.start' && request.commandId !== 'pile.stop') {
      throw new ControlGateError(
        'forbidden',
        `AI 私桩渠道仅允许 pile.start / pile.stop，禁止：${request.commandId ?? '空动作'}`,
      );
    }
    const bound = normalizePileMac(request.boundPileMac);
    if (!bound) {
      throw new ControlGateError('forbidden', '未绑定常用私桩 MAC，拒绝 AI 私桩写帧（禁止后台盲扫）');
    }
    const target = normalizePileMac(request.mac);
    if (!target || target !== bound) {
      throw new ControlGateError('forbidden', '目标私桩 MAC 与已绑定常用私桩不匹配，拒绝 AI 写帧');
    }
  }

  const agentAuth = auth as AgentControlAuth;
  const now = request.now ?? Date.now();
  if (request.commandId) {
    assertControlAllowed(agentAuth, request.commandId, request.vin ?? null, now, {
      uid: agentAuth.uid,
      args: request.args,
      boundPileMac: request.boundPileMac,
      mac: request.mac,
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
  /** 已绑定常用私桩 MAC（agent 私桩渠道必填且须与 mac 一致）。 */
  boundPileMac?: string | null;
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
  if (origin === 'schedule') {
    await authorizedBleWrite(
      {
        channel: request.channel,
        auth,
        boundPileMac: request.boundPileMac,
        commandId: request.commandId,
        mac,
        vin: request.vin,
        args: request.args,
        writeNonce: request.writeNonce,
        now: request.now,
      },
      async () => {
        await bridge.write(mac, hex);
      },
    );
    return;
  }
  if (origin !== 'agent') {
    throw new ControlGateError('forbidden', '未知控制来源，拒绝写帧');
  }
  await authorizedBleWrite(
    {
      channel: request.channel,
      auth,
      boundPileMac: request.boundPileMac,
      commandId: request.commandId,
      mac,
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
  /** 已绑定常用私桩 MAC（agent 私桩渠道必填且须与目标 MAC 一致）。 */
  boundPileMac?: string | null;
  /** 稳定命令 id（agent 必填；human 忽略）。风险分级与凭证绑定的键。 */
  commandId?: string;
  /** 目标蓝牙 MAC（schedule/agent 私桩渠道必填且须与 boundPileMac 一致）。 */
  mac?: string | null;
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

  if (origin === 'schedule') {
    const rawScheduleAuth = auth as ScheduleControlAuth;
    const effectiveBound = request.boundPileMac ?? rawScheduleAuth.boundPileMac;
    const scheduleAuth: ScheduleControlAuth =
      effectiveBound === rawScheduleAuth.boundPileMac
        ? rawScheduleAuth
        : { ...rawScheduleAuth, boundPileMac: effectiveBound };
    const now = request.now ?? Date.now();
    assertScheduleBleChannelAllowed(
      scheduleAuth,
      channel,
      request.commandId,
      request.mac,
      '发起操作',
    );
    assertControlAllowed(
      scheduleAuth,
      request.commandId ?? '',
      request.vin ?? scheduleAuth.vin ?? null,
      now,
      {
        uid: scheduleAuth.uid,
        args: request.args,
        boundPileMac: scheduleAuth.boundPileMac,
        mac: request.mac,
      },
    );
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
      isAgent: false,
      nextFrameAllowance(at?: number): string | null {
        const time = at ?? Date.now();
        if (!state.active) throw new ControlGateError('cancelled', 'BLE 操作授权已结束或撤销');
        if (time >= state.expiresAt) {
          state.active = false;
          activeGrantStates.delete(state);
          throw new ControlGateError('confirmation_expired', 'BLE 操作授权已过期');
        }
        if (state.maxFrames > 0 && state.frames >= state.maxFrames) {
          state.active = false;
          activeGrantStates.delete(state);
          throw new ControlGateError('blocked', 'BLE 操作超出授权帧预算');
        }
        state.frames += 1;
        return null;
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
  if (origin !== 'agent') {
    throw new ControlGateError('forbidden', '未知控制来源，拒绝发起 BLE 操作');
  }

  if (channel !== 'ble-v2' && channel !== 'pile') {
    throw new ControlGateError('forbidden', `AI 不可通过 ${channel} 渠道发起操作`);
  }
  if (
    channel === 'ble-v2' &&
    typeof request.commandId === 'string' &&
    request.commandId.trim().startsWith('pile.')
  ) {
    throw new ControlGateError(
      'forbidden',
      `AI ble-v2 渠道禁止执行私桩动作：${request.commandId.trim()}`,
    );
  }
  if (channel === 'pile') {
    if (request.commandId !== 'pile.start' && request.commandId !== 'pile.stop') {
      throw new ControlGateError(
        'forbidden',
        `AI 私桩渠道仅允许 pile.start / pile.stop，禁止：${request.commandId ?? '空动作'}`,
      );
    }
    const bound = normalizePileMac(request.boundPileMac);
    if (!bound) {
      throw new ControlGateError('forbidden', '未绑定常用私桩 MAC，拒绝 AI 私桩操作（禁止后台盲扫）');
    }
    const target = normalizePileMac(request.mac);
    if (!target || target !== bound) {
      throw new ControlGateError('forbidden', '目标私桩 MAC 与已绑定常用私桩不匹配，拒绝 AI 私桩操作');
    }
  }

  const agentAuth = auth as AgentControlAuth;
  const now = request.now ?? Date.now();
  // 启动前一次性核验：forbidden 硬拒、敏感动作消费凭证、强绑定校验（含 canonicalArgsHash）。
  assertControlAllowed(agentAuth, request.commandId ?? '', request.vin ?? null, now, {
    uid: agentAuth.uid,
    args: request.args,
    boundPileMac: request.boundPileMac,
    mac: request.mac,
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
  if (grant.origin === 'human') {
    await bridge.write(mac, hex);
    return;
  }
  // 由 grant 统一判定：已结束/撤销 → cancelled，过期 → confirmation_expired，超预算 → blocked。
  const allowance = grant.nextFrameAllowance(now);
  if (grant.origin === 'schedule') {
    await bridge.write(mac, hex);
    return;
  }
  if (grant.origin !== 'agent') {
    throw new ControlGateError('forbidden', '未知控制来源，拒绝写帧');
  }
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
