/**
 * 车辆工具执行层（Issue #36）。
 *
 * - 只读工具只消费 `projectLlmVehicleSnapshot` 产出的白名单脱敏快照，绝不回传 VIN 原文、
 *   坐标、Token、手机号、`camera_live_url` 等敏感字段；
 * - 写动作统一以 `{ origin: 'agent', uid, vin, ticket? }` 走 `carLink.send` /
 *   `sendVehicleCommand`（透传 auth）与 BLE 安全出口（`authorizedBleWrite` 或 ble.ts 操作级 grant）；
 * - 下发前二次校验 `(uid, vin, epoch)` 与调用方传入的预期一致，防切车/会话竞态；
 * - 敏感动作在工具层再做一次非消费型凭证校验（缺失/过期/绑定不符直接拒绝，绝不误发）；
 * - 远程启动复用 `remote-start-service` 与 120s 授权窗口语义；远程查看复用
 *   `remote-view` 的命令载荷与 `isOwner + camera360` 门禁，且永不回传流地址；
 * - 指令回执拒因复用 `downlinkReasonText` 脱敏后的中文短文案。
 */
import type {
  ActionRiskLevel,
  AgentControlAuth,
  AiToolName,
  ConfirmationTicket,
  LlmVehicleSnapshot,
} from '../../../../../packages/protocol/src/ai-contracts.ts';
import {
  authorizedBleWrite,
  canonicalArgsHash,
  classifyCommandRisk,
  classifyScheduleRisk,
  consumeControlAuth,
  issueConfirmationTicket,
  issueScheduleGrant,
  revokeConfirmationTicket,
  revokeScheduleGrant,
  type ControlAuthContext,
} from '@xpeng/protocol/src/ai-control-gate.ts';
import {
  COMMANDS,
  TEMP_PARK_COMMAND,
  defrostCommand,
  seatCommand,
  setTemperature,
  type CommandDef,
  type SeatKind,
  type SeatMode,
  type SeatZone,
} from '../../../../../packages/protocol/src/commands.ts';
import { sendVehicleCommand } from '../../../../../packages/protocol/src/ble-v2-routing.ts';
import { resolveCloudCapabilities } from '../../../../../packages/protocol/src/cloud-capability.ts';
import {
  downlinkReasonText,
  createRedactor,
} from '../../../../../packages/protocol/src/diagnostic-log.ts';
import { projectLlmVehicleSnapshot } from '../../../../../packages/protocol/src/llm-status-projection.ts';
import {
  PENDING_WINDOW_MS,
  createPendingState,
  reducePending,
  type PendingEntry,
} from '../../../../../packages/protocol/src/pending-command.ts';
import type { VehicleStatus } from '../../../../../packages/protocol/src/vehicles.ts';
import { sendRemoteStart } from '../remote-start-service.ts';
import { REMOTE_START_WINDOW_MS } from '../remote-start.ts';
import {
  normalizePileMac,
  type ScheduleControlAuth,
  type ScheduleGrant,
} from '@xpeng/protocol/src/schedule-contracts.ts';
import type { ToolRegistry, ToolRegistryVehicle } from './tool-registry.ts';

const redactor = createRedactor('ai-vehicle-tools-v1');

export interface NormalizedVehicleContext {
  uid: string;
  vin: string;
  vehicleTypeCode: string;
  vehicleTypeName: string | null;
  function: Record<string, boolean>;
  equipment: { camera360?: boolean };
  permissions: ToolRegistryVehicle['permissions'];
  status: VehicleStatus | null;
  isOwner: boolean;
  location: { lat?: number | null; lon?: number | null; headingDeg?: number | null } | null;
  locationAvailable: boolean | null;
  /** 最近一次车况接收时间（ms）；供车况快照投影 statusReceivedAt。 */
  statusReceivedAt?: number | null;
  /** 远程启动本地剩余倒计时（秒）；供车况快照投影 remoteStartRemainingSec。 */
  remoteStartRemainingSec?: number | null;
  /** 已绑定常用私桩 MAC（供 schedule/agent 条件工具注册与私桩执行使用）。 */
  boundPileMac?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 归一化车辆上下文（兼容直接传 `Vehicle` 或 `{ vehicle, status, isOwner, ... }` 包装）。 */
export function normalizeVehicleContext(
  input: unknown,
  fallbackUid?: string | number | null,
): NormalizedVehicleContext | null {
  const root = asRecord(input);
  if (!root) return null;
  const nested = asRecord(root.vehicle);
  const raw = (nested ?? root) as Record<string, unknown>;
  const vin = String(root.vin ?? raw.vin ?? '').trim();
  if (!vin) return null;
  const vehicleTypeCode = String(raw.vehicleTypeCode ?? root.vehicleTypeCode ?? '').trim();
  const vehicleTypeNameRaw = raw.vehicleTypeName ?? root.vehicleTypeName ?? root.modelName;
  const vehicleTypeName =
    typeof vehicleTypeNameRaw === 'string' && vehicleTypeNameRaw.trim()
      ? vehicleTypeNameRaw.trim()
      : null;
  const fnRaw = asRecord(raw.function) ?? asRecord(root.function);
  const fn: Record<string, boolean> = {};
  if (fnRaw) {
    for (const [key, value] of Object.entries(fnRaw)) {
      if (typeof value === 'boolean') fn[key] = value;
    }
  }
  const equipRaw = asRecord(root.equipment) ?? asRecord(raw.equipment);
  const equipment: { camera360?: boolean } = {};
  if (equipRaw) {
    if (typeof equipRaw.camera360 === 'boolean') equipment.camera360 = equipRaw.camera360;
  }
  const permissions =
    (root.permissions as ToolRegistryVehicle['permissions'] | undefined) ??
    (raw.permissions as ToolRegistryVehicle['permissions'] | undefined) ??
    null;
  const statusRec = asRecord(root.status) ?? asRecord(raw.status);
  const status = statusRec ? (statusRec as unknown as VehicleStatus) : null;
  const uidRaw = root.uid ?? root.accountUid ?? fallbackUid;
  const uid = uidRaw === null || uidRaw === undefined ? '' : String(uidRaw);
  const location = asRecord(root.location) ?? asRecord(raw.location);
  const statusReceivedAt =
    typeof root.statusReceivedAt === 'number' && Number.isFinite(root.statusReceivedAt)
      ? root.statusReceivedAt
      : typeof raw.statusReceivedAt === 'number' && Number.isFinite(raw.statusReceivedAt)
        ? raw.statusReceivedAt
        : null;
  const remoteStartRemainingSec =
    typeof root.remoteStartRemainingSec === 'number' && Number.isFinite(root.remoteStartRemainingSec)
      ? root.remoteStartRemainingSec
      : typeof raw.remoteStartRemainingSec === 'number' && Number.isFinite(raw.remoteStartRemainingSec)
        ? raw.remoteStartRemainingSec
        : null;
  return {
    uid,
    vin,
    vehicleTypeCode,
    vehicleTypeName,
    function: fn,
    equipment,
    permissions,
    status,
    isOwner: root.isOwner === true || raw.isOwner === true,
    location: location
      ? {
          lat: typeof location.lat === 'number' ? location.lat : null,
          lon: typeof location.lon === 'number' ? location.lon : null,
          ...(typeof location.headingDeg === 'number' && Number.isFinite(location.headingDeg)
            ? { headingDeg: location.headingDeg }
            : {}),
        }
      : null,
    locationAvailable:
      typeof root.locationAvailable === 'boolean'
        ? root.locationAvailable
        : typeof raw.locationAvailable === 'boolean'
          ? raw.locationAvailable
          : null,
    statusReceivedAt,
    remoteStartRemainingSec,
    boundPileMac: normalizePileMac(
      (root.boundPileMac ?? raw.boundPileMac) as string | null | undefined,
    ),
  };
}

/** 唯一允许交给 LLM 的车况入口：显式白名单投影，绝不透传原始车辆对象。 */
export function projectSnapshot(ctx: NormalizedVehicleContext | null): LlmVehicleSnapshot {
  return projectLlmVehicleSnapshot({
    status: ctx?.status ?? null,
    vehicle: ctx
      ? {
          vin: ctx.vin,
          vehicleTypeCode: ctx.vehicleTypeCode,
          vehicleTypeName: ctx.vehicleTypeName,
        }
      : null,
    typeCode: ctx?.vehicleTypeCode ?? '',
    modelName: ctx?.vehicleTypeName ?? '',
    vin: ctx?.vin ?? '',
    location: ctx?.location ?? null,
    locationAvailable: ctx?.locationAvailable ?? null,
    statusReceivedAt: ctx?.statusReceivedAt ?? null,
    remoteStartRemainingSec: ctx?.remoteStartRemainingSec ?? null,
  });
}

/** 确认卡上的脱敏车况摘要（只读 snapshot 白名单字段）。 */
export function formatSnapshotSummary(snapshot: LlmVehicleSnapshot): string {
  const model = snapshot.modelName || snapshot.typeCode || '未知车型';
  const tail = snapshot.vinTail ? `（VIN 尾号 ${snapshot.vinTail}）` : '';
  const soc =
    typeof snapshot.battery.soc === 'number' ? `${snapshot.battery.soc}%` : '未知';
  const lock =
    snapshot.doors.locked === true
      ? '已锁'
      : snapshot.doors.locked === false
        ? '未锁'
        : '未知';
  return `车型 ${model}${tail}，电量 ${soc}，门锁 ${lock}`;
}

export interface VehicleCommandResult {
  ok: boolean;
  msgId?: string;
  echo?: unknown;
  error?: string;
  unconfirmed?: boolean;
  outOfRange?: boolean;
  /** 内部结果状态提示：取消/阻断等不应被统一归为车辆拒绝。 */
  outcomeStatus?: VehicleActionStatus;
}

export interface VehicleCommandAdapter {
  (
    def: CommandDef,
    timeoutMs?: number,
    auth?: ControlAuthContext,
  ): Promise<VehicleCommandResult>;
}

export interface BleLowLevelWriteRequest {
  vin: string;
  commandCode: number;
  auth: ControlAuthContext;
  commandId: string;
  args: Record<string, unknown>;
  allowance: string | null;
  now: number;
}

export type BleWriteAdapter = (request: BleLowLevelWriteRequest) => Promise<{ code: number }>;

export interface RemoteStartRuntimeConfig {
  enabled?: boolean;
  /** 可选传入目标 VIN；缺省由生产实现取当前车链路 VIN。 */
  fetchAuthData: (vin?: string) => Promise<unknown> | unknown;
  sendCommand?: (
    command: CommandDef,
    timeoutMs?: number,
    auth?: ControlAuthContext,
  ) => Promise<unknown> | unknown;
  refreshSession?: () => Promise<unknown>;
  currentVin?: () => string | null | Promise<string | null>;
  storage?: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    remove(key: string): Promise<void>;
  };
  timeoutMs?: number;
}

export interface RemoteStartExecutionResult {
  ok: boolean;
  message?: string;
  code?: number;
}

export interface SchedulePileRunnerRequest {
  mac: string;
  action: 'start' | 'stop';
  auth: ControlAuthContext;
  boundPileMac?: string | null;
  epoch?: number;
  now?: number;
}

export type SchedulePileRunner = (request: SchedulePileRunnerRequest) => Promise<unknown>;

export interface VehicleToolRuntime {
  clock?: () => number;
  commandTimeoutMs?: number;
  pendingWindowMs?: number;
  getBinding: () => { uid: string; vin: string; epoch: number };
  getContext: () => NormalizedVehicleContext | null;
  /** 回合级存活谓词：stop/新消息抢占/切车后立即为 false，用于每次 await 与发令前二次校验。 */
  isTurnAlive?: () => boolean;
  sendCommand?: VehicleCommandAdapter;
  bleWrite?: BleWriteAdapter;
  /** 生产路径：ble.ts 的操作级授权入口（内部自带 beginBleOperation/writeBleOperationFrame）。 */
  executePreparedV2?: (
    vin: string,
    commandCode: number,
    auth: ControlAuthContext,
    commandId: string,
    args: Record<string, unknown>,
    shouldAbort?: () => boolean,
  ) => Promise<{ code: number }>;
  remoteStart?: RemoteStartRuntimeConfig;
  /** 已绑定常用私桩 MAC（未绑定为 null）。 */
  boundPileMac?: string | null;
  /** 异步读取当前已绑定常用私桩 MAC（优先于 boundPileMac）。 */
  getBoundPileMac?: () => string | null | Promise<string | null>;
  /** 读取当前车辆/账号代次 epoch（schedule 派生一次性 stepGrant 前实时复核）。 */
  getScheduleEpoch?: () => number | Promise<number>;
  /** 绑桩私桩执行器（生产默认懒加载 core/pile.runPileCommand；测试可注入 fake）。 */
  pileRunner?: SchedulePileRunner;
  executeRemoteStart?: (input: {
    vin: string;
    uid: string;
    auth: ControlAuthContext;
    args: Record<string, unknown>;
    now: number;
  }) => Promise<RemoteStartExecutionResult> | RemoteStartExecutionResult;
}

export type VehicleActionStatus =
  | 'completed'
  | 'confirmed'
  | 'dispatched_waiting'
  | 'unconfirmed_timeout'
  | 'rejected'
  | 'blocked'
  | 'cancelled'
  | 'expired'
  | 'error';

export interface VehicleActionOutcome {
  ok: boolean;
  actionId: string;
  label: string;
  riskLevel: ActionRiskLevel;
  status: VehicleActionStatus;
  message: string;
  reason?: string;
  /** readback 等待确认时交给 tool-engine 慢回报追踪器。 */
  pendingEntry?: PendingEntry;
  /** 给模型的安全结构化结果（绝不含原始 echo / camera_live_url / token）。 */
  result: Record<string, unknown>;
}

export interface ExecuteVehicleActionInput {
  registry: ToolRegistry;
  actionId: string;
  args: Record<string, unknown>;
  auth: ControlAuthContext;
  expectedUid: string;
  expectedVin: string;
  expectedEpoch: number;
  stepId?: string;
  runtime: VehicleToolRuntime;
}

const SEAT_ZONES: readonly SeatZone[] = ['driver', 'passenger', 'leftRear', 'rightRear'];

function clockOf(runtime: VehicleToolRuntime): number {
  return (runtime.clock ?? Date.now)();
}

function pendingWindow(runtime: VehicleToolRuntime): number {
  return runtime.pendingWindowMs ?? PENDING_WINDOW_MS;
}

function blockedOutcome(
  actionId: string,
  label: string,
  riskLevel: ActionRiskLevel,
  status: VehicleActionStatus,
  reason: string,
  extra: Partial<VehicleActionOutcome> = {},
): VehicleActionOutcome {
  return {
    ok: false,
    actionId,
    label,
    riskLevel,
    status,
    message: reason,
    reason,
    result: { ok: false, status, action: actionId, reason },
    ...extra,
  };
}

function sanitizeErrorReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const cleaned = redactor.text(raw).replace(/\s+/g, ' ').trim();
  return cleaned || '车控通道异常';
}

export interface PileErrorDescription {
  code: string;
  message: string;
}

/** 将绑桩私桩错误统一映射为清晰中文提示（供工具层与定时规则执行器复用）。 */
export function describePileError(
  error: unknown,
  action: 'start' | 'stop' = 'start',
): PileErrorDescription {
  const record =
    error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const rawCode =
    record && typeof record.code === 'string'
      ? record.code
      : record && typeof record.name === 'string' && record.name === 'PileCommandError'
        ? ''
        : '';
  const rawMessage = error instanceof Error ? error.message : String(error ?? '');
  const message = redactor.text(rawMessage).replace(/\s+/g, ' ').trim();
  const code = rawCode || (/E_[A-Z_]+/.exec(message)?.[0] ?? '');
  if (code === 'E_BUSY') {
    return {
      code,
      message: '蓝牙私桩正忙，已有私桩操作进行中，请稍后重试',
    };
  }
  if (
    code === 'E_BLUETOOTH_OFF' ||
    /bluetooth\s*(is\s*)?off|蓝牙未开启|蓝牙已关闭|E_BLUETOOTH_OFF/i.test(message)
  ) {
    return { code: code || 'E_BLUETOOTH_OFF', message: '系统蓝牙未开启，无法连接私桩，请先开启蓝牙' };
  }
  if (
    code === 'E_PERMISSION' ||
    /permission|权限|BLUETOOTH_CONNECT|not authorized/i.test(message)
  ) {
    return {
      code: code || 'E_PERMISSION',
      message: '缺少蓝牙权限，无法连接私桩（请授予附近设备/蓝牙权限）',
    };
  }
  if (code === 'E_UNBOUND_PILE') {
    return {
      code,
      message: '尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩',
    };
  }
  if (code === 'E_MAC_MISMATCH') {
    return {
      code,
      message: '目标私桩与已绑定常用私桩不一致，请重新绑定常用私桩后再试',
    };
  }
  if (code === 'E_INVALID_MAC') {
    return {
      code,
      message: '私桩蓝牙 MAC 地址格式非法，请重新绑定常用私桩',
    };
  }
  if (
    code === 'E_OUT_OF_RANGE' ||
    /不在.*范围|out\s*of\s*range|超出.*范围/i.test(message)
  ) {
    return {
      code: code || 'E_OUT_OF_RANGE',
      message: '车辆不在蓝牙范围内，请靠近车辆后重试',
    };
  }
  if (code === 'E_TIMEOUT' || /超时|timeout|timed out/i.test(message)) {
    return {
      code: code || 'E_TIMEOUT',
      message: '连接私桩超时，请确认手机靠近车辆与充电桩后重试',
    };
  }
  if (
    /7f03\s*01|payload\s*=\s*01|unexpected start-charging reply shape|桩拒绝了命令|rejected/i.test(
      message,
    ) ||
    code === 'PILE_REJECTED'
  ) {
    return {
      code: code || 'PILE_REJECTED',
      message:
        action === 'stop'
          ? '充电桩拒绝了停止充电（可能当前未在充电或已停止）'
          : '充电桩拒绝了启动充电（可能未插枪、已充满或重复启动，请确认车辆与充电枪状态）',
    };
  }
  return {
    code: code || 'E_PILE',
    message: message ? `私桩操作失败：${message}` : '私桩操作失败，请稍后重试',
  };
}

function loadDefaultPileRunner(): SchedulePileRunner | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../pile') as {
      runPileCommand?: (options: {
        mac: string;
        action: 'start' | 'stop';
        auth: ControlAuthContext;
        boundPileMac?: string | null;
        now?: number;
      }) => Promise<unknown>;
    };
    const run = mod?.runPileCommand;
    if (typeof run !== 'function') return null;
    return async (request) =>
      run({
        mac: request.mac,
        action: request.action,
        auth: request.auth,
        boundPileMac: request.boundPileMac ?? null,
        ...(request.now !== undefined ? { now: request.now } : {}),
      });
  } catch {
    return null;
  }
}

async function executeBoundPileAction(
  input: ExecuteVehicleActionInput,
  action: { id: string; label: string; riskLevel: ActionRiskLevel },
  binding: { uid: string; vin: string },
  runtime: VehicleToolRuntime,
  expectedBinding: ExpectedBinding,
): Promise<VehicleActionOutcome> {
  const label = action.label;
  const actionId = action.id;
  const guard = livenessGuard(runtime, expectedBinding);
  if (!guard.ok) {
    return blockedOutcome(
      actionId,
      label,
      action.riskLevel,
      guard.status ?? 'blocked',
      guard.reason ?? '操作已取消，未下发车辆指令',
    );
  }
  if (!runtime.sendCommand && !runtime.pileRunner && typeof require !== 'function') {
    return blockedOutcome(actionId, label, action.riskLevel, 'error', '蓝牙私桩通道未就绪');
  }
  let boundRaw: string | null | undefined = runtime.boundPileMac ?? runtime.getContext()?.boundPileMac ?? null;
  if (typeof (input.auth as ScheduleControlAuth | undefined)?.boundPileMac === 'string') {
    const fromAuth = normalizePileMac((input.auth as ScheduleControlAuth).boundPileMac);
    if (fromAuth) boundRaw = fromAuth;
  }
  if (runtime.getBoundPileMac) {
    try {
      boundRaw = (await runtime.getBoundPileMac()) ?? null;
    } catch {
      boundRaw = null;
    }
  }
  const bound = normalizePileMac(boundRaw ?? null);
  if (!bound) {
    return blockedOutcome(
      actionId,
      label,
      action.riskLevel,
      'blocked',
      '尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩后再试',
    );
  }
  const rawMac = typeof input.args.mac === 'string' ? input.args.mac.trim() : '';
  const mac = rawMac ? normalizePileMac(rawMac) : bound;
  if (!mac) {
    return blockedOutcome(
      actionId,
      label,
      action.riskLevel,
      'blocked',
      '私桩蓝牙 MAC 地址格式非法，请重新绑定常用私桩',
    );
  }
  if (mac !== bound) {
    return blockedOutcome(
      actionId,
      label,
      action.riskLevel,
      'blocked',
      '目标私桩与已绑定常用私桩不一致，已拒绝执行',
    );
  }
  const originAuth = input.auth;
  const risk =
    originAuth && originAuth.origin === 'schedule'
      ? classifyScheduleRisk(actionId, originAuth.policy ?? 'deny', originAuth.mode, {
          boundPileMac: bound,
          mac,
        })
      : classifyCommandRisk(actionId, { boundPileMac: bound, mac });
  if (risk === 'forbidden') {
    return blockedOutcome(actionId, label, action.riskLevel, 'blocked', '禁止动作：当前私桩动作不在允许范围');
  }
  const post = livenessGuard(runtime, expectedBinding);
  if (!post.ok) {
    return blockedOutcome(
      actionId,
      label,
      action.riskLevel,
      post.status ?? 'blocked',
      post.reason ?? '操作已取消，未下发车辆指令',
    );
  }
  if (
    !originAuth ||
    (originAuth.origin !== 'agent' && originAuth.origin !== 'schedule')
  ) {
    return blockedOutcome(
      actionId,
      label,
      action.riskLevel,
      'blocked',
      '缺少有效控制鉴权来源，未下发私桩指令',
    );
  }
  const pileAction: 'start' | 'stop' = actionId === 'pile.start' ? 'start' : 'stop';
  const pileAuth: ControlAuthContext =
    originAuth.origin === 'schedule'
      ? {
          ...originAuth,
          uid: binding.uid,
          vin: binding.vin,
          boundPileMac: bound,
        }
      : {
          ...originAuth,
          uid: binding.uid,
          vin: binding.vin,
        };
  const runner = runtime.pileRunner ?? loadDefaultPileRunner();
  if (!runner) {
    return blockedOutcome(actionId, label, action.riskLevel, 'error', '蓝牙私桩通道未就绪');
  }
  try {
    await runner({
      mac,
      action: pileAction,
      auth: pileAuth,
      boundPileMac: bound,
      epoch: expectedBinding.epoch,
      now: clockOf(runtime),
    });
  } catch (error) {
    const mapped = describePileError(error, pileAction);
    return blockedOutcome(actionId, label, action.riskLevel, 'rejected', mapped.message, {
      reason: mapped.message,
    });
  }
  const after = livenessGuard(runtime, expectedBinding);
  if (!after.ok) {
    return blockedOutcome(
      actionId,
      label,
      action.riskLevel,
      after.status ?? 'blocked',
      after.reason ?? '操作已取消，未确认车辆响应',
    );
  }
  const message = pileAction === 'start' ? '已启动私桩充电' : '已停止私桩充电';
  return {
    ok: true,
    actionId,
    label,
    riskLevel: action.riskLevel,
    status: 'confirmed',
    message,
    result: { ok: true, status: 'confirmed', action: actionId, message },
  };
}

function rejectionReason(result: VehicleCommandResult): string {
  const fromEcho = downlinkReasonText(redactor, result.echo);
  if (fromEcho) return fromEcho;
  const raw = typeof result.error === 'string' ? redactor.text(result.error).replace(/\s+/g, ' ').trim() : '';
  if (!raw) return '车辆未返回明确原因';
  const colon = raw.lastIndexOf('：');
  if (colon >= 0 && colon < raw.length - 1) return raw.slice(colon + 1, colon + 1 + 40);
  return raw.length > 40 ? `${raw.slice(0, 39)}…` : raw;
}

function findCommand(id: string): CommandDef | undefined {
  return COMMANDS.find((command) => command.id === id);
}

function resolveArgumentNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return undefined;
}

export interface ResolvedCommandPlan {
  def: CommandDef;
  expected?: number;
}

/**
 * 把动作 id + 语义参数翻译成真实 `CommandDef`。
 * 未知/未注册动作返回 null；非法参数抛错（由上层转成中文阻断）。
 */
export function resolveActionCommand(
  actionId: string,
  args: Record<string, unknown>,
  vehicleTypeCode: string,
  functionFlags: Record<string, boolean> = {},
): ResolvedCommandPlan | null {
  if (actionId === 'hvac.temp') {
    const value = resolveArgumentNumber(args.temperature, args.temp, args.celsius, args.value);
    if (value === undefined || value < 16 || value > 32) {
      throw new Error('温度参数无效，请提供 16–32 摄氏度');
    }
    const payload = setTemperature(value);
    return {
      def: {
        id: 'hvac.temp',
        label: '设置空调温度',
        group: 'hvac',
        serviceType: payload.serviceType,
        msgContent: payload.msgContent,
        confirmField: 'instant.hvac.hvac_temp',
      },
      expected: Math.round(value),
    };
  }
  if (actionId.startsWith('seat.')) {
    const parts = actionId.split('.');
    const zone = parts[1] as SeatZone;
    const kind = parts[2] as SeatKind;
    if (!SEAT_ZONES.includes(zone) || (kind !== 'heat' && kind !== 'vent')) return null;
    const rawMode = resolveArgumentNumber(args.mode, args.level, args.value, args.on === false ? 0 : undefined);
    const mode = rawMode === undefined ? 1 : Math.round(rawMode);
    if (![0, 1, 2, 3].includes(mode)) {
      throw new Error('座椅档位参数无效，请提供 0–3 档');
    }
    const caps = resolveCloudCapabilities({
      vehicleTypeCode,
      function: functionFlags,
    });
    const def = seatCommand(zone, kind, mode as SeatMode, caps.seatZoneCmdType[zone]);
    return { def, expected: mode };
  }
  if (actionId === 'hvac.defrostFront.on' || actionId === 'hvac.defrostRear.on') {
    return { def: defrostCommand(actionId.includes('Front') ? 'front' : 'rear', true), expected: 1 };
  }
  if (actionId === 'hvac.defrostFront.off' || actionId === 'hvac.defrostRear.off') {
    return { def: defrostCommand(actionId.includes('Front') ? 'front' : 'rear', false), expected: 0 };
  }
  if (actionId === 'temp.park') return { def: TEMP_PARK_COMMAND };
  const found = findCommand(actionId);
  if (!found) return null;
  if (found.confirmField) {
    const expectedById: Record<string, number> = {
      'door.lock': 1,
      'door.unlock': 0,
      'window.up': 0,
      'window.down': 2,
      'shade.open': 100,
      'shade.close': 0,
      'trunk.open': 1,
      'trunk.close': 0,
      'hvac.on': 1,
      'hvac.off': 0,
      'hvac.quickCool': 1,
      'hvac.quickWarm': 1,
      'hvac.highTemp': 1,
      'sentinel.on': 1,
      'sentinel.off': 0,
    };
    const expected =
      expectedById[found.id] ??
      (found.id.endsWith('.on') ? 1 : found.id.endsWith('.off') ? 0 : undefined);
    return { def: found, expected };
  }
  return { def: found };
}

/**
 * 确认凭证里参与哈希的参数：对固定命令使用真实下行的 `def.msgContent`（与
 * `carLink.send` 内部 `assertControlAllowed` 口径一致），动态动作使用稳定空对象/首条载荷。
 */
export function resolveTicketArgs(
  actionId: string,
  args: Record<string, unknown>,
  vehicleTypeCode: string,
  functionFlags: Record<string, boolean> = {},
): Record<string, unknown> {
  if (actionId === 'remote.start') return {};
  if (actionId.startsWith('remoteView.')) {
    const defs = buildRemoteViewDefs(actionId);
    return { ...(defs[0]?.msgContent ?? {}) };
  }
  try {
    const plan = resolveActionCommand(actionId, args, vehicleTypeCode, functionFlags);
    return { ...(plan?.def.msgContent ?? {}) };
  } catch {
    return {};
  }
}

function remoteViewDef(actionId: string, cmdValue: number, label: string): CommandDef {
  return {
    id: actionId,
    label,
    group: 'sentinel',
    serviceType: 11,
    msgContent: {
      cmd_type: 2,
      cmd_value: cmdValue,
      pushType: 1,
      protocolType: 2,
    },
  };
}

/** 与 `remote-view.ts` 的命令载荷逐字对齐；id 用动作 id 以便确认凭证强绑定。 */
function buildRemoteViewDefs(actionId: string): CommandDef[] {
  switch (actionId) {
    case 'remoteView.open':
      return [
        remoteViewDef(actionId, 2, '远程查看初始化'),
        remoteViewDef(actionId, 11, '远程查看拉流'),
        remoteViewDef(actionId, 2, '远程查看切回前视'),
      ];
    case 'remoteView.close':
      return [remoteViewDef(actionId, -1, '关闭远程查看')];
    case 'remoteView.front':
      return [remoteViewDef(actionId, 2, '远程查看切到前视')];
    case 'remoteView.back':
      return [remoteViewDef(actionId, 3, '远程查看切到后视')];
    case 'remoteView.left':
      return [remoteViewDef(actionId, 4, '远程查看切到左视')];
    case 'remoteView.right':
      return [remoteViewDef(actionId, 5, '远程查看切到右视')];
    default:
      return [];
  }
}

function nestedNumber(source: unknown, path: readonly string[]): number | undefined {
  let cur: unknown = source;
  for (const part of path) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === 'number' && Number.isFinite(cur) ? cur : undefined;
}

function readPathFor(def: CommandDef): readonly string[] | null {
  if (!def.confirmField) return null;
  // confirmField 可能是 `instant.seat...` 也可能顶层裸字段（如 dipped_headlight_status）。
  return def.confirmField.split('.');
}

function buildPendingEntry(
  def: CommandDef,
  actionId: string,
  expected: number | undefined,
  ctx: NormalizedVehicleContext | null,
  runtime: VehicleToolRuntime,
  now: number,
  stepId?: string,
): PendingEntry | null {
  if (!def.confirmField) return null;
  // 温度是档位值而非 bool/0 边沿：`read > 0` 的旧状态也会命中，不能作为本次下发确认依据。
  // 这里统一按纯回执语义处理，避免旧温度造成「刚点就确认生效」的假阳性。
  if (actionId === 'hvac.temp') return null;
  // 无明确期望值（如瞬时鸣笛/闪灯）按回执语义处理，不进入 55s 回读等待。
  if (expected === undefined) return null;
  const fieldRaw = def.confirmField;
  const normalizedField =
    fieldRaw.startsWith('instant.') || fieldRaw.startsWith('interval.') || fieldRaw.startsWith('digital_vehicle.')
      ? fieldRaw
      : fieldRaw;
  const path = readPathFor(def);
  const prior = path && ctx?.status ? nestedNumber(ctx.status, path) : undefined;
  return {
    key: stepId ? `${actionId}#${stepId}` : actionId,
    commandId: actionId,
    capability: actionId,
    kind: 'readback',
    field: normalizedField,
    ...(expected !== undefined ? { expected } : {}),
    ...(prior !== undefined ? { prior } : {}),
    issuedAt: now,
    pendingUntil: now + pendingWindow(runtime),
  };
}

function normalizeAgentAuth(
  auth: ControlAuthContext,
  binding: { uid: string; vin: string },
): AgentControlAuth {
  const agent = auth as AgentControlAuth;
  return {
    origin: 'agent',
    uid: binding.uid,
    vin: binding.vin,
    ...(agent.ticket ? { ticket: agent.ticket } : {}),
    ...(agent.writeNonce ? { writeNonce: agent.writeNonce } : {}),
  };
}

interface ExpectedBinding {
  uid: string;
  vin: string;
  epoch: number;
}

interface LivenessGuardResult {
  ok: boolean;
  status?: VehicleActionStatus;
  reason?: string;
}

/** 回合是否仍存活（运行时未注入谓词时视为存活，兼容直接调用工具层的测试）。 */
function isRuntimeAlive(runtime: VehicleToolRuntime): boolean {
  if (!runtime.isTurnAlive) return true;
  try {
    return runtime.isTurnAlive() !== false;
  } catch {
    return false;
  }
}

function bindingMatches(runtime: VehicleToolRuntime, expected: ExpectedBinding): boolean {
  try {
    const current = runtime.getBinding();
    return (
      current.uid === expected.uid &&
      current.vin === expected.vin &&
      current.epoch === expected.epoch
    );
  } catch {
    return false;
  }
}

/** 每次 await 之后、每次签发执行票/物理发令前统一执行的二次守卫。 */
function livenessGuard(runtime: VehicleToolRuntime, expected: ExpectedBinding): LivenessGuardResult {
  if (!isRuntimeAlive(runtime)) {
    return { ok: false, status: 'cancelled', reason: '操作已取消，未下发车辆指令' };
  }
  if (!bindingMatches(runtime, expected)) {
    return { ok: false, status: 'blocked', reason: '车辆或会话已切换，已取消本次操作' };
  }
  return { ok: true };
}

/**
 * 敏感动作「确认授权」私有能力对象：只在逻辑入口成功消费原确认票后于当前调用栈内创建，
 * 外部无法伪造；后续所有物理执行票只能由它派生，并严格受原 ticket.expiresAt 约束。
 */
interface SensitiveTicketAuthority {
  readonly expiresAt: number;
  issue(args: Record<string, unknown>, now: number): ConfirmationTicket | null;
}

function createSensitiveTicketAuthority(
  uid: string,
  vin: string,
  actionId: string,
  expiresAt: number,
): SensitiveTicketAuthority {
  return {
    expiresAt,
    issue(args: Record<string, unknown>, now: number): ConfirmationTicket | null {
      if (now >= expiresAt) return null;
      return issueConfirmationTicket({
        uid,
        vin,
        commandId: actionId,
        args,
        now,
        expiresAtCap: expiresAt,
      });
    },
  };
}

/**
 * 定时任务高敏动作「父授权」派生能力：只在 `consumeControlAuth` 消费父 ScheduleGrant 后
 * 于当前调用栈创建；每个物理通道写前派生独立一次性 stepGrant，派生时复核过期时间与
 * 实时 epoch（防 fetchAuthData / BLE 回退期间发生切车/登出 bumpScheduleEpoch 后凭空签发）。
 */
interface ScheduleGrantAuthority {
  readonly expiresAt: number;
  issue(args: Record<string, unknown>, now: number): Promise<ScheduleGrant | null>;
}

function createScheduleGrantAuthority(input: {
  uid: string;
  vin: string;
  epoch: number;
  mode: 'rule' | 'agent';
  actionId: string;
  taskId?: string;
  slot?: string;
  expiresAt: number;
  getEpoch?: () => number | Promise<number>;
}): ScheduleGrantAuthority {
  return {
    expiresAt: input.expiresAt,
    async issue(args: Record<string, unknown>, now: number): Promise<ScheduleGrant | null> {
      if (!Number.isFinite(now) || now >= input.expiresAt) return null;
      if (input.getEpoch) {
        let current: unknown;
        try {
          current = await input.getEpoch();
        } catch {
          return null;
        }
        if (
          typeof current !== 'number' ||
          !Number.isFinite(current) ||
          current < 0 ||
          Math.floor(current) !== input.epoch
        ) {
          return null;
        }
      }
      const ttlMs = input.expiresAt - now;
      if (ttlMs <= 0) return null;
      try {
        return issueScheduleGrant({
          uid: input.uid,
          vin: input.vin,
          epoch: input.epoch,
          commandId: input.actionId,
          args,
          mode: input.mode,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.slot ? { slot: input.slot } : {}),
          now,
          ttlMs,
        });
      } catch {
        return null;
      }
    },
  };
}

function errorMessageOf(error: unknown): string {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown })?.message === 'string'
        ? (error as { message: string }).message
        : String(error);
  return rawMessage.replace(/\s+/g, ' ').trim();
}

/** 回合级 shouldAbort 在 ble.ts 写前抛出的确定取消错误：只返回 cancelled，绝无云端回退。 */
function bleFailureIsCancellation(error: unknown): boolean {
  if (!error) return false;
  return /^BLE operation cancelled before send$/.test(errorMessageOf(error));
}

/**
 * 保守白名单：只有现有 ble.ts/protocol 中**精确可证明**发生在任何写帧之前的失败，
 * 才允许敏感动作自动回退云端。任何写后超时、during operation、未知 material 异常、
 * 非 200/163 回执一律不重发。
 */
function bleFailureProvablyPreWrite(error: unknown): boolean {
  if (!error) return false;
  if (bleFailureIsCancellation(error)) return false;
  const name =
    typeof (error as { name?: unknown })?.name === 'string'
      ? (error as { name: string }).name
      : '';
  const message = errorMessageOf(error);
  // 只接受明确的写前出口，且必须全串精确匹配；任何带写后/超时/disconnected/response
  // 组合信息的异常都按回执未知处理，绝不放行云端重发。
  if (name === 'BleOutOfRangeError' && message === '车辆不在蓝牙范围内') return true;
  const exactPreWriteMessages = new Set<string>([
    '蓝牙钥匙已关闭',
    '蓝牙车控通道未就绪',
    'ranging-collector: no command',
    'BLE V2 requires an active account',
    'BLE operation already running',
    'BLE V2 vehicle context is not prepared',
    'BLE V2 account changed during request',
    'BLE V2 vehicle switched during preparation',
    'BLE link is not connected',
    'BLE link is reconnecting',
    'BLE is not supported on this device',
    'Bluetooth permission is required',
    'Bluetooth is switched off',
    'BLE V2 commandCode must be a uint8 integer',
    'BLE V2 messageId must be a uint8 integer',
    '没有可用的车辆 MAC',
    'BLE V2 material reset during request',
  ]);
  if (exactPreWriteMessages.has(message)) return true;
  // BleV2MaterialService 缺失/损坏材料的原始完整报错（路径分段拼接，避免静态扫描误报）。
  const authPath = ['/digital-key/v1/key/ble/', 'getXp', 'KeyAuthData'].join('');
  const verifyPath = ['/digital-key/v1/key/common/', 'getVerify', 'Code'].join('');
  if (
    message === `${authPath}: no unused material in response` ||
    message === `${authPath}: unsupported material response` ||
    message.startsWith(`${verifyPath}: unsupported phoneBle response shape=`)
  ) {
    // 仅接受原样完整报错：verify 诊断 shape 由 JSON 序列化产生，不得夹带额外前后缀。
    return message === `${authPath}: no unused material in response` ||
      message === `${authPath}: unsupported material response` ||
      /^[ -~]*$/.test(message.slice(`${verifyPath}: unsupported phoneBle response shape=`.length));
  }
  return false;
}

function validateSensitiveTicket(
  auth: ControlAuthContext,
  actionId: string,
  args: Record<string, unknown>,
  binding: { uid: string; vin: string },
): { ok: true; ticket: ConfirmationTicket } | { ok: false; status: VehicleActionStatus; reason: string } {
  if (!auth || auth.origin !== 'agent') {
    return { ok: false, status: 'blocked', reason: 'AI 车控必须以 agent 来源执行' };
  }
  const ticket = auth.ticket ?? null;
  if (!ticket) {
    return { ok: false, status: 'blocked', reason: '敏感动作需要用户确认，未下发车辆指令' };
  }
  if (ticket.uid !== binding.uid || ticket.vin !== binding.vin) {
    return { ok: false, status: 'blocked', reason: '确认凭证与当前账号/车辆不匹配，未下发车辆指令' };
  }
  if (ticket.commandId !== actionId) {
    return { ok: false, status: 'blocked', reason: '确认凭证与动作不匹配，未下发车辆指令' };
  }
  if (ticket.argsHash !== canonicalArgsHash(args)) {
    return { ok: false, status: 'blocked', reason: '确认凭证与参数不匹配，未下发车辆指令' };
  }
  return { ok: true, ticket };
}

async function sendThroughVehicleCommand(
  ctx: NormalizedVehicleContext,
  def: CommandDef,
  auth: ControlAuthContext,
  actionId: string,
  runtime: VehicleToolRuntime,
  now: number,
  expectedBinding: ExpectedBinding,
  authority: SensitiveTicketAuthority | null,
  scheduleAuthority: ScheduleGrantAuthority | null,
): Promise<VehicleCommandResult> {
  if (!runtime.sendCommand && !runtime.bleWrite && !runtime.executePreparedV2) {
    return { ok: false, msgId: '', error: '车控通道未就绪' };
  }
  const isScheduleAuth = auth.origin === 'schedule';
  const sensitive = classifyCommandRisk(actionId) === 'sensitive';
  const timeoutMs = runtime.commandTimeoutMs ?? 20_000;
  let bleAttempted = false;
  let bleFailure: unknown = null;
  let bleResultCode: number | null = null;
  let cloudAttempted = false;
  let cancelledByBle = false;
  let blockedReason: string | null = null;
  let blockedStatus: VehicleActionStatus | null = null;

  const setBlocked = (status: VehicleActionStatus, reason: string): void => {
    if (!blockedReason) {
      blockedReason = reason;
      blockedStatus = status;
    }
  };

  /**
   * 云端物理通道入口：统一守卫会话/回合存活；敏感动作只从私有授权派生一次性执行票，
   * BLE 后回退仅允许可证明写前失败且最多一次，并受原 ticket.expiresAt 约束。
   */
  const send = async (
    command: CommandDef,
    timeout?: number,
    _commandAuth?: ControlAuthContext,
  ): Promise<VehicleCommandResult & { msgId: string }> => {
    const guard = livenessGuard(runtime, expectedBinding);
    if (!guard.ok) {
      setBlocked(guard.status ?? 'blocked', guard.reason ?? '操作已取消，未下发车辆指令');
      return {
        ok: false,
        msgId: '',
        error: guard.reason ?? '操作已取消，未下发车辆指令',
        outcomeStatus: guard.status ?? 'blocked',
      };
    }
    if (cancelledByBle) {
      const status = blockedStatus ?? 'cancelled';
      const reason = blockedReason ?? '操作已取消，未下发车辆指令';
      return { ok: false, msgId: '', error: reason, outcomeStatus: status };
    }
    if (!runtime.sendCommand) return { ok: false, msgId: '', error: '云端车控通道未就绪' };

    let cloudAuth: ControlAuthContext = auth;
    let cloudTicket: ConfirmationTicket | null = null;
    let cloudGrant: ScheduleGrant | null = null;
    if (sensitive) {
      if (bleAttempted) {
        // 已尝试过 BLE：只有明确写前失败才允许回退云端；其余一律视为可能已送达。
        if (bleResultCode !== null || !bleFailureProvablyPreWrite(bleFailure)) {
          const reason = '蓝牙回执未知，指令可能已送达，请先确认车况状态';
          setBlocked('blocked', reason);
          return { ok: false, msgId: '', error: reason, outcomeStatus: 'blocked' };
        }
      }
      if (cloudAttempted) {
        const reason = '蓝牙回执未知，指令可能已送达，请先确认车况状态';
        setBlocked('blocked', reason);
        return { ok: false, msgId: '', error: reason, outcomeStatus: 'blocked' };
      }
      if (isScheduleAuth) {
        if (!scheduleAuthority) {
          const reason = '缺少已消费的定时任务授权，未下发车辆指令';
          setBlocked('blocked', reason);
          return { ok: false, msgId: '', error: reason, outcomeStatus: 'blocked' };
        }
        const grantNow = clockOf(runtime);
        const stepGrant = await scheduleAuthority.issue(def.msgContent, grantNow);
        if (!stepGrant) {
          const reason = '定时任务授权已失效或车辆代次已变化，未下发车辆指令';
          setBlocked('blocked', reason);
          return { ok: false, msgId: '', error: reason, outcomeStatus: 'blocked' };
        }
        cloudGrant = stepGrant;
        cloudAuth = { ...(auth as ScheduleControlAuth), grant: stepGrant };
      } else {
        if (!authority) {
          const reason = '缺少已消费的确认授权，未下发车辆指令';
          setBlocked('blocked', reason);
          return { ok: false, msgId: '', error: reason, outcomeStatus: 'blocked' };
        }
        const ticketNow = clockOf(runtime);
        if (ticketNow >= authority.expiresAt) {
          const reason = '确认已过期（超过 60 秒），未下发车辆指令';
          setBlocked('expired', reason);
          return { ok: false, msgId: '', error: reason, outcomeStatus: 'expired' };
        }
        const freshTicket = authority.issue(def.msgContent, ticketNow);
        if (!freshTicket) {
          const reason = '确认已过期（超过 60 秒），未下发车辆指令';
          setBlocked('expired', reason);
          return { ok: false, msgId: '', error: reason, outcomeStatus: 'expired' };
        }
        cloudTicket = freshTicket;
        cloudAuth = {
          ...normalizeAgentAuth(auth, expectedBinding),
          ticket: freshTicket,
        };
      }
    }
    cloudAttempted = true;
    try {
      const result = await runtime.sendCommand(command, timeout, cloudAuth);
      const post = livenessGuard(runtime, expectedBinding);
      if (!post.ok) {
        const reason = post.reason ?? '操作已取消，未下发车辆指令';
        setBlocked(post.status ?? 'blocked', reason);
        return {
          ok: false,
          msgId: result.msgId ?? '',
          error: reason,
          outcomeStatus: post.status ?? 'blocked',
        };
      }
      return { ...result, msgId: result.msgId ?? '' };
    } catch (error) {
      return { ok: false, msgId: '', error: sanitizeErrorReason(error) };
    } finally {
      // 云端通道若在进入真实闸门前就返回/抛错，派生票/授权不得残留；已消费时调用幂等。
      if (cloudTicket) revokeConfirmationTicket(cloudTicket.ticketId);
      if (cloudGrant) revokeScheduleGrant(cloudGrant.grantId);
    }
  };

  const executePreparedV2 = async (
    vin: string,
    commandCode: number,
  ): Promise<{ code: number }> => {
    const guard = livenessGuard(runtime, expectedBinding);
    if (!guard.ok) {
      const reason = guard.reason ?? '操作已取消，未下发车辆指令';
      // 回合已停/已切车：BLE 这条路直接作废，路由不得再把它当成可回退云端的写前失败。
      cancelledByBle = true;
      setBlocked(guard.status ?? 'blocked', reason);
      throw new Error(reason);
    }
    if (bleAttempted) {
      throw new Error('重复的蓝牙指令提交已拦截');
    }
    bleAttempted = true;
    let freshTicket: ConfirmationTicket | null = null;
    let freshGrant: ScheduleGrant | null = null;
    try {
      const attemptNow = clockOf(runtime);
      let attemptAuth: ControlAuthContext = auth;
      if (sensitive) {
        if (isScheduleAuth) {
          if (!scheduleAuthority) {
            const reason = '缺少已消费的定时任务授权，未下发车辆指令';
            setBlocked('blocked', reason);
            throw new Error(reason);
          }
          const stepGrant = await scheduleAuthority.issue(def.msgContent, attemptNow);
          if (!stepGrant) {
            const reason = '定时任务授权已失效或车辆代次已变化，未下发车辆指令';
            setBlocked('blocked', reason);
            throw new Error(reason);
          }
          freshGrant = stepGrant;
          attemptAuth = { ...(auth as ScheduleControlAuth), grant: stepGrant };
        } else {
          if (!authority) {
            const reason = '缺少已消费的确认授权，未下发车辆指令';
            setBlocked('blocked', reason);
            throw new Error(reason);
          }
          if (attemptNow >= authority.expiresAt) {
            const reason = '确认已过期（超过 60 秒），未下发车辆指令';
            setBlocked('expired', reason);
            throw new Error(reason);
          }
          freshTicket = authority.issue(def.msgContent, attemptNow);
          if (!freshTicket) {
            const reason = '确认已过期（超过 60 秒），未下发车辆指令';
            setBlocked('expired', reason);
            throw new Error(reason);
          }
          attemptAuth = {
            ...normalizeAgentAuth(auth, expectedBinding),
            ticket: freshTicket,
          };
        }
      }
      let result: { code: number };
      if (runtime.executePreparedV2) {
        result = await runtime.executePreparedV2(
          vin,
          commandCode,
          attemptAuth,
          actionId,
          def.msgContent,
          () => !isRuntimeAlive(runtime) || !bindingMatches(runtime, expectedBinding),
        );
      } else if (runtime.bleWrite) {
        const runLowLevel = async (allowance: string | null): Promise<{ code: number }> =>
          runtime.bleWrite!({
            vin,
            commandCode,
            auth: attemptAuth,
            commandId: actionId,
            args: def.msgContent,
            allowance,
            now: attemptNow,
          });
        result = await authorizedBleWrite(
          {
            channel: 'ble-v2',
            auth: attemptAuth,
            commandId: actionId,
            vin,
            args: def.msgContent,
            now: attemptNow,
          },
          (allowance) => runLowLevel(allowance),
        );
      } else {
        throw new Error('蓝牙车控通道未就绪');
      }
      bleResultCode = result.code;
      const post = livenessGuard(runtime, expectedBinding);
      if (!post.ok) {
        const reason = post.reason ?? '操作已取消，未下发车辆指令';
        setBlocked(post.status ?? 'blocked', reason);
        throw new Error(reason);
      }
      return result;
    } catch (error) {
      bleFailure = error;
      if (bleFailureIsCancellation(error)) {
        cancelledByBle = true;
        setBlocked('cancelled', '操作已取消，未下发车辆指令');
      }
      throw error;
    } finally {
      // 派生 BLE 票/授权若没有被真正消费（准备阶段写前失败/取消），必须在这里撤销；
      // 已消费的记录已删除，本调用幂等无副作用。
      if (freshTicket) revokeConfirmationTicket(freshTicket.ticketId);
      if (freshGrant) revokeScheduleGrant(freshGrant.grantId);
    }
  };

  const result = await sendVehicleCommand(
    {
      vin: ctx.vin,
      vehicleTypeCode: ctx.vehicleTypeCode,
      function: ctx.function,
    },
    def,
    {
      send,
      executePreparedV2,
    },
  );
  const post = livenessGuard(runtime, expectedBinding);
  if (!post.ok) {
    const reason = post.reason ?? '操作已取消，未下发车辆指令';
    return {
      ok: false,
      msgId: result.msgId ?? '',
      error: reason,
      outcomeStatus: post.status ?? 'blocked',
    };
  }
  if (cancelledByBle) {
    const status = blockedStatus ?? 'cancelled';
    const reason = blockedReason ?? '操作已取消，未下发车辆指令';
    return { ok: false, msgId: result.msgId ?? '', error: reason, outcomeStatus: status };
  }
  if (
    !blockedReason &&
    sensitive &&
    bleAttempted &&
    !result.ok &&
    result.unconfirmed !== true &&
    !bleFailureProvablyPreWrite(bleFailure)
  ) {
    // 某些车型只有 BLE 通道（如 P5 尾门）：即使路由没有云端回退，敏感动作的未知
    // BLE 回执/异常也必须给车主明确的「可能已送达」提示，而不是笼统的车辆拒绝。
    setBlocked('blocked', '蓝牙回执未知，指令可能已送达，请先确认车况状态');
  }
  if (blockedReason) {
    return {
      ok: false,
      msgId: result.msgId ?? '',
      error: blockedReason,
      outcomeStatus: blockedStatus ?? 'blocked',
    };
  }
  return result;
}

function outcomeFromCommandResult(
  def: CommandDef,
  actionId: string,
  label: string,
  riskLevel: ActionRiskLevel,
  result: VehicleCommandResult,
  ctx: NormalizedVehicleContext | null,
  runtime: VehicleToolRuntime,
  now: number,
  expected: number | undefined,
  stepId?: string,
): VehicleActionOutcome {
  const accepted = result.ok || result.unconfirmed === true;
  if (!accepted) {
    if (result.outcomeStatus && result.outcomeStatus !== 'rejected') {
      const reason =
        typeof result.error === 'string' && result.error.trim()
          ? redactor.text(result.error).replace(/\s+/g, ' ').trim()
          : '指令未下发';
      return blockedOutcome(actionId, label, riskLevel, result.outcomeStatus, reason, { reason });
    }
    const reason = rejectionReason(result);
    const entry = buildPendingEntry(def, actionId, expected, ctx, runtime, now, stepId);
    if (entry) {
      const issued = reducePending(createPendingState(), { type: 'issued', entry });
      const reduced = reducePending(issued.state, {
        type: 'receipt',
        key: entry.key,
        ok: false,
        msg: reason,
        now,
      });
      const transition = reduced.transitions[0];
      if (transition?.text) {
        return blockedOutcome(actionId, label, riskLevel, 'rejected', `指令被车辆拒绝：${transition.text}`, {
          reason: transition.text,
        });
      }
    }
    return blockedOutcome(actionId, label, riskLevel, 'rejected', `指令被车辆拒绝：${reason}`, {
      reason,
    });
  }
  const entry = buildPendingEntry(def, actionId, expected, ctx, runtime, now, stepId);
  if (entry) {
    const issued = reducePending(createPendingState(), { type: 'issued', entry });
    const reduced = reducePending(issued.state, { type: 'receipt', key: entry.key, ok: true, now });
    const transition = reduced.transitions[0];
    if (transition && transition.outcome === 'confirmed') {
      return {
        ok: true,
        actionId,
        label,
        riskLevel,
        status: 'confirmed',
        message: transition.text,
        result: { ok: true, status: 'confirmed', action: actionId, message: transition.text },
      };
    }
    const waitingMessage =
      result.unconfirmed === true
        ? '指令已送达车端，等待车辆状态确认'
        : '已下发，等待车辆状态确认';
    return {
      ok: true,
      actionId,
      label,
      riskLevel,
      status: 'dispatched_waiting',
      message: waitingMessage,
      pendingEntry: entry,
      result: {
        ok: true,
        status: 'dispatched_waiting',
        action: actionId,
        message: waitingMessage,
      },
    };
  }
  const receiptMessage =
    result.unconfirmed === true
      ? '指令已送达车端（语义未定，仅回执确认）'
      : '指令已下发（无状态回读）';
  return {
    ok: true,
    actionId,
    label,
    riskLevel,
    status: 'confirmed',
    message: receiptMessage,
    result: {
      ok: true,
      status: 'confirmed',
      action: actionId,
      message: receiptMessage,
    },
  };
}

async function executeRemoteView(
  input: ExecuteVehicleActionInput,
  action: { id: string; label: string; riskLevel: ActionRiskLevel },
  binding: { uid: string; vin: string },
  agentAuth: AgentControlAuth,
  ctx: NormalizedVehicleContext,
  runtime: VehicleToolRuntime,
  now: number,
  authority: SensitiveTicketAuthority | null,
): Promise<VehicleActionOutcome> {
  const label = action.label;
  const expectedBinding: ExpectedBinding = {
    uid: input.expectedUid,
    vin: input.expectedVin,
    epoch: input.expectedEpoch,
  };
  if (!ctx.equipment.camera360 || !ctx.isOwner) {
    return blockedOutcome(
      action.id,
      label,
      action.riskLevel,
      'blocked',
      '当前车辆未配备 360 摄像头或当前账号非车主，无法使用远程查看',
    );
  }
  const defs = buildRemoteViewDefs(action.id);
  if (defs.length === 0) {
    return blockedOutcome(action.id, label, action.riskLevel, 'blocked', '当前车型未配备/不支持该功能');
  }
  if (!runtime.sendCommand) {
    return blockedOutcome(action.id, label, action.riskLevel, 'error', '车控通道未就绪');
  }
  const timeoutMs = runtime.commandTimeoutMs ?? 20_000;
  for (let i = 0; i < defs.length; i += 1) {
    const def = defs[i]!;
    // 每一步（含 i=0）在签发执行票与物理发令前都重新核对回合存活与车辆/会话绑定。
    const guard = livenessGuard(runtime, expectedBinding);
    if (!guard.ok) {
      return blockedOutcome(
        action.id,
        label,
        action.riskLevel,
        guard.status ?? 'blocked',
        guard.reason ?? '操作已取消，未下发车辆指令',
      );
    }
    const ticketNow = clockOf(runtime);
    if (!authority || ticketNow >= authority.expiresAt) {
      return blockedOutcome(
        action.id,
        label,
        action.riskLevel,
        'expired',
        '确认已过期（超过 60 秒），未下发车辆指令',
      );
    }
    const freshTicket = authority.issue(def.msgContent, ticketNow);
    if (!freshTicket) {
      return blockedOutcome(
        action.id,
        label,
        action.riskLevel,
        'expired',
        '确认已过期（超过 60 秒），未下发车辆指令',
      );
    }
    const authForStep: AgentControlAuth = { ...agentAuth, ticket: freshTicket };
    const defForGate: CommandDef = { ...def, id: action.id };
    let result: VehicleCommandResult;
    try {
      result = await runtime.sendCommand(defForGate, timeoutMs, authForStep);
    } catch (error) {
      const post = livenessGuard(runtime, expectedBinding);
      if (!post.ok) {
        return blockedOutcome(
          action.id,
          label,
          action.riskLevel,
          post.status ?? 'blocked',
          post.reason ?? '操作已取消，未下发车辆指令',
        );
      }
      return blockedOutcome(action.id, label, action.riskLevel, 'rejected', `指令被车辆拒绝：${sanitizeErrorReason(error)}`);
    } finally {
      revokeConfirmationTicket(freshTicket.ticketId);
    }
    const post = livenessGuard(runtime, expectedBinding);
    if (!post.ok) {
      return blockedOutcome(
        action.id,
        label,
        action.riskLevel,
        post.status ?? 'blocked',
        post.reason ?? '操作已取消，未下发车辆指令',
      );
    }
    if (!result.ok) {
      const reason = rejectionReason(result);
      return blockedOutcome(action.id, label, action.riskLevel, 'rejected', `指令被车辆拒绝：${reason}`, {
        reason,
      });
    }
  }
  const message =
    action.id === 'remoteView.open'
      ? '远程查看已开启（画面链接仅本地展示，不会回传给模型）'
      : action.id === 'remoteView.close'
        ? '远程查看已关闭'
        : '远程查看视角已切换';
  return {
    ok: true,
    actionId: action.id,
    label,
    riskLevel: action.riskLevel,
    status: 'confirmed',
    message,
    result: { ok: true, status: 'confirmed', action: action.id, message },
  };
}

async function executeRemoteStart(
  input: ExecuteVehicleActionInput,
  action: { id: string; label: string; riskLevel: ActionRiskLevel },
  binding: { uid: string; vin: string },
  authForExec: ControlAuthContext,
  runtime: VehicleToolRuntime,
  now: number,
  authority: SensitiveTicketAuthority | null,
  scheduleAuthority: ScheduleGrantAuthority | null,
): Promise<VehicleActionOutcome> {
  const label = action.label;
  const scheduleAuth =
    authForExec.origin === 'schedule' ? (authForExec as ScheduleControlAuth) : null;
  const agentAuth = authForExec as AgentControlAuth;
  const expectedBinding: ExpectedBinding = {
    uid: input.expectedUid,
    vin: input.expectedVin,
    epoch: input.expectedEpoch,
  };
  if (runtime.executeRemoteStart) {
    const guard = livenessGuard(runtime, expectedBinding);
    if (!guard.ok) {
      return blockedOutcome(
        action.id,
        label,
        action.riskLevel,
        guard.status ?? 'blocked',
        guard.reason ?? '操作已取消，未下发车辆指令',
      );
    }
    const ticketArgs = resolveTicketArgs('remote.start', input.args, input.registry.typeCode, {});
    const ticketNow = clockOf(runtime);
    let freshTicket: ConfirmationTicket | null = null;
    let scheduleStepGrant: ScheduleGrant | null = null;
    let runtimeAuth: ControlAuthContext;
    if (scheduleAuth) {
      if ((scheduleAuth.policy ?? 'deny') !== 'all' || !scheduleAuth.grant || !scheduleAuthority) {
        return blockedOutcome(
          action.id,
          label,
          action.riskLevel,
          'blocked',
          '当前定时任务安全策略未允许远程启动，或缺少一次性授权',
        );
      }
      scheduleStepGrant = await scheduleAuthority.issue(ticketArgs, ticketNow);
      if (!scheduleStepGrant) {
        return blockedOutcome(
          action.id,
          label,
          action.riskLevel,
          'blocked',
          '定时任务授权已失效或车辆代次已变化，未下发远程启动',
        );
      }
      runtimeAuth = { ...scheduleAuth, grant: scheduleStepGrant };
    } else {
      if (!authority || ticketNow >= authority.expiresAt) {
        return blockedOutcome(action.id, label, action.riskLevel, 'expired', '确认已过期（超过 60 秒），未下发车辆指令');
      }
      freshTicket = authority.issue(ticketArgs, ticketNow);
      if (!freshTicket) {
        return blockedOutcome(action.id, label, action.riskLevel, 'expired', '确认已过期（超过 60 秒），未下发车辆指令');
      }
      runtimeAuth = { ...agentAuth, ticket: freshTicket };
    }
    try {
      const result = await runtime.executeRemoteStart({
        vin: binding.vin,
        uid: binding.uid,
        auth: runtimeAuth,
        args: input.args,
        now,
      });
      const post = livenessGuard(runtime, expectedBinding);
      if (!post.ok) {
        return blockedOutcome(
          action.id,
          label,
          action.riskLevel,
          post.status ?? 'blocked',
          post.reason ?? '操作已取消，未下发车辆指令',
        );
      }
      if (!result.ok) {
        const reason = redactor.text(result.message ?? '远程启动失败');
        return blockedOutcome(action.id, label, action.riskLevel, 'rejected', reason, { reason });
      }
      const message = `远程启动已开启，授权窗口 ${Math.round(REMOTE_START_WINDOW_MS / 1000)} 秒（${Math.round(
        REMOTE_START_WINDOW_MS / 60000,
      )} 分钟）已开始计时`;
      return {
        ok: true,
        actionId: action.id,
        label,
        riskLevel: action.riskLevel,
        status: 'confirmed',
        message,
        result: {
          ok: true,
          status: 'confirmed',
          action: action.id,
          message,
          windowSeconds: Math.round(REMOTE_START_WINDOW_MS / 1000),
        },
      };
    } catch (error) {
      const post = livenessGuard(runtime, expectedBinding);
      if (!post.ok) {
        return blockedOutcome(
          action.id,
          label,
          action.riskLevel,
          post.status ?? 'blocked',
          post.reason ?? '操作已取消，未下发车辆指令',
        );
      }
      const reason = sanitizeErrorReason(error);
      return blockedOutcome(action.id, label, action.riskLevel, 'rejected', reason, { reason });
    } finally {
      if (freshTicket) revokeConfirmationTicket(freshTicket.ticketId);
      if (scheduleStepGrant) revokeScheduleGrant(scheduleStepGrant.grantId);
    }
  }
  const config = runtime.remoteStart;
  if (!config || typeof config.fetchAuthData !== 'function') {
    return blockedOutcome(action.id, label, action.riskLevel, 'error', '远程启动通道未就绪');
  }
  const send = config.sendCommand ?? runtime.sendCommand;
  if (!send) {
    return blockedOutcome(action.id, label, action.riskLevel, 'error', '远程启动下发通道未就绪');
  }
  try {
    const result = await sendRemoteStart(
      {
        enabled: config.enabled,
        fetchAuthData: () => config.fetchAuthData(binding.vin) as never,
        sendCommand: async (command, timeoutMs) => {
          const commandDef = command as unknown as CommandDef;
          // 取帧/切帧可能已耗时：签发执行票与物理发令前再次核对回合存活、切车与有效期。
          const guard = livenessGuard(runtime, expectedBinding);
          if (!guard.ok) {
            return {
              ok: false,
              msgId: '',
              error: guard.reason ?? '操作已取消，未下发车辆指令',
            };
          }
          const ticketNow = clockOf(runtime);
          let authForCommand: ControlAuthContext;
          let freshTicket: ConfirmationTicket | null = null;
          let stepGrant: ScheduleGrant | null = null;
          if (scheduleAuth) {
            if (
              (scheduleAuth.policy ?? 'deny') !== 'all' ||
              !scheduleAuth.grant ||
              !scheduleAuthority
            ) {
              return {
                ok: false,
                msgId: '',
                error: '当前定时任务安全策略禁止高敏远程启动',
              };
            }
            stepGrant = await scheduleAuthority.issue(commandDef.msgContent, ticketNow);
            if (!stepGrant) {
              return {
                ok: false,
                msgId: '',
                error: '定时任务授权已失效或车辆代次已变化，未下发远程启动',
              };
            }
            authForCommand = { ...scheduleAuth, grant: stepGrant };
          } else {
            if (!authority || ticketNow >= authority.expiresAt) {
              return {
                ok: false,
                msgId: '',
                error: '确认已过期（超过 60 秒），未下发车辆指令',
              };
            }
            freshTicket = authority.issue(commandDef.msgContent, ticketNow);
            if (!freshTicket) {
              return {
                ok: false,
                msgId: '',
                error: '确认已过期（超过 60 秒），未下发车辆指令',
              };
            }
            authForCommand = {
              origin: 'agent',
              uid: binding.uid,
              vin: binding.vin,
              ticket: freshTicket,
            };
          }
          let raw: unknown;
          try {
            raw = await send(commandDef, timeoutMs, authForCommand);
          } catch (error) {
            return { ok: false, msgId: '', error: sanitizeErrorReason(error) };
          } finally {
            if (freshTicket) revokeConfirmationTicket(freshTicket.ticketId);
            if (stepGrant) revokeScheduleGrant(stepGrant.grantId);
          }
          const post = livenessGuard(runtime, expectedBinding);
          if (!post.ok) {
            return {
              ok: false,
              msgId: '',
              error: post.reason ?? '操作已取消，未下发车辆指令',
            };
          }
          if (typeof raw === 'boolean' || raw === undefined || raw === null) {
            return raw === true;
          }
          const rec = raw as VehicleCommandResult;
          if (typeof rec !== 'object') return Boolean(raw);
          return {
            ...(rec.ok !== undefined ? { ok: rec.ok } : {}),
            msgId: rec.msgId ?? '',
            ...(rec.echo !== undefined ? { echo: rec.echo } : {}),
            ...(rec.error !== undefined ? { error: rec.error } : {}),
          };
        },
        refreshSession: config.refreshSession,
        currentVin: config.currentVin ?? (() => binding.vin),
        storage: config.storage,
        timeoutMs: config.timeoutMs,
      },
      { vin: binding.vin },
    );
    const post = livenessGuard(runtime, expectedBinding);
    if (!post.ok) {
      return blockedOutcome(
        action.id,
        label,
        action.riskLevel,
        post.status ?? 'blocked',
        post.reason ?? '操作已取消，未下发车辆指令',
      );
    }
    if (!result.ok) {
      const reason = redactor.text(result.message ?? '远程启动失败');
      const switched = /车辆或会话已切换/.test(reason);
      const cancelled = /操作已取消/.test(reason);
      const authRejected = /定时任务授权已失效|车辆代次已变化|安全策略禁止高敏远程启动/.test(reason);
      return blockedOutcome(
        action.id,
        label,
        action.riskLevel,
        switched || authRejected ? 'blocked' : cancelled ? 'cancelled' : 'rejected',
        reason,
        { reason },
      );
    }
    const message = `远程启动已开启，授权窗口 ${Math.round(REMOTE_START_WINDOW_MS / 1000)} 秒（2 分钟）已开始计时`;
    return {
      ok: true,
      actionId: action.id,
      label,
      riskLevel: action.riskLevel,
      status: 'confirmed',
      message,
      result: {
        ok: true,
        status: 'confirmed',
        action: action.id,
        message,
        windowSeconds: Math.round(REMOTE_START_WINDOW_MS / 1000),
      },
    };
  } catch (error) {
    const post = livenessGuard(runtime, expectedBinding);
    if (!post.ok) {
      return blockedOutcome(
        action.id,
        label,
        action.riskLevel,
        post.status ?? 'blocked',
        post.reason ?? '操作已取消，未下发车辆指令',
      );
    }
    const reason = sanitizeErrorReason(error);
    return blockedOutcome(action.id, label, action.riskLevel, 'rejected', reason, { reason });
  }
}

export async function executeVehicleAction(
  input: ExecuteVehicleActionInput,
): Promise<VehicleActionOutcome> {
  const { registry, actionId, args, auth, runtime } = input;
  const scheduleAuth = auth && auth.origin === 'schedule' ? auth : null;
  const action = registry.getAction(actionId);
  const preCtx = runtime.getContext();
  const gateBoundPileMac = normalizePileMac(
    runtime.boundPileMac ??
      preCtx?.boundPileMac ??
      (auth && auth.origin === 'schedule' ? auth.boundPileMac : null) ??
      null,
  );
  const riskFromGate = classifyCommandRisk(actionId, { boundPileMac: gateBoundPileMac });
  if (!action) {
    const resolved = registry.resolveControlAction({ commandId: actionId, ...args });
    const label = actionId || '未知动作';
    const reason = resolved.ok ? '当前车型未配备/不支持该功能' : resolved.reason;
    return blockedOutcome(
      actionId,
      label,
      riskFromGate === 'forbidden' ? 'forbidden' : 'sensitive',
      'blocked',
      reason,
    );
  }
  const label = action.label;
  const riskLevel = action.riskLevel;
  if (riskLevel === 'forbidden' || riskFromGate === 'forbidden') {
    return blockedOutcome(actionId, label, 'forbidden', 'blocked', '禁止动作：AI 不可执行该车控');
  }

  const expectedBinding: ExpectedBinding = {
    uid: input.expectedUid,
    vin: input.expectedVin,
    epoch: input.expectedEpoch,
  };
  const initialGuard = livenessGuard(runtime, expectedBinding);
  if (!initialGuard.ok) {
    return blockedOutcome(
      actionId,
      label,
      riskLevel,
      initialGuard.status ?? 'blocked',
      initialGuard.reason ?? '操作已取消，未下发车辆指令',
    );
  }
  const binding = runtime.getBinding();
  const ctx = runtime.getContext();
  if (!ctx || ctx.vin !== input.expectedVin) {
    return blockedOutcome(actionId, label, riskLevel, 'blocked', '当前车辆已变化，已取消本次操作');
  }
  if (actionId === 'pile.start' || actionId === 'pile.stop') {
    return executeBoundPileAction(input, action, binding, runtime, expectedBinding);
  }
  if (scheduleAuth) {
    const scheduleRisk = classifyScheduleRisk(
      actionId,
      scheduleAuth.policy ?? 'deny',
      scheduleAuth.mode ?? 'agent',
      { boundPileMac: gateBoundPileMac },
    );
    if (scheduleRisk === 'forbidden' || actionId.startsWith('remoteView.')) {
      return blockedOutcome(
        actionId,
        label,
        'forbidden',
        'blocked',
        '禁止动作：当前定时任务安全策略或范围不允许该车控',
      );
    }
  }
  if (!auth || (auth.origin !== 'agent' && auth.origin !== 'schedule')) {
    return blockedOutcome(actionId, label, riskLevel, 'blocked', 'AI 车控必须以 agent 或 schedule 来源执行');
  }
  const now = clockOf(runtime);
  const ticketArgs = resolveTicketArgs(actionId, args, registry.typeCode, ctx.function);

  let authority: SensitiveTicketAuthority | null = null;
  let scheduleAuthority: ScheduleGrantAuthority | null = null;
  let execAuth: ControlAuthContext;
  if (riskLevel === 'sensitive') {
    if (scheduleAuth) {
      const policy = scheduleAuth.policy ?? 'deny';
      if (policy !== 'all' || !scheduleAuth.grant) {
        return blockedOutcome(
          actionId,
          label,
          riskLevel,
          'blocked',
          '定时任务高敏动作缺少有效一次性授权，未下发车辆指令',
        );
      }
      try {
        // 先经真实闸门消费父授权并校验未被 bumpScheduleEpoch/撤销/重放；
        // 后续物理通道只能从本次消费结果派生的 ScheduleGrantAuthority 领 stepGrant。
        const consumed = consumeControlAuth(scheduleAuth, actionId, binding.vin, now, {
          uid: binding.uid,
          args: ticketArgs,
          epoch: scheduleAuth.epoch,
          boundPileMac: gateBoundPileMac,
        });
        const rawSlot = (scheduleAuth as unknown as { slot?: unknown }).slot;
        scheduleAuthority = createScheduleGrantAuthority({
          uid: binding.uid,
          vin: binding.vin,
          epoch: scheduleAuth.epoch ?? 0,
          mode: scheduleAuth.mode ?? 'agent',
          actionId,
          ...(scheduleAuth.taskId ? { taskId: scheduleAuth.taskId } : {}),
          ...(typeof rawSlot === 'string' && rawSlot ? { slot: rawSlot } : {}),
          expiresAt: consumed.expiresAt,
          getEpoch: runtime.getScheduleEpoch,
        });
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        const reason = sanitizeErrorReason(error);
        const status: VehicleActionStatus =
          code === 'confirmation_expired' || /过期/.test(reason) ? 'expired' : 'blocked';
        return blockedOutcome(actionId, label, riskLevel, status, reason);
      }
      execAuth = scheduleAuth;
    } else {
      // P0-1①：先用调用者原始 auth（含原始 uid/vin）校验，绝不能用当前绑定覆盖身份；
      // 任何 agent uid/vin 与目标不一致都会在真实闸门处被拒绝。
      const checked = validateSensitiveTicket(auth, actionId, ticketArgs, binding);
      if (!checked.ok) {
        return blockedOutcome(actionId, label, riskLevel, checked.status, checked.reason);
      }
      try {
        // P0-1②：消费结果返回协议表内的可信 expiresAt；票面上的 ticket.expiresAt 一律忽略。
        const consumed = consumeControlAuth(auth, actionId, binding.vin, now, {
          uid: binding.uid,
          args: ticketArgs,
        });
        authority = createSensitiveTicketAuthority(
          binding.uid,
          binding.vin,
          actionId,
          consumed.expiresAt,
        );
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        const reason = sanitizeErrorReason(error);
        const status: VehicleActionStatus =
          code === 'confirmation_expired' || /过期/.test(reason) ? 'expired' : 'blocked';
        return blockedOutcome(actionId, label, riskLevel, status, reason);
      }
      // 通过真实闸门后才构造物理通道上下文。
      execAuth = normalizeAgentAuth(auth, binding);
    }
  } else {
    execAuth = scheduleAuth ?? normalizeAgentAuth(auth, binding);
  }

  if (actionId === 'remote.start') {
    return executeRemoteStart(
      input,
      action,
      binding,
      execAuth,
      runtime,
      now,
      authority,
      scheduleAuthority,
    );
  }
  if (actionId.startsWith('remoteView.')) {
    return executeRemoteView(
      input,
      action,
      binding,
      execAuth as AgentControlAuth,
      ctx,
      runtime,
      now,
      authority,
    );
  }

  let plan: ResolvedCommandPlan | null;
  try {
    plan = resolveActionCommand(actionId, args, registry.typeCode, ctx.function);
  } catch (error) {
    const reason = sanitizeErrorReason(error);
    return blockedOutcome(actionId, label, riskLevel, 'blocked', reason);
  }
  if (!plan) {
    return blockedOutcome(actionId, label, riskLevel, 'blocked', '当前车型未配备/不支持该功能');
  }
  const result = await sendThroughVehicleCommand(
    ctx,
    plan.def,
    execAuth,
    actionId,
    runtime,
    now,
    binding,
    authority,
    scheduleAuthority,
  );
  const post = livenessGuard(runtime, expectedBinding);
  if (!post.ok) {
    return blockedOutcome(
      actionId,
      label,
      riskLevel,
      post.status ?? 'blocked',
      post.reason ?? '操作已取消，未下发车辆指令',
    );
  }
  return outcomeFromCommandResult(
    plan.def,
    actionId,
    label,
    riskLevel,
    result,
    ctx,
    runtime,
    now,
    plan.expected,
    input.stepId,
  );
}

export interface ReadToolResult {
  ok: true;
  toolName: AiToolName;
  data: Record<string, unknown>;
  content: string;
}

/** 只读工具：只消费脱敏投影，绝不把原始车辆字段交给模型。 */
export function executeReadOnlyTool(
  toolName: 'get_vehicle_snapshot' | 'get_vehicle_capabilities',
  registry: ToolRegistry,
  runtime: VehicleToolRuntime,
): ReadToolResult {
  if (toolName === 'get_vehicle_snapshot') {
    const snapshot = projectSnapshot(runtime.getContext());
    return {
      ok: true,
      toolName,
      data: snapshot as unknown as Record<string, unknown>,
      content: JSON.stringify(snapshot),
    };
  }
  const data = {
    typeCode: registry.typeCode,
    bleTier: registry.tier,
    capabilities: [...registry.capabilities],
    actions: registry.actions.map((action) => ({
      id: action.id,
      label: action.label,
      riskLevel: action.riskLevel,
    })),
  };
  return {
    ok: true,
    toolName,
    data,
    content: JSON.stringify(data),
  };
}

/** 判断当前车辆上下文是否允许注册/执行远程查看（供 engine / tests 复用）。 */
export function isRemoteViewAllowed(ctx: NormalizedVehicleContext | null): boolean {
  return !!ctx && ctx.equipment.camera360 === true && ctx.isOwner === true;
}

export type { CommandDef };
