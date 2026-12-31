/**
 * AI 工具注册表 / 车辆工具执行 / 工具引擎编排单测（Issue #36）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import type {
  AiConfigSummary,
  AiControllerState,
  ControlAuthContext,
} from '../packages/protocol/src/ai-contracts.ts';
import type { VehicleStatus } from '../packages/protocol/src/vehicles.ts';
import {
  assertControlAllowed,
  beginBleOperation,
  ControlGateError,
  issueConfirmationTicket,
  writeBleOperationFrame,
  canonicalArgsHash,
} from '../packages/protocol/src/ai-control-gate.ts';
import { BleSession } from '../packages/protocol/src/ble-session.ts';
import { buildV2Command, validateV2Command } from '../packages/protocol/src/ble-v2-command.ts';
import { base64Decode, base64Encode, readBe, toHex } from '../packages/protocol/src/bytes.ts';
import { syntheticAuthFrame } from './remote-start-vectors.mts';
import { buildToolRegistry, hasRemoteControlPermission } from '../apps/mobile/src/core/ai/tool-registry.ts';
import {
  executeReadOnlyTool,
  executeVehicleAction,
  formatSnapshotSummary,
  normalizeVehicleContext,
  projectSnapshot,
  resolveActionCommand,
  resolveTicketArgs,
  type NormalizedVehicleContext,
  type VehicleCommandAdapter,
  type VehicleToolRuntime,
} from '../apps/mobile/src/core/ai/vehicle-tools.ts';
import { createAiController, maskAiApiKey } from '../apps/mobile/src/core/ai/index.ts';
import { createOpenAiClient } from '../apps/mobile/src/core/ai/openai-client.ts';
import type {
  ChatCompletionResult,
  OpenAiChatMessage,
  OpenAiClient,
  StreamChatRequest,
  StreamTransport,
  ToolCall,
} from '../apps/mobile/src/core/ai/openai-client.ts';

const SECRET = 'sk-super-secret-cdef';
const SECRET_VIN = 'LSVNV2182R0001234';
const PHONE = '13800138000';

function makeStatus(overrides: Record<string, unknown> = {}): VehicleStatus {
  return {
    instant: {
      hvac: { hvac_on: 0, hvac_defrost: 0, hvac_temp: 24 },
      door: { driver_door_lock_st: 1, trunk_ajar_st: 0 },
      seat: {
        driver_seat_heat: 0,
        passenger_seat_heat: 0,
        driver_seat_ventilation: 0,
        passenger_seat_ventilation: 0,
        left_rear_seat_heat: 0,
        right_rear_seat_heat: 0,
      },
      ext: { soldier_camera_status: 0 },
      window: { front_left_window_position: 0, sky_sun_shade_position: 0 },
      ...((overrides.instant as Record<string, unknown>) ?? {}),
    },
    battery: { soc: 80 },
    ...overrides,
  } as unknown as VehicleStatus;
}

function makeCtx(overrides: Partial<NormalizedVehicleContext> = {}): NormalizedVehicleContext {
  return {
    uid: 'u1',
    vin: SECRET_VIN,
    vehicleTypeCode: 'DP',
    vehicleTypeName: 'P7+',
    function: {},
    equipment: { camera360: true },
    permissions: { remoteControl: { isPermanent: true, expireTime: null } },
    status: makeStatus(),
    isOwner: true,
    location: { lat: 39.9042, lon: 116.4074 },
    locationAvailable: true,
    ...overrides,
  };
}

function summary(): AiConfigSummary {
  return {
    configured: true,
    providerId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
    hasApiKey: true,
    maskedKey: 'sk-****cdef',
  };
}

function tc(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

function okResult(content: string, toolCalls: ToolCall[] = []): ChatCompletionResult {
  return {
    ok: true,
    content,
    reasoning: '',
    toolCalls,
    interrupted: false,
    cancelled: false,
  };
}

type ScriptStep = (req: StreamChatRequest) => ChatCompletionResult | Promise<ChatCompletionResult>;

function makeFakeClient(scripts: ScriptStep[]) {
  const calls: StreamChatRequest[] = [];
  let index = 0;
  const client: OpenAiClient = {
    async streamChat(req) {
      calls.push({
        ...req,
        messages: req.messages.map((message) => ({ ...message })),
      });
      const script = scripts[index];
      index += 1;
      if (!script) throw new Error(`unexpected extra model call #${index}`);
      return script(req);
    },
    async testConnection() {
      return { ok: true, latencyMs: 1, model: 'm' };
    },
    cancel() {},
  };
  return { client, calls };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitUntil timeout');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function makeController(opts: {
  scripts: ScriptStep[];
  ctx?: NormalizedVehicleContext | null;
  sendCommand?: VehicleCommandAdapter;
  bleWrite?: Parameters<typeof createAiController>[0]['bleWrite'];
  executePreparedV2?: Parameters<typeof createAiController>[0]['executePreparedV2'];
  bleLink?: Parameters<typeof createAiController>[0]['bleLink'];
  subscribeVehicleStatus?: (listener: (status: VehicleStatus) => void) => () => void;
  executeRemoteStart?: Parameters<typeof createAiController>[0]['executeRemoteStart'];
  remoteStart?: Parameters<typeof createAiController>[0]['remoteStart'];
  clock?: () => number;
  confirmationTtlMs?: number;
  pendingWindowMs?: number;
  maxToolSteps?: number;
  getConfigSummary?: () => Promise<AiConfigSummary>;
}) {
  const fake = makeFakeClient(opts.scripts);
  const ctx = opts.ctx === undefined ? makeCtx() : opts.ctx;
  const controller = createAiController({
    getConfigSummary: opts.getConfigSummary ?? (async () => summary()),
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => SECRET,
    openAiClient: fake.client,
    getVehicleContext: async () => ctx,
    ...(opts.sendCommand ? { sendCommand: opts.sendCommand } : {}),
    ...(opts.bleWrite ? { bleWrite: opts.bleWrite } : {}),
    ...(opts.executePreparedV2 ? { executePreparedV2: opts.executePreparedV2 } : {}),
    ...(opts.bleLink ? { bleLink: opts.bleLink } : {}),
    ...(opts.subscribeVehicleStatus ? { subscribeVehicleStatus: opts.subscribeVehicleStatus } : {}),
    ...(opts.executeRemoteStart ? { executeRemoteStart: opts.executeRemoteStart } : {}),
    ...(opts.remoteStart ? { remoteStart: opts.remoteStart } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
    ...(opts.confirmationTtlMs !== undefined ? { confirmationTtlMs: opts.confirmationTtlMs } : {}),
    ...(opts.pendingWindowMs !== undefined ? { pendingWindowMs: opts.pendingWindowMs } : {}),
    ...(opts.maxToolSteps !== undefined ? { maxToolSteps: opts.maxToolSteps } : {}),
  });
  return { controller, calls: fake.calls, client: fake.client };
}

test('工具注册表: 老款 MONA / 无权限空工具 + 能力动态裁剪 + 禁止动作永不注册', () => {
  const legacy = buildToolRegistry({
    vehicle: {
      vin: 'V1',
      vehicleTypeCode: 'D01',
      permissions: { remoteControl: true },
      equipment: { camera360: true },
    },
    isOwner: true,
  });
  assert.equal(legacy.blocked, true);
  assert.equal(legacy.typeCode, 'DM');
  assert.match(legacy.blockReason ?? '', /MONA/);
  assert.equal(legacy.tools.length, 0);
  assert.equal(legacy.openAiTools.length, 0);
  assert.equal(legacy.actions.length, 0);

  const noPerm = buildToolRegistry({
    vehicle: {
      vin: 'V1',
      vehicleTypeCode: 'DF',
      permissions: { remoteControl: { isPermanent: false, expireTime: 10 } },
    },
    now: 20,
    isOwner: true,
  });
  assert.equal(noPerm.blocked, true);
  assert.match(noPerm.blockReason ?? '', /远程控车权限/);
  assert.equal(hasRemoteControlPermission({ remoteControl: { isPermanent: false, expireTime: 100 } }, 50), true);
  assert.equal(hasRemoteControlPermission({ remoteControl: { isPermanent: false, expireTime: 10 } }, 20), false);

  const df = buildToolRegistry({
    vehicle: {
      vin: 'V1',
      vehicleTypeCode: 'D55',
      function: { DRIVER_SEAT_HEAT: true, WHEEL_HEAT: true, REAR_MIRROR_HEAT: true },
      permissions: { remoteControl: { isPermanent: true, expireTime: null } },
      equipment: { camera360: false },
    },
    now: 20,
    isOwner: true,
  });
  assert.equal(df.blocked, false);
  assert.equal(df.typeCode, 'DF');
  const ids = df.actions.map((action) => action.id);
  assert.ok(ids.includes('seat.driver.heat'));
  assert.equal(ids.includes('seat.passenger.heat'), false, 'DF 随包表无副驾加热且 function 未开启');
  assert.equal(ids.includes('seat.leftRear.heat'), false);
  assert.ok(ids.includes('steering.heatOn'));
  assert.ok(ids.includes('mirror.heatOn'));
  assert.ok(ids.includes('trunk.open'), 'DF 虽无云端尾门但二代 BLE 支持尾门');
  assert.equal(ids.includes('hvac.defrostFront.on'), false);
  assert.equal(ids.some((id) => id.startsWith('remoteView.')), false);
  assert.equal(ids.some((id) => id.startsWith('summon.') || id.startsWith('pile.') || id.startsWith('bleV3.')), false);
  assert.equal(df.resolveControlAction({ commandId: 'seat.passenger.heat', mode: 1 }).ok, false);
  const summon = df.resolveControlAction({ commandId: 'summon.start' });
  assert.equal(summon.ok, false);
  assert.equal(summon.ok === false && summon.forbidden, true);

  const p7 = buildToolRegistry({
    vehicle: {
      vin: 'V2',
      vehicleTypeCode: 'DP',
      permissions: { remoteControl: true },
      equipment: { camera360: true },
    },
    isOwner: false,
  });
  assert.equal(p7.actions.some((action) => action.id.startsWith('remoteView.')), false, '非车主不注册远程查看');
  const owner = buildToolRegistry({
    vehicle: {
      vin: 'V2',
      vehicleTypeCode: 'DP',
      permissions: { remoteControl: true },
      equipment: { camera360: true },
    },
    isOwner: true,
  });
  assert.ok(owner.actions.some((action) => action.id === 'remoteView.open'));
  assert.ok(owner.actions.some((action) => action.id === 'hvac.defrostRear.on'));
  const controlTool = owner.tools.find((tool) => tool.name === 'control_vehicle');
  assert.ok(controlTool);
  assert.equal((controlTool!.parameters.properties as Record<string, { enum?: string[] }>).commandId?.enum?.includes('remoteView.open'), true);
  const confirmTool = owner.tools.find((tool) => tool.name === 'request_confirmation');
  assert.ok(confirmTool);
  const confirmProps = confirmTool!.parameters.properties as Record<string, { enum?: string[] }>;
  assert.equal(confirmProps.commandId?.enum?.includes('remoteView.open'), true);
  assert.equal(confirmProps.commandId?.enum?.includes('hvac.on'), false, '低风险动作不应出现在确认枚举');
  assert.equal(confirmProps.args?.type, 'object');
});

test('脱敏快照与能力投影: 绝不泄露完整 VIN/坐标/手机号/流地址/Token', () => {
  const ctx = normalizeVehicleContext({
    vehicle: {
      vin: SECRET_VIN,
      vehicleTypeCode: 'DP',
      vehicleTypeName: 'P7+',
      function: {},
      permissions: { remoteControl: true },
      equipment: { camera360: true },
    },
    status: makeStatus({ battery: { soc: 66 } }),
    uid: 'u9',
    isOwner: true,
    location: { lat: 31.2304, lon: 121.4737 },
    locationAvailable: true,
  });
  assert.ok(ctx);
  const snapshot = projectSnapshot(ctx);
  const text = JSON.stringify(snapshot);
  assert.equal(text.includes(SECRET_VIN), false);
  assert.equal(snapshot.vinTail, '1234');
  assert.equal(text.includes('31.2304'), false);
  assert.equal(text.includes('121.4737'), false);
  assert.equal(text.includes(PHONE), false);
  assert.equal(text.includes('camera_live_url'), false);
  assert.equal(text.includes('rtmp://'), false);
  assert.ok(formatSnapshotSummary(snapshot).includes('尾号 1234'));

  const registry = buildToolRegistry({
    vehicle: {
      vin: SECRET_VIN,
      vehicleTypeCode: 'DP',
      permissions: { remoteControl: true },
      equipment: { camera360: true },
    },
    isOwner: true,
    now: 1_000,
  });
  let secretStatus = makeStatus();
  (secretStatus as unknown as Record<string, unknown>).phone = PHONE;
  (secretStatus as unknown as Record<string, unknown>).cameraLiveUrl = 'rtmp://secret';
  const runtime: VehicleToolRuntime = {
    getBinding: () => ({ uid: 'u9', vin: SECRET_VIN, epoch: 1 }),
    getContext: () => ({ ...ctx, status: secretStatus }),
  };
  const read = executeReadOnlyTool('get_vehicle_snapshot', registry, runtime);
  assert.ok(read.data);
  assert.equal(read.content.includes(SECRET_VIN), false);
  assert.equal(read.content.includes(PHONE), false);
  assert.equal(read.content.includes('rtmp://'), false);
  const caps = executeReadOnlyTool('get_vehicle_capabilities', registry, runtime);
  assert.ok(caps.content.includes('remoteView.open'));
});

test('动作解析/敏感凭证校验/一次性消费 + BLE 安全出口 allowance', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DP' });
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DP',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now: 1000,
  });
  const temp = resolveActionCommand('hvac.temp', { temperature: 22 }, 'DP', {});
  assert.ok(temp);
  assert.equal(temp.def.id, 'hvac.temp');
  assert.ok(temp.def.msgContent);
  assert.throws(() => resolveActionCommand('hvac.temp', { temperature: 40 }, 'DP', {}));
  const seat = resolveActionCommand('seat.driver.heat', { mode: 2 }, 'DF', {
    DRIVER_SEAT_HEAT: true,
  });
  assert.ok(seat);
  assert.equal(seat.def.id, 'seat.driver.heat');
  assert.equal(seat.def.confirmField, 'instant.seat.driver_seat_heat');

  const now = 1000;
  const runtimeBase: VehicleToolRuntime = {
    clock: () => now,
    getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 3 }),
    getContext: () => ctx,
  };

  // 无凭证：敏感动作绝不能下发。
  let sends = 0;
  const sendCommand: VehicleCommandAdapter = async (def, _timeout, auth) => {
    assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
    sends += 1;
    return { ok: true, msgId: 'm1' };
  };
  const missing = await executeVehicleAction({
    registry,
    actionId: 'door.unlock',
    args: {},
    auth: { origin: 'agent', uid: 'u1', vin: ctx.vin },
    expectedUid: 'u1',
    expectedVin: ctx.vin,
    expectedEpoch: 3,
    runtime: { ...runtimeBase, sendCommand },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /需要用户确认/);
  assert.equal(sends, 0);

  // 参数不匹配的凭证也不行。
  const ticketArgs = resolveTicketArgs('door.unlock', {}, 'DP', {});
  const wrongTicket = issueConfirmationTicket({
    uid: 'u1',
    vin: ctx.vin,
    commandId: 'door.unlock',
    args: { wrong: true },
    now,
  });
  const wrong = await executeVehicleAction({
    registry,
    actionId: 'door.unlock',
    args: {},
    auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket: wrongTicket },
    expectedUid: 'u1',
    expectedVin: ctx.vin,
    expectedEpoch: 3,
    runtime: { ...runtimeBase, sendCommand },
  });
  assert.equal(wrong.ok, false);
  assert.match(wrong.message, /不匹配/);
  assert.equal(sends, 0);

  // 正确凭证下发一次；再次重放被安全闸拒绝。
  const ticket = issueConfirmationTicket({
    uid: 'u1',
    vin: ctx.vin,
    commandId: 'door.unlock',
    args: ticketArgs,
    now,
  });
  const first = await executeVehicleAction({
    registry,
    actionId: 'door.unlock',
    args: {},
    auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
    expectedUid: 'u1',
    expectedVin: ctx.vin,
    expectedEpoch: 3,
    runtime: { ...runtimeBase, sendCommand },
  });
  assert.equal(first.ok, true);
  assert.equal(sends, 1);
  assert.equal(first.status, 'dispatched_waiting');
  const replay = await executeVehicleAction({
    registry,
    actionId: 'door.unlock',
    args: {},
    auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
    expectedUid: 'u1',
    expectedVin: ctx.vin,
    expectedEpoch: 3,
    runtime: { ...runtimeBase, sendCommand },
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.status, 'blocked');
  assert.match(replay.message, /不存在或已被使用/);

  // epoch/vin 变化硬拒绝，且不触碰车控通道。
  const stale = await executeVehicleAction({
    registry,
    actionId: 'hvac.on',
    args: {},
    auth: { origin: 'agent', uid: 'u1', vin: ctx.vin },
    expectedUid: 'u1',
    expectedVin: ctx.vin,
    expectedEpoch: 2,
    runtime: { ...runtimeBase, sendCommand },
  });
  assert.equal(stale.ok, false);
  assert.match(stale.message, /已切换/);
  assert.equal(sends, 1);

  // 低风险 BLE（door.lock 是低风险，不需要确认票；这里的伪造票只是验证 BLE 出口透传参数）也走 authorizedBleWrite，allowance 非空。
  const bleCtx = makeCtx({ vehicleTypeCode: 'DF', vehicleTypeName: 'P5' });
  const bleRegistry = buildToolRegistry({
    vehicle: {
      vin: bleCtx.vin,
      vehicleTypeCode: 'DF',
      permissions: bleCtx.permissions,
      equipment: bleCtx.equipment,
      function: bleCtx.function,
    },
    isOwner: true,
    now,
  });
  const lowCtx = makeCtx({ vehicleTypeCode: 'DF' });
  let bleCalls = 0;
  let cloudCalls = 0;
  const bleTicket = issueConfirmationTicket({
    uid: 'u1',
    vin: lowCtx.vin,
    commandId: 'door.lock',
    args: resolveTicketArgs('door.lock', {}, 'DF', {}),
    now,
  });
  const bleOutcome = await executeVehicleAction({
    registry: bleRegistry,
    actionId: 'door.lock',
    args: {},
    auth: { origin: 'agent', uid: 'u1', vin: lowCtx.vin, ticket: bleTicket },
    expectedUid: 'u1',
    expectedVin: lowCtx.vin,
    expectedEpoch: 3,
    runtime: {
      clock: () => now,
      pendingWindowMs: 10,
      getBinding: () => ({ uid: 'u1', vin: lowCtx.vin, epoch: 3 }),
      getContext: () => lowCtx,
      sendCommand: async () => {
        cloudCalls += 1;
        return { ok: true, msgId: 'cloud' };
      },
      bleWrite: async (req) => {
        bleCalls += 1;
        assert.equal(req.commandCode, 2);
        assert.equal(req.commandId, 'door.lock');
        assert.equal(typeof req.allowance, 'string');
        assert.equal(req.auth.origin, 'agent');
        return { code: 200 };
      },
    },
  });
  assert.equal(bleOutcome.ok, true);
  assert.equal(bleCalls, 1);
  assert.equal(cloudCalls, 0);
  assert.equal(bleOutcome.result.ok, true);
});

test('共用车位除霜回执语义: 发令前等于期望值按纯回执确认，不伪造常驻等待', async () => {
  const ctx = makeCtx({
    vehicleTypeCode: 'DP',
    status: makeStatus({ instant: { hvac: { hvac_defrost: 1 }, door: {}, seat: {}, ext: {}, window: {} } }),
  });
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DP',
      permissions: { remoteControl: true },
      equipment: { camera360: true },
    },
    isOwner: true,
    now: 1000,
  });
  const outcome = await executeVehicleAction({
    registry,
    actionId: 'hvac.defrostFront.on',
    args: {},
    auth: { origin: 'agent', uid: 'u1', vin: ctx.vin },
    expectedUid: 'u1',
    expectedVin: ctx.vin,
    expectedEpoch: 1,
    stepId: 's1',
    runtime: {
      clock: () => 1000,
      getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 1 }),
      getContext: () => ctx,
      sendCommand: async () => ({ ok: true, msgId: 'm' }),
    },
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'confirmed');
  assert.match(outcome.message, /共用状态位|仅回执确认/);
  assert.equal(outcome.pendingEntry, undefined);
});

test('引擎流式状态机: thinking/streaming/done、思考草稿不污染正文、快照不可变', async () => {
  const { controller, calls } = makeController({
    scripts: [
      (req) => {
        req.onThinkingDelta?.('草稿内容');
        req.onContentDelta?.('你');
        req.onContentDelta?.('好');
        return okResult('你好', []);
      },
    ],
  });
  const statuses: string[] = [];
  controller.subscribe((state) => statuses.push(state.status));
  await controller.sendMessage('  你好  ');
  assert.equal(statuses.includes('thinking'), true);
  assert.equal(statuses.includes('streaming'), true);
  assert.equal(controller.getState().status, 'done');
  const state = controller.getState();
  assert.equal(state.messages.length, 2);
  assert.equal(state.messages[0]!.role, 'user');
  assert.equal(state.messages[0]!.content, '你好');
  assert.equal(state.messages[1]!.role, 'assistant');
  assert.equal(state.messages[1]!.content, '你好');
  assert.equal(JSON.stringify(state.messages).includes('草稿内容'), false);
  assert.equal(JSON.stringify(state).includes(SECRET), false);
  assert.equal(state.steps.length, 0);
  assert.equal(state.configSummary.configured, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.tools && calls[0]!.tools.length > 0);
  const contents = calls[0]!.messages.map((m: OpenAiChatMessage) => m.content ?? '').join('\n');
  assert.ok(contents.includes('你好'));
  assert.equal(contents.includes(SECRET), false);
});

test('引擎工具上限: 合法 5 步后额外 tools:[] 收尾总结（唯一正常正文，断言在回调外）', async () => {
  let n = 0;
  const tick: ScriptStep = () => {
    n += 1;
    return okResult('', [tc(`c${n}`, 'get_vehicle_snapshot', {})]);
  };
  const closingText = '唯一正常收尾正文-XP36-R2';
  let closingTools: unknown = 'not-called';
  let closingInvocations = 0;
  const closing: ScriptStep = (req) => {
    closingInvocations += 1;
    closingTools = req.tools;
    return okResult(closingText, []);
  };
  const { controller, calls } = makeController({
    scripts: [tick, tick, tick, tick, tick, closing],
  });
  await controller.sendMessage('反复读取');
  assert.equal(closingInvocations, 1);
  assert.equal(closingTools, undefined, '收尾调用必须不带 tools');
  assert.equal(calls.length, 6);
  const state = controller.getState();
  assert.equal(state.status, 'done');
  assert.equal(state.steps.length, 5);
  assert.equal(state.steps.every((step) => step.toolName === 'get_vehicle_snapshot' && step.status === 'done'), true);
  const last = state.messages[state.messages.length - 1]!;
  assert.equal(last.role, 'assistant');
  assert.equal(last.content, closingText, '正常收尾正文必须是模型唯一原文，不能被收敛文案覆盖');
  assert.equal(state.messages.some((m) => m.streaming === true), false);
});

test('引擎工具上限: 模型仍尝试第 6 步时不发第 6 次调用，直接给车主收敛说明', async () => {
  const six = Array.from({ length: 6 }, (_, i) => tc(`c${i}`, 'get_vehicle_snapshot', {}));
  const { controller, calls } = makeController({
    scripts: [() => okResult('', six)],
  });
  await controller.sendMessage('一次读六次');
  assert.equal(calls.length, 1, '第 6 个调用必须被跳过，不能再请求模型');
  const state = controller.getState();
  assert.equal(state.steps.length, 5);
  const last = state.messages[state.messages.length - 1]!;
  assert.equal(last.role, 'assistant');
  assert.match(last.content, /上限/);
  assert.equal(/请根据以上结果|直接回复用户/.test(last.content), false, '不能把模型指令口吻暴露给车主');
});

test('R2 P1-6 maxToolSteps 非有限/越界钳制到 [1,5]：6 也最多执行 5 步', async () => {
  let round = 0;
  const oneCall: ScriptStep = () => {
    round += 1;
    return okResult('', [tc(`c${round}`, 'get_vehicle_snapshot', {})]);
  };
  const closing: ScriptStep = (req) => {
    assert.equal(req.tools, undefined);
    return okResult('钳制后正常收尾', []);
  };
  const { controller, calls } = makeController({
    maxToolSteps: 6,
    scripts: [oneCall, oneCall, oneCall, oneCall, oneCall, closing],
  });
  await controller.sendMessage('测试钳制');
  assert.equal(calls.length, 6);
  assert.equal(round, 5, 'maxToolSteps=6 必须钳制为 5，只执行 5 个工具调用');
  const state = controller.getState();
  assert.equal(state.steps.length, 5);
  assert.equal(state.status, 'done');
  assert.equal(state.messages[state.messages.length - 1]!.content, '钳制后正常收尾');
});

test('R2 P1-6 收尾调用仍返回 tool_calls（即使带正文）应关流并给中性说明', async () => {
  let n = 0;
  const tick: ScriptStep = () => {
    n += 1;
    return okResult('', [tc(`c${n}`, 'get_vehicle_snapshot', {})]);
  };
  const closing: ScriptStep = (req) => {
    req.onContentDelta?.('假收尾正文');
    return okResult('假收尾正文', [tc('extra', 'get_vehicle_snapshot', {})]);
  };
  const { controller, calls } = makeController({
    scripts: [tick, tick, tick, tick, tick, closing],
  });
  await controller.sendMessage('收尾夹带工具调用');
  assert.equal(calls.length, 6);
  const state = controller.getState();
  assert.equal(state.status, 'done');
  assert.equal(state.steps.length, 5, '收尾调用里的 extra 工具绝不能被执行');
  assert.equal(state.messages.some((m) => m.streaming === true), false, '必须关闭所有 streaming 气泡');
  const last = state.messages[state.messages.length - 1]!;
  assert.equal(last.role, 'assistant');
  assert.match(last.content, /上限|部分步骤可能已执行/);
  assert.equal(last.content.includes('已按顺序执行完成'), false);
  assert.equal(last.content.includes('假收尾正文'), false);
});

test('R2 P1-6 收尾流中途失败应关闭部分流并给中性说明，不假装成功', async () => {
  let n = 0;
  const tick: ScriptStep = () => {
    n += 1;
    return okResult('', [tc(`c${n}`, 'get_vehicle_snapshot', {})]);
  };
  const closing: ScriptStep = (req) => {
    req.onContentDelta?.('半截收尾');
    return {
      ok: false,
      content: '半截收尾',
      reasoning: '',
      toolCalls: [],
      interrupted: true,
      cancelled: false,
      errorCode: 'network',
      errorMessage: '流中断',
    };
  };
  const { controller } = makeController({
    scripts: [tick, tick, tick, tick, tick, closing],
  });
  await controller.sendMessage('收尾流错误');
  const state = controller.getState();
  assert.equal(state.messages.some((m) => m.streaming === true), false);
  const last = state.messages[state.messages.length - 1]!;
  assert.equal(last.role, 'assistant');
  assert.match(last.content, /上限|部分步骤可能已执行/);
  assert.equal(last.content.includes('已按顺序执行完成'), false);
});

test('老款 MONA / 无远程权限：sendMessage 直接短路，不调用模型', async () => {
  for (const ctx of [
    makeCtx({ vehicleTypeCode: 'D01' }),
    makeCtx({
      vehicleTypeCode: 'DF',
      permissions: { remoteControl: { isPermanent: false, expireTime: 0 } },
    }),
  ]) {
    const { controller, calls } = makeController({ ctx, scripts: [] });
    await controller.sendMessage('帮我开空调');
    const state = controller.getState();
    assert.equal(calls.length, 0);
    assert.equal(state.status, 'done');
    assert.equal(state.steps.length, 0);
    const last = state.messages[state.messages.length - 1]!;
    assert.equal(last.role, 'assistant');
    assert.match(last.content, /MONA|远程控车权限|不支持/);
  }
});

test('引擎混合调用: 先推进舒适动作，再挂敏感确认卡；确认后执行并给模型收尾', async () => {
  let now = 1_000_000;
  const commands: Array<{ id: string; auth: ControlAuthContext }> = [];
  const ctx = makeCtx({ vehicleTypeCode: 'DP' });
  const { controller, calls } = makeController({
    ctx,
    clock: () => now,
    scripts: [
      () =>
        okResult('', [
          tc('c1', 'control_vehicle', { commandId: 'hvac.on' }),
          tc('c2', 'control_vehicle', { commandId: 'door.unlock' }),
        ]),
      () => okResult('已为您开启空调并解锁车门'),
    ],
    sendCommand: async (def, _timeout, auth) => {
      if (auth && auth.origin === 'agent') {
        assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
      }
      commands.push({ id: def.id, auth: auth! });
      return { ok: true, msgId: `m-${def.id}` };
    },
  });
  const sending = controller.sendMessage('开空调并解锁');
  await waitUntil(() => controller.getState().pendingConfirmation !== null);
  const pendingState = controller.getState();
  assert.equal(pendingState.status, 'awaiting_confirmation');
  assert.equal(pendingState.pendingConfirmation?.commandId, 'door.unlock');
  assert.equal(pendingState.pendingConfirmation?.ticket.uid, 'u1');
  assert.equal(pendingState.pendingConfirmation?.ticket.vin, ctx.vin);
  assert.equal(
    pendingState.pendingConfirmation!.expiresAt - pendingState.pendingConfirmation!.createdAt,
    60_000,
  );
  assert.match(pendingState.pendingConfirmation!.summary, /解锁|开锁|车门|当前车况/);
  assert.equal(commands.length, 1, '舒适动作已先下发，敏感动作等待确认');
  assert.equal(commands[0]!.id, 'hvac.on');
  assert.equal(pendingState.steps.find((s) => s.id)?.status !== 'pending', true);
  const sensitiveStep = pendingState.steps.find(
    (step) => step.toolName === 'control_vehicle' && step.args?.commandId === 'door.unlock',
  );
  assert.ok(sensitiveStep);
  assert.equal(sensitiveStep!.status, 'running');

  await controller.confirmPending(true);
  await sending;
  const finalState = controller.getState();
  assert.equal(finalState.status, 'done');
  assert.equal(finalState.pendingConfirmation, null);
  assert.equal(commands.length, 2);
  assert.equal(commands[1]!.id, 'door.unlock');
  assert.equal(commands[1]!.auth.origin, 'agent');
  assert.ok(commands[1]!.auth.origin === 'agent' && commands[1]!.auth.ticket?.ticketId);
  assert.equal(calls.length, 2);
  const toolMessages = calls[1]!.messages.filter((m) => m.role === 'tool');
  assert.equal(toolMessages.length, 2);
  const unlockTool = toolMessages.find((m) => (m.tool_call_id ?? '') === 'c2');
  assert.ok(unlockTool);
  assert.match(unlockTool!.content, /dispatched_waiting|confirmed/);
  assert.equal(JSON.stringify(finalState).includes(SECRET), false);
  // 快照隔离：外部改动不影响内部
  finalState.messages.push({ id: 'x', role: 'user', content: 'x', createdAt: 0 });
  assert.equal(controller.getState().messages.length, finalState.messages.length - 1);
});

test('敏感确认卡取消/过期/超时: 不下发、回填 cancelled/expired 给模型', async () => {
  // 取消
  let now = 2_000_000;
  const cancelledCommands: string[] = [];
  const ctx = makeCtx({ vehicleTypeCode: 'DP' });
  const cancelSetup = makeController({
    ctx,
    clock: () => now,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
      () => okResult('已取消解锁'),
    ],
    sendCommand: async (def, _timeout, auth) => {
      cancelledCommands.push(def.id);
      if (auth?.origin === 'agent' && auth.ticket) {
        assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
      }
      return { ok: true, msgId: 'm' };
    },
  });
  const sendingCancel = cancelSetup.controller.sendMessage('解锁');
  await waitUntil(() => cancelSetup.controller.getState().pendingConfirmation !== null);
  await cancelSetup.controller.confirmPending(false);
  await sendingCancel;
  assert.equal(cancelledCommands.length, 0);
  assert.equal(cancelSetup.controller.getState().status, 'done');
  const cancelTool = cancelSetup.calls[1]!.messages.find((m) => m.role === 'tool');
  assert.match(cancelTool!.content, /cancelled/);

  // 过期（定时器自动）
  const expireCommands: string[] = [];
  const expireSetup = makeController({
    ctx,
    clock: () => now,
    confirmationTtlMs: 15,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'trunk.open' })]),
      () => okResult('确认已过期'),
    ],
    sendCommand: async (def) => {
      expireCommands.push(def.id);
      return { ok: true, msgId: 'm' };
    },
  });
  const sendingExpire = expireSetup.controller.sendMessage('开尾门');
  await sendingExpire;
  assert.equal(expireCommands.length, 0);
  assert.equal(expireSetup.controller.getState().status, 'done');
  assert.equal(expireSetup.controller.getState().pendingConfirmation, null);
  const expireTool = expireSetup.calls[1]!.messages.find((m) => m.role === 'tool');
  assert.match(expireTool!.content, /expired/);

  // 点击确认时已超 60s：拒绝执行
  now = 3_000_000;
  const lateCommands: string[] = [];
  const lateSetup = makeController({
    ctx,
    clock: () => now,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
      () => okResult('已超时'),
    ],
    sendCommand: async (def) => {
      lateCommands.push(def.id);
      return { ok: true, msgId: 'm' };
    },
  });
  const sendingLate = lateSetup.controller.sendMessage('解锁');
  await waitUntil(() => lateSetup.controller.getState().pendingConfirmation !== null);
  now += 61_000;
  await lateSetup.controller.confirmPending(true);
  await sendingLate;
  assert.equal(lateCommands.length, 0);
  const lateTool = lateSetup.calls[1]!.messages.find((m) => m.role === 'tool');
  assert.match(lateTool!.content, /expired/);
});

test('慢回报: 状态回读确认生效 / 回执拒因脱敏 / 55s 窗口超时诚实提示', async () => {
  // confirmed
  let statusListener: ((status: VehicleStatus) => void) | null = null;
  const confirmSetup = makeController({
    ctx: makeCtx({ vehicleTypeCode: 'DP', status: makeStatus() }),
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'hvac.on' })]),
      () => okResult('已开启空调'),
    ],
    subscribeVehicleStatus: (listener) => {
      statusListener = listener;
      return () => { statusListener = null; };
    },
    sendCommand: async () => ({ ok: true, msgId: 'm' }),
  });
  await confirmSetup.controller.sendMessage('打开空调');
  let state = confirmSetup.controller.getState();
  assert.equal(state.status, 'done');
  const runningStep = state.steps.find((step) => step.toolName === 'control_vehicle');
  assert.ok(runningStep);
  assert.equal(runningStep!.status, 'running');
  assert.match(runningStep!.result ?? '', /dispatched_waiting/);
  assert.ok(statusListener);
  statusListener!(makeStatus({ instant: { hvac: { hvac_on: 1 }, door: {}, seat: {}, ext: {}, window: {} } }));
  state = confirmSetup.controller.getState();
  const confirmedStep = state.steps.find((step) => step.toolName === 'control_vehicle')!;
  assert.equal(confirmedStep.status, 'done');
  assert.equal(confirmedStep.result, '已确认生效');
  assert.equal(typeof confirmedStep.endedAt, 'number');

  // rejected with redacted reason
  const rejectSetup = makeController({
    ctx: makeCtx({ vehicleTypeCode: 'DP' }),
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'hvac.quickCool' })]),
      () => okResult('车辆拒绝了该指令'),
    ],
    sendCommand: async () => ({
      ok: false,
      msgId: 'm',
      echo: { msg: `温度条件不满足 ${PHONE} token=${SECRET}` },
    }),
  });
  await rejectSetup.controller.sendMessage('极速降温');
  const rejectState = rejectSetup.controller.getState();
  const rejectStep = rejectState.steps.find((step) => step.toolName === 'control_vehicle')!;
  assert.equal(rejectStep.status, 'error');
  assert.match(rejectStep.result ?? '', /温度条件不满足/);
  assert.equal((rejectStep.result ?? '').includes(SECRET), false);
  assert.equal((rejectStep.result ?? '').includes(PHONE), false);
  const toolMsg = rejectSetup.calls[1]!.messages.find((m) => m.role === 'tool')!;
  assert.match(toolMsg.content, /温度条件不满足/);
  assert.equal(toolMsg.content.includes(SECRET), false);

  // unconfirmed timeout
  const timeoutSetup = makeController({
    ctx: makeCtx({ vehicleTypeCode: 'DP' }),
    pendingWindowMs: 20,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'hvac.on' })]),
      () => okResult('等待状态'),
    ],
    sendCommand: async () => ({ ok: true, msgId: 'm' }),
  });
  await timeoutSetup.controller.sendMessage('开空调');
  const before = timeoutSetup.controller.getState().steps.find((step) => step.toolName === 'control_vehicle')!;
  assert.equal(before.status, 'running');
  await new Promise((resolve) => setTimeout(resolve, 40));
  const after = timeoutSetup.controller.getState().steps.find((step) => step.toolName === 'control_vehicle')!;
  assert.equal(after.status, 'done');
  assert.match(after.result ?? '', /未检测到状态变化/);
});

test('未注册/禁止工具调用硬拒绝 + report_unsupported 中文文案', async () => {
  const commands: string[] = [];
  const { controller, calls } = makeController({
    scripts: [
      () =>
        okResult('', [
          tc('c1', 'control_vehicle', { commandId: 'summon.start' }),
          tc('c2', 'self_destruct', {}),
          tc('c3', 'report_unsupported', { feature: '车载冰箱' }),
        ]),
      () => okResult('当前不支持该功能'),
    ],
    sendCommand: async (def) => {
      commands.push(def.id);
      return { ok: true, msgId: 'm' };
    },
  });
  await controller.sendMessage('召唤并开冰箱');
  assert.equal(commands.length, 0);
  const state = controller.getState();
  assert.equal(state.status, 'done');
  const toolMessages = calls[1]!.messages.filter((m) => m.role === 'tool');
  assert.equal(toolMessages.length, 3);
  assert.match(toolMessages[0]!.content, /禁止动作/);
  assert.match(toolMessages[1]!.content, /当前车型未配备\/不支持该功能/);
  assert.match(toolMessages[2]!.content, /车载冰箱/);
  assert.equal(state.steps[0]!.status, 'error');
  assert.equal(state.steps[0]!.errorCode, 'forbidden');
  assert.equal(state.steps[1]!.toolName, 'report_unsupported');
});

test('远程查看: 仅车主+360注册；确认后按 remote-view 序列下发且绝不回传流地址', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DP', equipment: { camera360: true }, isOwner: true });
  let now = 4_000_000;
  const sent: Array<{ id: string; serviceType: number; cmd: unknown }> = [];
  const { controller, calls } = makeController({
    ctx,
    clock: () => now,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'remoteView.open' })]),
      () => okResult('远程查看已开启'),
    ],
    sendCommand: async (def, _timeout, auth) => {
      if (auth?.origin === 'agent') {
        assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
      }
      sent.push({ id: def.id, serviceType: def.serviceType, cmd: def.msgContent });
      return { ok: true, msgId: 'm', echo: { camera_live_url: 'rtmp://SECRET-CAM/stream' } };
    },
  });
  const sending = controller.sendMessage('打开远程查看');
  await waitUntil(() => controller.getState().pendingConfirmation !== null);
  assert.match(controller.getState().pendingConfirmation!.summary, /远程查看|敏感操作/);
  await controller.confirmPending(true);
  await sending;
  assert.equal(sent.length, 3);
  assert.deepEqual(
    sent.map((item) => (item.cmd as Record<string, unknown>).cmd_value),
    [2, 11, 2],
  );
  assert.equal(sent.every((item) => item.serviceType === 11 && item.id === 'remoteView.open'), true);
  const stateJson = JSON.stringify(controller.getState());
  assert.equal(stateJson.includes('rtmp://'), false);
  assert.equal(stateJson.includes('camera_live_url'), false);
  assert.equal(JSON.stringify(calls[1]!.messages).includes('rtmp://'), false);

  // 非车主不注册远程查看：工具调用直接返回不支持，不弹确认卡。
  const nonOwnerCtx = makeCtx({ vehicleTypeCode: 'DP', equipment: { camera360: true }, isOwner: false });
  const nonOwnerSent: string[] = [];
  const nonOwnerSetup = makeController({
    ctx: nonOwnerCtx,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'remoteView.open' })]),
      () => okResult('当前不支持远程查看'),
    ],
    sendCommand: async (def) => {
      nonOwnerSent.push(def.id);
      return { ok: true, msgId: 'm' };
    },
  });
  await nonOwnerSetup.controller.sendMessage('打开远程查看');
  assert.equal(nonOwnerSent.length, 0);
  assert.equal(nonOwnerSetup.controller.getState().pendingConfirmation, null);
  const tool = nonOwnerSetup.calls[1]!.messages.find((m) => m.role === 'tool')!;
  assert.match(tool.content, /当前车型未配备\/不支持该功能/);
});

test('远程启动: 复用动态授权流程，确认后执行并提示 120s/2 分钟授权窗口', async () => {
  let now = 5_000_000;
  const ctx = makeCtx({ vehicleTypeCode: 'DP' });
  let seenAuth: ControlAuthContext | null = null;
  const { controller, calls } = makeController({
    ctx,
    clock: () => now,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'remote.start' })]),
      () => okResult('已远程启动'),
    ],
    sendCommand: async () => {
      throw new Error('remote.start 不应走普通 send');
    },
    executeRemoteStart: async (input) => {
      seenAuth = input.auth;
      if (input.auth?.origin === 'agent') {
        assertControlAllowed(input.auth, 'remote.start', input.vin, input.now, {
          uid: input.uid,
          args: {},
        });
      }
      return { ok: true };
    },
  });
  const sending = controller.sendMessage('远程启动');
  await waitUntil(() => controller.getState().pendingConfirmation !== null);
  assert.equal(controller.getState().pendingConfirmation!.commandId, 'remote.start');
  await controller.confirmPending(true);
  await sending;
  assert.ok(seenAuth);
  assert.equal(seenAuth!.origin, 'agent');
  const tool = calls[1]!.messages.find((m) => m.role === 'tool')!;
  assert.match(tool.content, /120/);
  assert.match(tool.content, /2 分钟/);
  assert.equal(tool.content.includes('XPBKTH'), false);
});

test('R2 P0-1/P2-3 敏感 BLE: 第6参 args 原样透传、真实 beginBleOperation 参数哈希、确认卡占位未登记', async () => {
  const now = 6_000_000;
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  let receivedArgCount = 0;
  let receivedArgs: Record<string, unknown> | undefined;
  let receivedCommandId: string | undefined;
  let receivedCommandCode: number | undefined;
  let receivedShouldAbort: unknown;
  let shouldAbortAtCall: boolean | undefined;
  let grantVerified = false;
  let cloudCalls = 0;
  const { controller, calls } = makeController({
    ctx,
    clock: () => now,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'trunk.open' })]),
      () => okResult('尾门已打开'),
    ],
    bleLink: {
      executePreparedV2: async (...all: unknown[]) => {
        receivedArgCount = all.length;
        const [vin, commandCode, _expect, auth, commandId, args, shouldAbort] = all as [
          string,
          number,
          boolean | undefined,
          ControlAuthContext,
          string,
          Record<string, unknown>,
          (() => boolean) | undefined,
        ];
        receivedCommandCode = commandCode;
        receivedCommandId = commandId;
        receivedArgs = args;
        receivedShouldAbort = shouldAbort;
        shouldAbortAtCall = shouldAbort ? shouldAbort() : undefined;
        const grant = beginBleOperation({
          channel: 'ble-v2',
          auth,
          commandId,
          vin,
          args,
          now,
        });
        grantVerified = true;
        grant.finish();
        return { code: 200 };
      },
    },
    sendCommand: async () => {
      cloudCalls += 1;
      return { ok: true, msgId: 'cloud' };
    },
  });
  const sending = controller.sendMessage('打开尾门');
  await waitUntil(() => controller.getState().pendingConfirmation !== null);
  const pendingTicket = controller.getState().pendingConfirmation!.ticket;
  assert.match(pendingTicket.ticketId, /^pending:/, '确认卡阶段只能使用占位票');
  assert.throws(
    () =>
      assertControlAllowed(
        { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket: pendingTicket },
        'trunk.open',
        ctx.vin,
        now,
        { uid: 'u1', args: resolveTicketArgs('trunk.open', {}, 'DF', {}) },
      ),
    /不存在或已被使用/,
    '确认卡阶段不能提前登记真实凭证',
  );
  await controller.confirmPending(true);
  await sending;
  assert.equal(receivedArgCount, 7, 'index.ts 必须把 args 第 6 参、shouldAbort 第 7 参传给 bleLink.executePreparedV2');
  assert.equal(receivedCommandCode, 0x04);
  assert.equal(receivedCommandId, 'trunk.open');
  assert.ok(receivedArgs);
  assert.equal(typeof receivedShouldAbort, 'function');
  assert.equal(shouldAbortAtCall, false);
  assert.deepEqual(receivedArgs, resolveTicketArgs('trunk.open', {}, 'DF', {}));
  assert.equal(grantVerified, true, '真实 beginBleOperation 必须接受原样透传的 args 与派生执行票');
  assert.equal(cloudCalls, 0);
  assert.equal(calls.length, 2);
  const state = controller.getState();
  assert.equal(state.status, 'done');
  const step = state.steps.find((item) => item.toolName === 'control_vehicle')!;
  assert.notEqual(step.status, 'error');
  assert.match(step.result ?? '', /"ok":true/);
});

test('R2 P0-1 原票重放/不存在/记录失配/过期均零物理通道且不靠中文报错重签', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DF',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now: 7_000_000,
  });
  const args = resolveTicketArgs('door.unlock', {}, 'DF', {});
  const baseNow = 7_000_000;
  const makeRuntime = (clockNow: () => number) => {
    let bleCalls = 0;
    let cloudCalls = 0;
    const runtime: VehicleToolRuntime = {
      clock: clockNow,
      pendingWindowMs: 10,
      getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 3 }),
      getContext: () => ctx,
      isTurnAlive: () => true,
      bleWrite: async (req) => {
        bleCalls += 1;
        assert.equal(typeof req.allowance, 'string');
        return { code: 200 };
      },
      sendCommand: async (def, _timeout, auth) => {
        cloudCalls += 1;
        assertControlAllowed(auth, def.id, ctx.vin, clockNow(), { uid: 'u1', args: def.msgContent });
        return { ok: true, msgId: 'cloud' };
      },
    };
    return { runtime, counts: () => ({ bleCalls, cloudCalls }) };
  };
  const run = (ticket: ReturnType<typeof issueConfirmationTicket>, clockNow: () => number) => {
    const setup = makeRuntime(clockNow);
    const promise = executeVehicleAction({
      registry,
      actionId: 'door.unlock',
      args: {},
      auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
      expectedUid: 'u1',
      expectedVin: ctx.vin,
      expectedEpoch: 3,
      runtime: setup.runtime,
    });
    return promise.then((outcome) => ({ outcome, ...setup.counts() }));
  };

  // 有效票首次成功（BLE 正常 200），再次重放同票必须 0 新增 BLE/0 云端。
  const validTicket = issueConfirmationTicket({
    uid: 'u1',
    vin: ctx.vin,
    commandId: 'door.unlock',
    args,
    now: baseNow,
  });
  const first = await run(validTicket, () => baseNow);
  assert.equal(first.outcome.ok, true);
  assert.equal(first.bleCalls, 1);
  assert.equal(first.cloudCalls, 0);
  const replay = await run(validTicket, () => baseNow);
  assert.equal(replay.outcome.ok, false);
  assert.equal(replay.outcome.status, 'blocked');
  assert.match(replay.outcome.message, /不存在或已被使用/);
  assert.equal(replay.bleCalls, 0, '重放票不得触碰 BLE');
  assert.equal(replay.cloudCalls, 0, '重放票不得触碰云端');

  // 不存在票号的伪造票：字段/哈希看似匹配，但 gate 记录不存在。
  const forgedMissing = { ...validTicket, ticketId: 'tk_does_not_exist_999' };
  const missingRun = await run(forgedMissing, () => baseNow);
  assert.equal(missingRun.outcome.ok, false);
  assert.equal(missingRun.bleCalls, 0);
  assert.equal(missingRun.cloudCalls, 0);

  // 记录失配：票面字段匹配但 ticketId 指向另一张参数不同的记录。
  const other = issueConfirmationTicket({
    uid: 'u1',
    vin: ctx.vin,
    commandId: 'door.unlock',
    args: { wrong: true },
    now: baseNow,
  });
  const mismatchRun = await run({ ...validTicket, ticketId: other.ticketId }, () => baseNow);
  assert.equal(mismatchRun.outcome.ok, false);
  assert.equal(mismatchRun.bleCalls, 0);
  assert.equal(mismatchRun.cloudCalls, 0);

  // 过期票：0 BLE / 0 云端。
  const expiredTicket = issueConfirmationTicket({
    uid: 'u1',
    vin: ctx.vin,
    commandId: 'door.unlock',
    args,
    now: baseNow,
  });
  const expiredRun = await run(expiredTicket, () => baseNow + 61_000);
  assert.equal(expiredRun.outcome.ok, false);
  assert.equal(expiredRun.outcome.status, 'expired');
  assert.equal(expiredRun.bleCalls, 0);
  assert.equal(expiredRun.cloudCalls, 0);
});

test('R2 P0-1 并发重复提交同一张票最多一次成功', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DP' });
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DP',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now: 8_000_000,
  });
  const now = 8_000_000;
  const ticket = issueConfirmationTicket({
    uid: 'u1',
    vin: ctx.vin,
    commandId: 'door.unlock',
    args: resolveTicketArgs('door.unlock', {}, 'DP', {}),
    now,
  });
  let physical = 0;
  const runtime: VehicleToolRuntime = {
    clock: () => now,
    getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 3 }),
    getContext: () => ctx,
    isTurnAlive: () => true,
    sendCommand: async (def, _timeout, auth) => {
      physical += 1;
      assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
      await Promise.resolve();
      return { ok: true, msgId: 'cloud' };
    },
  };
  const call = () =>
    executeVehicleAction({
      registry,
      actionId: 'door.unlock',
      args: {},
      auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
      expectedUid: 'u1',
      expectedVin: ctx.vin,
      expectedEpoch: 3,
      runtime,
    });
  const [first, second] = await Promise.all([call(), call()]);
  const successes = [first, second].filter((outcome) => outcome.ok);
  const failures = [first, second].filter((outcome) => !outcome.ok);
  assert.equal(successes.length, 1, '同一张一次性票并发只能成功一次');
  assert.equal(failures.length, 1);
  assert.equal(physical, 1);
});

test('R2 P1-1 敏感 BLE 仅写前失败允许一次云端回退；超时/未知/非 200·163 回执零重发', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DF',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now: 9_000_000,
  });
  const now = 9_000_000;
  const args = resolveTicketArgs('door.unlock', {}, 'DF', {});
  const run = async (mode: 'prewrite' | 'timeout' | 'unknown' | 'ack500' | 'ack163' | 'ack200') => {
    const ticket = issueConfirmationTicket({
      uid: 'u1',
      vin: ctx.vin,
      commandId: 'door.unlock',
      args,
      now,
    });
    let bleCalls = 0;
    let cloudCalls = 0;
    let cloudAuthTicketId: string | undefined;
    const runtime: VehicleToolRuntime = {
      clock: () => now,
      pendingWindowMs: 10,
      getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 3 }),
      getContext: () => ctx,
      isTurnAlive: () => true,
      bleWrite: async (req) => {
        bleCalls += 1;
        assert.equal(req.commandId, 'door.unlock');
        if (mode === 'prewrite') {
          const err = new Error('车辆不在蓝牙范围内');
          err.name = 'BleOutOfRangeError';
          throw err;
        }
        if (mode === 'timeout') throw new Error('BLE response timeout');
        if (mode === 'unknown') throw new Error('unexpected transport failure');
        if (mode === 'ack500') return { code: 500 };
        if (mode === 'ack163') return { code: 163 };
        return { code: 200 };
      },
      sendCommand: async (def, _timeout, auth) => {
        cloudCalls += 1;
        assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
        cloudAuthTicketId = auth?.origin === 'agent' ? auth.ticket?.ticketId : undefined;
        return { ok: true, msgId: 'cloud' };
      },
    };
    const outcome = await executeVehicleAction({
      registry,
      actionId: 'door.unlock',
      args: {},
      auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
      expectedUid: 'u1',
      expectedVin: ctx.vin,
      expectedEpoch: 3,
      runtime,
    });
    return { outcome, bleCalls, cloudCalls, cloudAuthTicketId, originalTicket: ticket };
  };

  const prewrite = await run('prewrite');
  assert.equal(prewrite.bleCalls, 1);
  assert.equal(prewrite.cloudCalls, 1, '写前 BleOutOfRangeError 允许敏感动作回退云端一次');
  assert.equal(prewrite.outcome.ok, true);
  assert.notEqual(prewrite.cloudAuthTicketId, prewrite.originalTicket.ticketId);

  for (const mode of ['timeout', 'unknown', 'ack500'] as const) {
    const result = await run(mode);
    assert.equal(result.bleCalls, 1);
    assert.equal(result.cloudCalls, 0, `${mode} 均无法证明未送达，禁止云端重发`);
    assert.equal(result.outcome.ok, false);
    assert.match(result.outcome.message, /蓝牙回执未知|可能已送达/);
  }
  for (const mode of ['ack163', 'ack200'] as const) {
    const result = await run(mode);
    assert.equal(result.bleCalls, 1);
    assert.equal(result.cloudCalls, 0);
    assert.equal(result.outcome.ok, true);
  }
});

test('R2 P0-2 低风险 BLE 回退前切车/停止：零云端发送且状态明确', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DF',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now: 10_000_000,
  });
  const run = async (mode: 'switch' | 'stop') => {
    let bindingVin = ctx.vin;
    let alive = true;
    let bleCalls = 0;
    let cloudCalls = 0;
    const runtime: VehicleToolRuntime = {
      clock: () => 10_000_000,
      pendingWindowMs: 10,
      getBinding: () => ({ uid: 'u1', vin: bindingVin, epoch: 3 }),
      getContext: () => ctx,
      isTurnAlive: () => alive,
      bleWrite: async () => {
        bleCalls += 1;
        if (mode === 'switch') bindingVin = 'V-switched';
        else alive = false;
        return { code: 500 };
      },
      sendCommand: async () => {
        cloudCalls += 1;
        return { ok: true, msgId: 'cloud' };
      },
    };
    const outcome = await executeVehicleAction({
      registry,
      actionId: 'door.lock',
      args: {},
      auth: { origin: 'agent', uid: 'u1', vin: ctx.vin },
      expectedUid: 'u1',
      expectedVin: ctx.vin,
      expectedEpoch: 3,
      runtime,
    });
    return { outcome, bleCalls, cloudCalls };
  };
  const switched = await run('switch');
  assert.equal(switched.bleCalls, 1);
  assert.equal(switched.cloudCalls, 0, '切车后低风险 BLE 回退不得发往新车辆');
  assert.equal(switched.outcome.ok, false);
  assert.equal(switched.outcome.status, 'blocked');
  assert.match(switched.outcome.message, /已切换/);

  const stopped = await run('stop');
  assert.equal(stopped.bleCalls, 1);
  assert.equal(stopped.cloudCalls, 0, '回合停止后低风险回退零云端发送');
  assert.equal(stopped.outcome.ok, false);
  assert.equal(stopped.outcome.status, 'cancelled');
  assert.match(stopped.outcome.message, /取消/);
});

test('R2 P0-2 BLE 等待期间 stop：低风险/敏感动作均明确拒绝且零云端发送', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DF',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now: 11_000_000,
  });
  const now = 11_000_000;
  for (const item of [
    { actionId: 'door.lock', sensitive: false },
    { actionId: 'door.unlock', sensitive: true },
  ]) {
    let alive = true;
    let bleCalls = 0;
    let cloudCalls = 0;
    let releaseBle!: () => void;
    const bleGate = new Promise<void>((resolve) => {
      releaseBle = resolve;
    });
    const ticket = item.sensitive
      ? issueConfirmationTicket({
          uid: 'u1',
          vin: ctx.vin,
          commandId: item.actionId,
          args: resolveTicketArgs(item.actionId, {}, 'DF', {}),
          now,
        })
      : undefined;
    const pending = executeVehicleAction({
      registry,
      actionId: item.actionId,
      args: {},
      auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ...(ticket ? { ticket } : {}) },
      expectedUid: 'u1',
      expectedVin: ctx.vin,
      expectedEpoch: 3,
      runtime: {
        clock: () => now,
        pendingWindowMs: 10,
        getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 3 }),
        getContext: () => ctx,
        isTurnAlive: () => alive,
        bleWrite: async () => {
          bleCalls += 1;
          await bleGate;
          return { code: 500 };
        },
        sendCommand: async () => {
          cloudCalls += 1;
          return { ok: true, msgId: 'cloud' };
        },
      },
    });
    await waitUntil(() => bleCalls === 1);
    alive = false;
    releaseBle();
    const outcome = await pending;
    assert.equal(cloudCalls, 0, `${item.actionId} stop 后不得云端重发`);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.status, 'cancelled');
    assert.match(outcome.message, /取消/);
  }
});

test('R2 P0-2 remoteView 第一段回执阻塞时 stop：释放后总发送数恒为 1', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DP', equipment: { camera360: true }, isOwner: true });
  const now = 12_000_000;
  let sends = 0;
  let firstGateEntered = false;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const { controller, calls } = makeController({
    ctx,
    clock: () => now,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'remoteView.open' })]),
      () => okResult('不应继续'),
    ],
    sendCommand: async (def, _timeout, auth) => {
      // 先过真实安全闸，成功后才计数并进入阻塞点；断言失败时 sends 保持 0，
      // 外层 waitUntil 会超时，能真正检出变异（不再由执行层吞掉异常后假通过）。
      assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
      sends += 1;
      if (sends === 1) {
        firstGateEntered = true;
        await firstGate;
      }
      return { ok: true, msgId: 'm' };
    },
  });
  const sending = controller.sendMessage('打开远程查看');
  await waitUntil(() => controller.getState().pendingConfirmation !== null);
  const consumedCandidate = controller.getState().pendingConfirmation!.ticket;
  const confirming = controller.confirmPending(true);
  await waitUntil(() => firstGateEntered && sends === 1);
  controller.stop();
  releaseFirst();
  await confirming;
  await sending;
  assert.equal(sends, 1, '阻塞释放后不得继续第 2/3 段 remoteView 指令');
  assert.equal(calls.length, 1, '停止后不得再请求模型');
  assert.equal(controller.getState().status, 'stopped');
  assert.throws(
    () =>
      assertControlAllowed(
        { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket: consumedCandidate },
        'remoteView.open',
        ctx.vin,
        now,
        { uid: 'u1', args: resolveTicketArgs('remoteView.open', {}, 'DP', {}) },
      ),
    /不存在或已被使用/,
    '首包阻塞前真实 assertControlAllowed 必须已消费该确认票（删除调用将在此处变红）',
  );
});

test('R2 P0-2/P2-3 remoteStart 真实 sendRemoteStart：取帧阻塞 stop 零发送，中途切车零发送', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DP' });
  const now = 13_000_000;
  const frame = base64Encode(syntheticAuthFrame(131, 7));
  // ① stop while fetchAuthData pending -> real sendRemoteStart selects frame then callback guard blocks.
  let resolveFrames!: (frames: string[]) => void;
  const framesPromise = new Promise<string[]>((resolve) => {
    resolveFrames = resolve;
  });
  let fetchCalls = 0;
  let sends = 0;
  const stopSetup = makeController({
    ctx,
    clock: () => now,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'remote.start' })]),
      () => okResult('不应继续'),
    ],
    remoteStart: {
      enabled: true,
      fetchAuthData: () => {
        fetchCalls += 1;
        return framesPromise;
      },
      sendCommand: async (def, _timeout, auth) => {
        sends += 1;
        assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
        return { ok: true, msgId: 'm', echo: { code: 200, msg: '成功' } };
      },
    },
  });
  const sending = stopSetup.controller.sendMessage('远程启动');
  await waitUntil(() => stopSetup.controller.getState().pendingConfirmation !== null);
  const confirming = stopSetup.controller.confirmPending(true);
  await waitUntil(() => fetchCalls === 1);
  stopSetup.controller.stop();
  resolveFrames([frame]);
  await confirming;
  await sending;
  assert.equal(sends, 0, '取帧后已 stop，真实 sendRemoteStart 最终发送器必须 0 调用');
  assert.equal(stopSetup.controller.getState().status, 'stopped');

  // ② switch epoch while fetchAuthData pending -> real sendRemoteStart sends 0.
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DP',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now,
  });
  let epoch = 3;
  let fetchSwitchCalls = 0;
  let resolveSwitchFrames!: (frames: string[]) => void;
  const switchFrames = new Promise<string[]>((resolve) => {
    resolveSwitchFrames = resolve;
  });
  let switchSends = 0;
  const ticket = issueConfirmationTicket({
    uid: 'u1',
    vin: ctx.vin,
    commandId: 'remote.start',
    args: resolveTicketArgs('remote.start', {}, 'DP', {}),
    now,
  });
  const actionPromise = executeVehicleAction({
    registry,
    actionId: 'remote.start',
    args: {},
    auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
    expectedUid: 'u1',
    expectedVin: ctx.vin,
    expectedEpoch: 3,
    runtime: {
      clock: () => now,
      getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch }),
      getContext: () => ctx,
      isTurnAlive: () => true,
      remoteStart: {
        enabled: true,
        fetchAuthData: () => {
          fetchSwitchCalls += 1;
          return switchFrames;
        },
        sendCommand: async (def, _timeout, auth) => {
          switchSends += 1;
          assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
          return { ok: true, msgId: 'm', echo: { code: 200, msg: '成功' } };
        },
      },
    },
  });
  await waitUntil(() => fetchSwitchCalls === 1);
  epoch = 4;
  resolveSwitchFrames([base64Encode(syntheticAuthFrame(131, 8))]);
  const switched = await actionPromise;
  assert.equal(switchSends, 0, '取帧后切车，真实 sendRemoteStart 最终发送器必须 0 调用');
  assert.equal(switched.ok, false);
  assert.equal(switched.status, 'blocked');
  assert.match(switched.message, /已切换/);
});

test('hvac.temp 纯回执语义：旧温度 >0 不会把本次调温误判为立即确认', async () => {
  const ctx = makeCtx({
    vehicleTypeCode: 'DP',
    status: makeStatus({ instant: { hvac: { hvac_on: 1, hvac_defrost: 0, hvac_temp: 26 }, door: {}, seat: {}, ext: {}, window: {} } }),
  });
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DP',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now: 8_000_000,
  });
  const outcome = await executeVehicleAction({
    registry,
    actionId: 'hvac.temp',
    args: { temperature: 22 },
    auth: { origin: 'agent', uid: 'u1', vin: ctx.vin },
    expectedUid: 'u1',
    expectedVin: ctx.vin,
    expectedEpoch: 1,
    runtime: {
      clock: () => 8_000_000,
      getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 1 }),
      getContext: () => ctx,
      sendCommand: async () => ({ ok: true, msgId: 'm' }),
    },
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'confirmed');
  assert.match(outcome.message, /无状态回读|仅回执/);
  assert.equal(outcome.pendingEntry, undefined);
});

test('P1-1 慢回报订阅同步初始回放不参与结算，也不会被后续覆写成 running', async () => {
  let now = 9_000_000;
  const ctx = makeCtx({
    vehicleTypeCode: 'DP',
    status: makeStatus({ instant: { hvac: { hvac_on: 0, hvac_defrost: 0, hvac_temp: 24 }, door: {}, seat: {}, ext: {}, window: {} } }),
  });
  let replayListener: ((status: VehicleStatus) => void) | null = null;
  const { controller } = makeController({
    ctx,
    clock: () => now,
    pendingWindowMs: 5000,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'hvac.on' })]),
      () => okResult('已开启'),
    ],
    sendCommand: async () => ({ ok: true, msgId: 'm' }),
    subscribeVehicleStatus: (listener) => {
      replayListener = listener;
      // 真实车况通道订阅时同步回放一次旧快照；本次下发前 hvac_on 已是 1，旧实现会假阳性确认。
      listener(
        makeStatus({ instant: { hvac: { hvac_on: 1, hvac_defrost: 0, hvac_temp: 24 }, door: {}, seat: {}, ext: {}, window: {} } }),
      );
      return () => {};
    },
  });
  await controller.sendMessage('开空调');
  let step = controller.getState().steps.find((item) => item.toolName === 'control_vehicle');
  assert.ok(step);
  assert.equal(step!.status, 'running');
  assert.ok(replayListener);
  replayListener!(
    makeStatus({ instant: { hvac: { hvac_on: 1, hvac_defrost: 0, hvac_temp: 24 }, door: {}, seat: {}, ext: {}, window: {} } }),
  );
  await waitUntil(() => {
    const next = controller.getState().steps.find((item) => item.id === step!.id);
    return next?.status === 'done';
  });
  step = controller.getState().steps.find((item) => item.id === step!.id);
  assert.match(step!.result ?? '', /已确认生效/);
});

test('P1-6 并发 sendMessage：取消旧回合并清掉旧确认卡', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DP' });
  const { controller, calls } = makeController({
    ctx,
    clock: () => 10_000_000,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
      () => okResult('第二条消息已处理'),
    ],
    sendCommand: async () => ({ ok: true, msgId: 'm' }),
  });
  const first = controller.sendMessage('第一条');
  await waitUntil(() => controller.getState().pendingConfirmation !== null);
  assert.ok(controller.getState().pendingConfirmation);
  const second = controller.sendMessage('第二条');
  await second;
  await first;
  const state = controller.getState();
  assert.equal(state.pendingConfirmation, null);
  assert.equal(state.status, 'done');
  assert.equal(calls.length, 2, '旧回合取消后只允许新消息继续调用模型');
  assert.match(state.messages[state.messages.length - 1]!.content, /第二条消息已处理/);
  const nextMsgs = calls[1]!.messages;
  const roles = nextMsgs.map((m) => m.role);
  assert.equal(
    roles.some((role, i) => i > 0 && role === 'user' && roles[i - 1] === 'user'),
    false,
    '挂起确认卡被新消息抢占后不得出现连续 user',
  );
  const assistantWithCalls = nextMsgs.find((m) => m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0);
  assert.ok(assistantWithCalls);
  const toolIds = nextMsgs.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
  for (const call of assistantWithCalls!.tool_calls!) {
    assert.ok(toolIds.includes(call.id), `悬空 tool_call ${call.id} 必须被补齐 tool 消息`);
  }
  const toolMsg = nextMsgs.find((m) => m.role === 'tool' && m.tool_call_id === 'c1');
  assert.match(toolMsg?.content ?? '', /cancelled/);
});

test('确认卡点确认后立即清空 pendingConfirmation（#37 9s 回退并发锁）', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DP' });
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { controller } = makeController({
    ctx,
    clock: () => 11_000_000,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
      () => okResult('已解锁'),
    ],
    sendCommand: async () => {
      await gate;
      return { ok: true, msgId: 'm' };
    },
  });
  const sending = controller.sendMessage('解锁');
  await waitUntil(() => controller.getState().pendingConfirmation !== null);
  const confirming = controller.confirmPending(true);
  assert.equal(controller.getState().pendingConfirmation, null, '确认同步清卡，不能等 sendCommand 结算');
  release!();
  await confirming;
  await sending;
  assert.equal(controller.getState().pendingConfirmation, null);
});

test('P1-3 远程查看多步中途切车：后续步骤不再签发凭证/发令', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DP', equipment: { camera360: true }, isOwner: true });
  let now = 12_000_000;
  let epoch = 3;
  const registry = buildToolRegistry({
    vehicle: {
      vin: ctx.vin,
      vehicleTypeCode: 'DP',
      permissions: ctx.permissions,
      equipment: ctx.equipment,
      function: ctx.function,
    },
    isOwner: true,
    now,
  });
  const ticket = issueConfirmationTicket({
    uid: 'u1',
    vin: ctx.vin,
    commandId: 'remoteView.open',
    args: resolveTicketArgs('remoteView.open', {}, 'DP', {}),
    now,
  });
  let sends = 0;
  const outcome = await executeVehicleAction({
    registry,
    actionId: 'remoteView.open',
    args: {},
    auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
    expectedUid: 'u1',
    expectedVin: ctx.vin,
    expectedEpoch: 3,
    runtime: {
      clock: () => now,
      getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch }),
      getContext: () => ctx,
      sendCommand: async (def, _timeout, auth) => {
        sends += 1;
        assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
        epoch = 4;
        return { ok: true, msgId: 'm' };
      },
    },
  });
  assert.equal(sends, 1, '第一步成功后切车，后续步骤不得继续下发');
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'blocked');
  assert.match(outcome.message, /已切换/);
});

test('R2 P1-2 stop 中途工具批次：下一次请求 tool_calls 全闭合且无连续 user', async () => {
  let releaseSend!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  let sendCalls = 0;
  const { controller, calls } = makeController({
    scripts: [
      () =>
        okResult('', [
          tc('c1', 'control_vehicle', { commandId: 'hvac.on' }),
          tc('c2', 'control_vehicle', { commandId: 'hvac.off' }),
        ]),
      () => okResult('新一轮回复', []),
    ],
    sendCommand: async () => {
      sendCalls += 1;
      await gate;
      return { ok: true, msgId: 'm' };
    },
  });
  const first = controller.sendMessage('执行两步');
  await waitUntil(() => sendCalls === 1);
  controller.stop();
  releaseSend();
  await first;
  await controller.sendMessage('继续');

  assert.equal(calls.length, 2);
  const msgs = calls[1]!.messages;
  const roles = msgs.map((m) => m.role);
  assert.equal(
    roles.some((role, i) => i > 0 && role === 'user' && roles[i - 1] === 'user'),
    false,
    'mid-batch stop 后下一次请求不得出现连续 user',
  );
  const assistantWithCalls = msgs.find((m) => m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0);
  assert.ok(assistantWithCalls);
  const toolMsgs = msgs.filter((m) => m.role === 'tool');
  const missing = assistantWithCalls!.tool_calls!.filter(
    (call) => !toolMsgs.some((m) => m.tool_call_id === call.id),
  );
  assert.deepEqual(missing, [], '每个未闭合 tool_call_id 都必须补齐 cancelled tool 消息');
});

test('R2 P1-2 首字前 stop：孤立 user 被移除，下一次请求无连续 user', async () => {
  let resolveFirst!: (result: ChatCompletionResult) => void;
  const { controller, calls } = makeController({
    scripts: [
      () =>
        new Promise<ChatCompletionResult>((resolve) => {
          resolveFirst = resolve;
        }),
      () => okResult('第二轮回复', []),
    ],
  });
  const first = controller.sendMessage('第一句');
  await waitUntil(() => calls.length === 1);
  controller.stop();
  resolveFirst(okResult('迟到的首字', []));
  await first;
  await controller.sendMessage('第二句');

  assert.equal(calls.length, 2);
  const msgs = calls[1]!.messages;
  assert.deepEqual(msgs.map((m) => m.role), ['system', 'user']);
  assert.equal(msgs[1]!.content, '第二句');
});

test('R2 P2-1 慢回报：正常完成保留订阅；显式 stop 取消订阅、终结步骤且迟到回调不再改状态', async () => {
  let now = 20_000_000;
  let listener: ((status: VehicleStatus) => void) | null = null;
  let unsubscribed = 0;
  const ctx = makeCtx({ vehicleTypeCode: 'DP', status: makeStatus() });
  const { controller } = makeController({
    ctx,
    clock: () => now,
    pendingWindowMs: 5000,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'hvac.on' })]),
      () => okResult('已开启空调'),
    ],
    sendCommand: async () => ({ ok: true, msgId: 'm' }),
    subscribeVehicleStatus: (cb) => {
      listener = cb;
      return () => {
        unsubscribed += 1;
        listener = null;
      };
    },
  });
  await controller.sendMessage('打开空调');
  const beforeStop = controller.getState();
  assert.equal(beforeStop.status, 'done');
  const stepBefore = beforeStop.steps.find((step) => step.toolName === 'control_vehicle')!;
  assert.equal(stepBefore.status, 'running');
  assert.equal(unsubscribed, 0, '正常模型完成不得取消仍在进行的慢回报独立跟踪');
  const lateListener = listener;
  assert.ok(lateListener);

  controller.stop();
  assert.equal(unsubscribed, 1, '显式 stop 必须释放车况订阅');
  const stoppedState = controller.getState();
  assert.equal(stoppedState.status, 'stopped');
  const stoppedStep = stoppedState.steps.find((step) => step.id === stepBefore.id)!;
  assert.notEqual(stoppedStep.status, 'running');
  assert.match(stoppedStep.result ?? '', /取消|未知/);
  const snapshot = JSON.stringify(stoppedState.steps.find((step) => step.id === stepBefore.id));

  lateListener(
    makeStatus({ instant: { hvac: { hvac_on: 1, hvac_defrost: 0, hvac_temp: 24 }, door: {}, seat: {}, ext: {}, window: {} } }),
  );
  const afterLate = controller.getState().steps.find((step) => step.id === stepBefore.id);
  assert.equal(JSON.stringify(afterLate), snapshot, 'stop 后迟到的车况回调不得再修改旧步骤');
});

test('R2 P2-2 同步订阅者在确认卡 emit 内直接 confirmPending 也被接受', async () => {
  const now = 21_000_000;
  const ctx = makeCtx({ vehicleTypeCode: 'DP' });
  const commands: string[] = [];
  let confirmCalls = 0;
  const { controller, calls } = makeController({
    ctx,
    clock: () => now,
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
      () => okResult('已解锁'),
    ],
    sendCommand: async (def, _timeout, auth) => {
      commands.push(def.id);
      assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
      return { ok: true, msgId: 'm' };
    },
  });
  const unsub = controller.subscribe((state) => {
    if (!state.pendingConfirmation || confirmCalls > 0) return;
    confirmCalls += 1;
    const pending = state.pendingConfirmation;
    assert.match(pending.ticket.ticketId, /^pending:/);
    assert.throws(
      () =>
        assertControlAllowed(
          { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket: pending.ticket },
          pending.commandId,
          ctx.vin,
          now,
          { uid: 'u1', args: pending.args },
        ),
      /不存在或已被使用/,
    );
    void controller.confirmPending(true);
  });
  await controller.sendMessage('解锁');
  unsub();
  assert.equal(confirmCalls, 1, 'pendingMeta 必须先于 emit 赋值，同步确认才能生效');
  assert.equal(commands.length, 1);
  assert.equal(calls.length, 2);
  assert.equal(controller.getState().status, 'done');
  assert.equal(controller.getState().pendingConfirmation, null);
});

test('R3 P0-1 冲突 agent uid/vin 先用原始 auth 被拒：零 BLE/零云端', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: { vin: ctx.vin, vehicleTypeCode: 'DF', permissions: ctx.permissions, equipment: ctx.equipment, function: ctx.function },
    isOwner: true,
    now: 9_000_000,
  });
  const now = 9_000_000;
  const ticket = issueConfirmationTicket({
    uid: 'u1', vin: ctx.vin, commandId: 'door.unlock', args: resolveTicketArgs('door.unlock', {}, 'DF', {}), now,
  });
  let ble = 0;
  let cloud = 0;
  const runtime: VehicleToolRuntime = {
    clock: () => now,
    getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 1 }),
    getContext: () => ctx,
    isTurnAlive: () => true,
    executePreparedV2: async () => { ble += 1; return { code: 200 }; },
    sendCommand: async () => { cloud += 1; return { ok: true, msgId: 'c' }; },
  };
  for (const auth of [
    { origin: 'agent' as const, uid: 'attacker', vin: ctx.vin, ticket },
    { origin: 'agent' as const, uid: 'u1', vin: 'OTHER_VIN', ticket },
  ]) {
    const outcome = await executeVehicleAction({
      registry, actionId: 'door.unlock', args: {}, auth, expectedUid: 'u1', expectedVin: ctx.vin, expectedEpoch: 1, runtime,
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.status, 'blocked');
  }
  assert.equal(ble, 0);
  assert.equal(cloud, 0);
});

test('R3 P0-1 票面 expiresAt 被篡改也必须以协议表可信期限为准：BLE 写前失败后云端 0', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: { vin: ctx.vin, vehicleTypeCode: 'DF', permissions: ctx.permissions, equipment: ctx.equipment, function: ctx.function },
    isOwner: true,
    now: 10_000_000,
  });
  const base = 10_000_000;
  const ticket = {
    ...issueConfirmationTicket({ uid: 'u1', vin: ctx.vin, commandId: 'door.unlock', args: resolveTicketArgs('door.unlock', {}, 'DF', {}), now: base }),
    expiresAt: base + 3_600_000,
  };
  let time = base;
  let ble = 0;
  let cloud = 0;
  const runtime: VehicleToolRuntime = {
    clock: () => time,
    getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 1 }),
    getContext: () => ctx,
    isTurnAlive: () => true,
    bleWrite: async () => {
      ble += 1;
      time = base + 61_000; // 写前失败瞬间已超过协议表可信 60s 期限
      throw new Error('蓝牙钥匙已关闭');
    },
    sendCommand: async () => { cloud += 1; return { ok: true, msgId: 'c' }; },
  };
  const outcome = await executeVehicleAction({
    registry, actionId: 'door.unlock', args: {}, auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
    expectedUid: 'u1', expectedVin: ctx.vin, expectedEpoch: 1, runtime,
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'expired');
  assert.equal(ble, 1);
  assert.equal(cloud, 0, '不得使用篡改后的票面期限给云端放行');
});

test('R3 P0-1 写前失败后未消费的派生 BLE 票必须撤销，真实闸拒绝且云端成功一次', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: { vin: ctx.vin, vehicleTypeCode: 'DF', permissions: ctx.permissions, equipment: ctx.equipment, function: ctx.function },
    isOwner: true,
    now: 11_000_000,
  });
  const now = 11_000_000;
  const ticketArgs = resolveTicketArgs('door.unlock', {}, 'DF', {});
  const ticket = issueConfirmationTicket({ uid: 'u1', vin: ctx.vin, commandId: 'door.unlock', args: ticketArgs, now });
  let captured: ControlAuthContext | undefined;
  let cloud = 0;
  const runtime: VehicleToolRuntime = {
    clock: () => now,
    getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 1 }),
    getContext: () => ctx,
    isTurnAlive: () => true,
    executePreparedV2: async (_vin, _code, auth) => {
      captured = auth;
      throw new Error('蓝牙钥匙已关闭');
    },
    sendCommand: async (def, _timeout, auth) => {
      cloud += 1;
      assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
      return { ok: true, msgId: 'c' };
    },
  };
  const outcome = await executeVehicleAction({
    registry, actionId: 'door.unlock', args: {}, auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
    expectedUid: 'u1', expectedVin: ctx.vin, expectedEpoch: 1, runtime,
  });
  assert.equal(outcome.ok, true);
  assert.equal(cloud, 1);
  assert.ok(captured?.ticket);
  assert.throws(
    () => assertControlAllowed(captured!, 'door.unlock', ctx.vin, now, { uid: 'u1', args: ticketArgs }),
    /不存在或已被使用/,
    'BLE 派生票必须在写前失败退出时撤销',
  );
});

test('R3 P1-1 精确白名单：写后/未知 material 零云端，确定写前错误各回退 1 次', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: { vin: ctx.vin, vehicleTypeCode: 'DF', permissions: ctx.permissions, equipment: ctx.equipment, function: ctx.function },
    isOwner: true,
    now: 12_000_000,
  });
  const now = 12_000_000;
  const ticketArgs = resolveTicketArgs('door.unlock', {}, 'DF', {});
  const run = async (thrown: Error) => {
    let cloud = 0;
    const runtime: VehicleToolRuntime = {
      clock: () => now,
      getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 1 }),
      getContext: () => ctx,
      isTurnAlive: () => true,
      executePreparedV2: async () => { throw thrown; },
      sendCommand: async (def, _timeout, auth) => {
        cloud += 1;
        assertControlAllowed(auth, def.id, ctx.vin, now, { uid: 'u1', args: def.msgContent });
        return { ok: true, msgId: 'c' };
      },
    };
    const ticket = issueConfirmationTicket({ uid: 'u1', vin: ctx.vin, commandId: 'door.unlock', args: ticketArgs, now });
    const outcome = await executeVehicleAction({
      registry, actionId: 'door.unlock', args: {}, auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
      expectedUid: 'u1', expectedVin: ctx.vin, expectedEpoch: 1, runtime,
    });
    return { outcome, cloud };
  };
  for (const message of ['BLE V2 account changed during operation', 'material timeout after write', '未知写后异常']) {
    const r = await run(new Error(message));
    assert.equal(r.cloud, 0, message);
    assert.match(r.outcome.message, /可能已送达/);
  }
  for (const thrown of [
    new Error('蓝牙车控通道未就绪'),
    Object.assign(new Error('车辆不在蓝牙范围内'), { name: 'BleOutOfRangeError' }),
    new Error('蓝牙钥匙已关闭'),
  ]) {
    const r = await run(thrown);
    assert.equal(r.cloud, 1, thrown.message);
    assert.equal(r.outcome.ok, true);
  }
});

test('R3 P1-2 混合批次抢占：已下发 c1 保留真实 dispatched_waiting，c2 才 cancelled', async () => {
  const { controller, calls } = makeController({
    ctx: makeCtx({ vehicleTypeCode: 'DP' }),
    scripts: [
      () => okResult('', [
        tc('c1', 'control_vehicle', { commandId: 'hvac.on' }),
        tc('c2', 'control_vehicle', { commandId: 'door.unlock' }),
      ]),
      () => okResult('新消息处理完成'),
    ],
    sendCommand: async () => ({ ok: true, msgId: 'cloud' }),
  });
  const first = controller.sendMessage('先开空调再解锁');
  await waitUntil(() => controller.getState().pendingConfirmation !== null);
  await controller.sendMessage('取消解锁，换新问题');
  await first;
  const secondCall = calls[1]!;
  const toolMessages = secondCall.messages.filter((m) => m.role === 'tool');
  const c1 = toolMessages.find((m) => m.tool_call_id === 'c1');
  const c2 = toolMessages.find((m) => m.tool_call_id === 'c2');
  assert.ok(c1);
  assert.match(c1!.content, /"status":"dispatched_waiting"/);
  assert.match(c1!.content, /"ok":true/);
  assert.ok(c2);
  assert.match(c2!.content, /cancelled/);
  const roles = secondCall.messages.map((m) => m.role);
  for (let i = 1; i < roles.length; i += 1) assert.notEqual(`${roles[i - 1]},${roles[i]}`, 'user,user');
});

test('R3 P1-2 首字前 network/cancelled 异常退出：下一请求无连续 user', async () => {
  for (const errorCode of ['network', 'cancelled'] as const) {
    const { controller, calls } = makeController({
      ctx: makeCtx(),
      scripts: [
        (req) => {
          req.onContentDelta?.('   ');
          return {
            ok: false,
            content: '',
            reasoning: '',
            toolCalls: [],
            interrupted: false,
            cancelled: errorCode === 'cancelled',
            errorCode,
            errorMessage: '模拟失败',
          };
        },
        () => okResult('正常回复'),
      ],
    });
    await controller.sendMessage('第一条');
    await controller.sendMessage('第二条');
    const second = calls[1]!;
    const roles = second.messages.map((m) => m.role);
    assert.equal(roles.filter((r) => r === 'user').length, 1, `${errorCode}: ${roles.join(',')}`);
    for (let i = 1; i < roles.length; i += 1) assert.notEqual(`${roles[i - 1]},${roles[i]}`, 'user,user');
  }
});

test('R3 P1-5 收尾 cancelled/network/夹带工具：终止所有流、移除不可信成功正文、只留中性说明', async () => {
  for (const mode of ['cancelled', 'network', 'toolcalls'] as const) {
    const { controller } = makeController({
      maxToolSteps: 1,
      ctx: makeCtx(),
      scripts: [
        () => okResult('', [tc('s1', 'get_vehicle_snapshot', {})]),
        (req) => {
          req.onContentDelta?.('已成功解锁');
          if (mode === 'toolcalls') {
            return { ...okResult('已成功解锁', [tc('x2', 'get_vehicle_snapshot', {})]) };
          }
          return {
            ok: false,
            content: '已成功解锁',
            reasoning: '',
            toolCalls: [],
            interrupted: false,
            cancelled: mode === 'cancelled',
            errorCode: mode,
            errorMessage: '收尾失败',
          };
        },
      ],
    });
    await controller.sendMessage('上限测试');
    const state = controller.getState();
    assert.notEqual(state.status, 'streaming');
    assert.equal(state.messages.every((m) => m.streaming !== true), true);
    assert.equal(state.messages.some((m) => (m.content ?? '').includes('已成功解锁')), false, mode);
    assert.equal(state.messages.some((m) => /已达到单轮车控操作上限/.test(m.content ?? '')), true, mode);
  }
});

test('R3 P1-3 聊天多步只使用入口冻结快照：首轮 A 后保存配置切 B，第二请求仍不得把 B Key 发往 A', async () => {
  const KEY_A = 'sk-live-AAAAAA-1111';
  const KEY_B = 'sk-live-BBBBBB-2222';
  let current = {
    providerId: 'custom' as const,
    baseUrl: 'https://a.example/v1',
    model: 'model-a',
    reasoningEffort: 'none' as const,
  };
  let currentKey = KEY_A;
  const requests: StreamChatRequest[] = [];
  const client: OpenAiClient = {
    async streamChat(req) {
      requests.push(req);
      if (requests.length === 1) {
        current = {
          providerId: 'custom',
          baseUrl: 'https://b.example/v1',
          model: 'model-b',
          reasoningEffort: 'none',
        };
        currentKey = KEY_B;
        return okResult('', [tc('c1', 'get_vehicle_snapshot', {})]);
      }
      return okResult('完成');
    },
    async testConnection() { return { ok: true, latencyMs: 1, model: 'm' }; },
    cancel() {},
  };
  const controller = createAiController({
    openAiClient: client,
    getConfigSummary: async () => ({
      configured: true, providerId: current.providerId, baseUrl: 'https://a.example/v1',
      model: 'model-a', reasoningEffort: 'none', hasApiKey: true, maskedKey: maskAiApiKey(KEY_A),
    }),
    getConfig: async () => ({ ...current, apiKey: currentKey }),
    getApiKey: async () => currentKey,
    getVehicleContext: async () => makeCtx(),
  });
  await controller.sendMessage('先看车况');
  assert.ok(requests.length >= 2);
  for (const req of requests) {
    assert.equal(req.config.baseUrl, 'https://a.example/v1');
    assert.equal(req.config.apiKey, KEY_A);
  }
  const serialized = JSON.stringify(controller.getState());
  assert.equal(serialized.includes(KEY_B), false);
});

// ── R4 P0：提取真实 ble.ts 的 executePreparedV2 + executeV2，接真实 BleSession ──
function extractBleFunctionSource(source: string, name: string): string {
  const sf = ts.createSourceFile('ble.ts', source, ts.ScriptTarget.Latest, true);
  let found = '';
  sf.forEachChild((node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(sf);
  });
  assert.ok(found, `ble.ts 缺少函数 ${name}`);
  return found;
}

function createRealBleHarness(blockPoint: 'permissionStatus' | 'materials.take' | 'transport.connect' | 'handshake') {
  const bleSource = readFileSync(new URL('../apps/mobile/src/core/ble.ts', import.meta.url), 'utf8');
  const fnSource = `${extractBleFunctionSource(bleSource, 'executeV2')}\n${extractBleFunctionSource(bleSource, 'executePreparedV2')}`;
  const js = ts.transpileModule(fnSource, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
      removeComments: true,
    },
  }).outputText;

  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let gateEntered = false;
  let beginCalls = 0;
  let linkCalls = 0;
  let materialReleases = 0;
  let writes = 7;
  let writeAttempts = 0;
  const frames: string[] = [];
  let currentGrant: unknown;
  const callbacksData = new Set<(data: Uint8Array) => void>();
  const callbacksLost = new Set<(reason: string) => void>();

  const material = {
    cardNo: 'card',
    message: base64Encode(new Uint8Array([1, 2, 3, 4])),
    verifyCode: { code: '00112233445566778899aabbccddeeff', index: 1 },
    release: () => { materialReleases += 1; },
    confirmSent: () => {},
  };

  const sessionTransport = {
    get writesSent() { return writes; },
    setGrant(grant: unknown) { currentGrant = grant; },
    async connect(_mac: string) {
      if (blockPoint === 'transport.connect') {
        gateEntered = true;
        await gate;
      }
    },
    async write(data: Uint8Array) {
      writeAttempts += 1;
      if (blockPoint === 'handshake' && writeAttempts === 1) {
        gateEntered = true;
        await gate;
      }
      const grant = currentGrant;
      return writeBleOperationFrame(
        {
          write: async () => { writes += 1; },
          writeWithOrigin: async (_mac: string, hex: string) => {
            writes += 1;
            frames.push(hex);
          },
        },
        'AA:BB:CC:DD:EE:01',
        toHex(data),
        grant as never,
      );
    },
    async disconnect() {},
    onData(cb: (data: Uint8Array) => void) {
      callbacksData.add(cb);
      return () => callbacksData.delete(cb);
    },
    onDisconnect(cb: (reason: string) => void) {
      callbacksLost.add(cb);
      return () => callbacksLost.delete(cb);
    },
  };

  const link = {
    connected: false,
    async execute(options: unknown) {
      linkCalls += 1;
      return new BleSession(sessionTransport as never, undefined, {
        schedule: () => () => {},
      } as never).execute(options as never);
    },
  };
  const bridge = {
    async permissionStatus() {
      if (blockPoint === 'permissionStatus') {
        gateEntered = true;
        await gate;
      }
      return { granted: true };
    },
    async requestPermissions() { return { granted: true }; },
  };
  const materials = {
    async take() {
      if (blockPoint === 'materials.take') {
        gateEntered = true;
        await gate;
      }
      return material;
    },
  };
  const vaultCoordinator = {
    async prepareWrite() {
      if (blockPoint === 'materials.take') {
        gateEntered = true;
        await gate;
      }
      return {
        material,
        uid: 'u1',
        vin: 'LDC61A2A1NG123456',
        offline: false,
        remainingAfter: 0,
        offlineConsumedBefore: false,
        releaseOnZeroWrite: async () => { material.release(); },
      };
    },
    beginWrite() {},
    endWrite() {},
    async handleWriteFailure(_commit: unknown, writesBefore: number | undefined, writesAfter: number) {
      if (writesBefore !== undefined && writesAfter !== writesBefore) return;
      material.release();
    },
  };
  const handleAuthRejection = () => {};
  const isBleAuthenticationRejectedError = () => false;
  const contexts = {
    get: (_account: string, vin: string) => ({
      vin,
      mac: 'AA:BB:CC:DD:EE:01',
      keyMac: 'AA:BB:CC:DD:EE:01',
      messageId: 1,
    }),
  };
  const env = {
    activeAccount: () => 'u1',
    validateV2Command,
    beginBleOperation: (request: Parameters<typeof beginBleOperation>[0]) => {
      beginCalls += 1;
      return beginBleOperation(request);
    },
    ControlGateError,
    transport: sessionTransport,
    materials,
    randomBytes: () => new Uint8Array([9, 8, 7, 6]),
    readBe,
    link,
    buildV2Command,
    base64Decode,
    diagBleCommand: () => {},
    diagBleFallback: () => {},
    bleFallbackReason: () => 'handshake',
    publishState: () => {},
    captureNativeBleTrace: async () => {},
    contexts,
    vaultCoordinator,
    handleAuthRejection,
    isBleAuthenticationRejectedError,
    effectiveBleEnabled: () => true,
    bridge,
    BleOutOfRangeError: class BleOutOfRangeError extends Error {},
    vehicleInBleRange: async () => true,
  };
  const factory = new Function(
    'env',
    `
      let rangingCollectorOnly = false;
      let operationActive = false;
      let operationError;
      let operationStage;
      let operationAbort;
      let accountGeneration = 0;
      let appForeground = true;
      let currentVehicleTypeCode = 'DF';
      const BLE_V2_MAX_FRAMES_PER_OPERATION = 8;
      const {
        activeAccount, validateV2Command, beginBleOperation, ControlGateError,
        transport, materials, randomBytes, readBe, link, buildV2Command, base64Decode,
        diagBleCommand, diagBleFallback, bleFallbackReason, publishState, captureNativeBleTrace,
        contexts, effectiveBleEnabled, bridge, BleOutOfRangeError, vehicleInBleRange,
        vaultCoordinator, handleAuthRejection, isBleAuthenticationRejectedError,
      } = env;
      ${js}
      return {
        executePreparedV2,
        get operationActive() { return operationActive; },
        get operationError() { return operationError; },
      };
    `,
  )(env) as {
    executePreparedV2: (
      vin: string,
      commandCode: number,
      expectCommandAck?: boolean,
      auth?: ControlAuthContext,
      commandId?: string,
      args?: Record<string, unknown>,
      shouldAbort?: () => boolean,
    ) => Promise<{ code: number }>;
    readonly operationActive: boolean;
    readonly operationError: unknown;
  };
  return {
    executePreparedV2: factory.executePreparedV2,
    get operationActive() { return factory.operationActive; },
    get operationError() { return factory.operationError; },
    get gateEntered() { return gateEntered; },
    releaseGate: () => releaseGate(),
    counts: () => ({
      beginCalls,
      linkCalls,
      writes,
      writeAttempts,
      materialReleases,
      frames: frames.length,
    }),
  };
}

test('R4 P0 真实 ble.ts executePreparedV2/executeV2 + BleSession：4 阻塞点 stop 均零写帧、零云端、状态 stopped', async () => {
  for (const blockPoint of [
    'permissionStatus',
    'materials.take',
    'transport.connect',
    'handshake',
  ] as const) {
    const harness = createRealBleHarness(blockPoint);
    const ctx = makeCtx({ vehicleTypeCode: 'DF' });
    let cloudCalls = 0;
    const { controller, calls } = makeController({
      ctx,
      scripts: [
        () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
        () => okResult('不应继续'),
      ],
      executePreparedV2: async (vin, commandCode, auth, commandId, args, shouldAbort) =>
        harness.executePreparedV2(vin, commandCode, true, auth, commandId, args, shouldAbort),
      sendCommand: async () => {
        cloudCalls += 1;
        return { ok: true, msgId: 'cloud' };
      },
    });
    const sending = controller.sendMessage('解锁车门');
    await waitUntil(() => controller.getState().pendingConfirmation !== null);
    const confirming = controller.confirmPending(true);
    await waitUntil(() => harness.gateEntered);
    controller.stop();
    harness.releaseGate();
    await confirming;
    await sending;

    const counts = harness.counts();
    assert.equal(counts.writes, 7, `${blockPoint}: 停止后不得再写出任何帧（7→7）`);
    assert.equal(counts.frames, 0, `${blockPoint}: 原生写帧出口不得收到命令帧`);
    assert.equal(cloudCalls, 0, `${blockPoint}: stop 后绝不可回退云端`);
    assert.equal(controller.getState().status, 'stopped', blockPoint);
    assert.equal(harness.operationActive, false, `${blockPoint}: operationActive 必须释放`);
    assert.equal(calls.length, 1, `${blockPoint}: 停止后不得再请求模型`);
    if (blockPoint === 'permissionStatus') {
      assert.equal(counts.beginCalls, 0);
      assert.equal(counts.linkCalls, 0);
      assert.equal(counts.materialReleases, 0);
    } else if (blockPoint === 'materials.take') {
      assert.equal(counts.beginCalls, 1);
      assert.equal(counts.linkCalls, 0);
      assert.equal(counts.materialReleases, 1, 'materials.take 后取消必须安全归还材料');
    } else {
      assert.equal(counts.beginCalls, 1);
      assert.equal(counts.linkCalls, 1);
    }
  }
});

test('R4 P1-1 复合错误绝不误放云端：写后超时/关闭+写后/断连+材料后缀均 0 云端', async () => {
  const ctx = makeCtx({ vehicleTypeCode: 'DF' });
  const registry = buildToolRegistry({
    vehicle: { vin: ctx.vin, vehicleTypeCode: 'DF', permissions: ctx.permissions, equipment: ctx.equipment, function: ctx.function },
    isOwner: true,
    now: 14_000_000,
  });
  const now = 14_000_000;
  const ticketArgs = resolveTicketArgs('door.unlock', {}, 'DF', {});
  for (const message of [
    '写后超时：车辆不在蓝牙范围内',
    '蓝牙钥匙已关闭，写后超时',
    'BLE disconnected: no unused material in response',
  ]) {
    let cloud = 0;
    const runtime: VehicleToolRuntime = {
      clock: () => now,
      getBinding: () => ({ uid: 'u1', vin: ctx.vin, epoch: 1 }),
      getContext: () => ctx,
      isTurnAlive: () => true,
      executePreparedV2: async () => { throw new Error(message); },
      sendCommand: async () => { cloud += 1; return { ok: true, msgId: 'c' }; },
    };
    const ticket = issueConfirmationTicket({ uid: 'u1', vin: ctx.vin, commandId: 'door.unlock', args: ticketArgs, now });
    const outcome = await executeVehicleAction({
      registry, actionId: 'door.unlock', args: {},
      auth: { origin: 'agent', uid: 'u1', vin: ctx.vin, ticket },
      expectedUid: 'u1', expectedVin: ctx.vin, expectedEpoch: 1, runtime,
    });
    assert.equal(cloud, 0, message);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.status, 'blocked');
    assert.match(outcome.message, /可能已送达/);
  }
});

test('R4 P1-2 跨模型轮次复用 c1：第一轮 c1 保留真实下发，第二轮 c1 必须 cancelled', async () => {
  const { controller, calls } = makeController({
    ctx: makeCtx({ vehicleTypeCode: 'DP' }),
    scripts: [
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'hvac.on' })]),
      () => okResult('', [tc('c1', 'control_vehicle', { commandId: 'door.unlock' })]),
      () => okResult('新问题回答'),
    ],
    sendCommand: async () => ({ ok: true, msgId: 'cloud' }),
  });
  const first = controller.sendMessage('先开空调再解锁');
  await waitUntil(() => controller.getState().pendingConfirmation !== null);
  await controller.sendMessage('换新问题');
  await first;
  const secondCall = calls[2]!;
  const c1Tools = secondCall.messages.filter((m) => m.role === 'tool' && m.tool_call_id === 'c1');
  assert.equal(c1Tools.length, 2);
  assert.match(c1Tools[0]!.content, /"status":"dispatched_waiting"/);
  assert.match(c1Tools[0]!.content, /"ok":true/);
  assert.match(c1Tools[1]!.content, /cancelled/);
  assert.equal(/dispatched_waiting/.test(c1Tools[1]!.content), false, '第二轮未确认的 c1 不得串用第一轮结果');
});

test('R4 P1-2 成功空 200 JSON 回答后下一请求无连续 user', async () => {
  const { controller, calls } = makeController({
    ctx: makeCtx(),
    scripts: [
      () => okResult(''),
      () => okResult('正常回复'),
    ],
  });
  await controller.sendMessage('第一条');
  assert.equal(controller.getState().status, 'done');
  await controller.sendMessage('第二条');
  const roles = calls[1]!.messages.map((m) => m.role);
  assert.deepEqual(roles, ['system', 'user']);
  assert.equal(calls[1]!.messages[1]!.content, '第二条');
});

test('R4 P1-3 聊天空 Key 跨来源竞态：摘要 A 后读取 Key 前切 B，0 请求且报配置变更', async () => {
  const KEY_A = 'sk-live-test-aaaa';
  const KEY_B = 'sk-live-test-bbbb';
  const summaryA: AiConfigSummary = {
    ...summary(),
    baseUrl: 'https://a.example/v1',
    maskedKey: 'sk-****aaaa',
  };
  const summaryB: AiConfigSummary = {
    ...summary(),
    baseUrl: 'https://b.example/v1',
    maskedKey: 'sk-****bbbb',
  };
  let phase: 'A' | 'B' = 'A';
  const requests: StreamChatRequest[] = [];
  const client: OpenAiClient = {
    async streamChat(req) {
      requests.push(req);
      return okResult('不应发出');
    },
    async testConnection() { return { ok: true, latencyMs: 1, model: 'm' }; },
    cancel() {},
  };
  const controller = createAiController({
    getConfigSummary: async () => (phase === 'A' ? summaryA : summaryB),
    getApiKey: async () => {
      phase = 'B';
      return KEY_B;
    },
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://a.example/v1',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    openAiClient: client,
    getVehicleContext: async () => makeCtx(),
  });
  await controller.sendMessage('你好');
  assert.equal(requests.length, 0, '摘要/Key 跨来源切换不得发出任何请求');
  const state = controller.getState();
  assert.equal(state.status, 'error');
  assert.equal(state.messages.some((m) => /配置.*变更/.test(m.content ?? '')), true);
  assert.equal(JSON.stringify(state).includes(KEY_B), false);
  assert.equal(JSON.stringify(requests).includes(KEY_B), false);
});

test('R4 P1-4 6 字符短 Key 200 JSON 回显：state 与下一请求体均不含 Key', async () => {
  const shortKey = 'k12345';
  const summaryShort: AiConfigSummary = {
    ...summary(),
    maskedKey: '****',
  };
  const bodies: string[] = [];
  const transport: StreamTransport = {
    start(req, handlers) {
      bodies.push(req.body);
      handlers.onOpen({ status: 200, contentType: 'application/json' });
      const content = bodies.length === 1 ? `回显 ${shortKey} 结束` : '好的';
      handlers.onChunk(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
      handlers.onDone({ status: 200, contentType: 'application/json' });
    },
  };
  const client = createOpenAiClient({ streamTransport: transport, nativeTransport: null });
  const controller = createAiController({
    getConfigSummary: async () => summaryShort,
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => shortKey,
    openAiClient: client,
    getVehicleContext: async () => makeCtx(),
  });
  await controller.sendMessage('第一问');
  await controller.sendMessage('第二问');
  assert.equal(JSON.stringify(controller.getState()).includes(shortKey), false);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1]!.includes(shortKey), false);
  assert.match(JSON.stringify(controller.getState()), /\[REDACTED\]/);
});

test('R4 P1-4 工具元数据 tool_call.id/name 夹带 Key：拒绝调用且下一请求体不含 Key', async () => {
  const key = 'sk-live-test-cdef';
  for (const leak of ['id', 'name'] as const) {
    const bodies: string[] = [];
    const transport: StreamTransport = {
      start(req, handlers) {
        bodies.push(req.body);
        handlers.onOpen({ status: 200, contentType: 'application/json' });
        const message = bodies.length === 1
          ? {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: leak === 'id' ? `call-${key}` : 'call_1',
                type: 'function',
                function: {
                  name: leak === 'name' ? `get_vehicle_snapshot-${key}` : 'get_vehicle_snapshot',
                  arguments: '{}',
                },
              }],
            }
          : { role: 'assistant', content: '完成' };
        handlers.onChunk(JSON.stringify({ choices: [{ message }] }));
        handlers.onDone({ status: 200, contentType: 'application/json' });
      },
    };
    const client = createOpenAiClient({ streamTransport: transport, nativeTransport: null });
    const controller = createAiController({
      getConfigSummary: async () => summary(),
      getConfig: async () => ({
        providerId: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        reasoningEffort: 'high',
      }),
      getApiKey: async () => key,
      openAiClient: client,
      getVehicleContext: async () => makeCtx(),
    });
    await controller.sendMessage('测试元数据');
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1]!.includes(key), false, `${leak}: 下一请求 body 不得含 Key`);
    assert.equal(JSON.stringify(controller.getState()).includes(key), false, `${leak}: state 不得含 Key`);
    const rejected = controller.getState().steps.some((s) => /敏感信息|拒绝/.test(s.result ?? ''));
    assert.equal(rejected, true, `${leak}: 含 Key 的工具调用应被拒绝`);
  }
});

test('R4 P1-4 report_unsupported.feature  JSON Unicode 转义 Key：state 与下一请求体均不含', async () => {
  const key = 'sk-live-test-cdef';
  const escapedArgs = '{"feature":"\\u0073k-live-test-cdef"}';
  const bodies: string[] = [];
  const transport: StreamTransport = {
    start(req, handlers) {
      bodies.push(req.body);
      handlers.onOpen({ status: 200, contentType: 'application/json' });
      const message = bodies.length === 1
        ? {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 'c1',
              type: 'function',
              function: { name: 'report_unsupported', arguments: escapedArgs },
            }],
          }
        : { role: 'assistant', content: '完成' };
      handlers.onChunk(JSON.stringify({ choices: [{ message }] }));
      handlers.onDone({ status: 200, contentType: 'application/json' });
    },
  };
  const client = createOpenAiClient({ streamTransport: transport, nativeTransport: null });
  const controller = createAiController({
    getConfigSummary: async () => summary(),
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => key,
    openAiClient: client,
    getVehicleContext: async () => makeCtx(),
  });
  await controller.sendMessage('报告不支持');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1]!.includes(key), false);
  assert.equal(JSON.stringify(controller.getState()).includes(key), false);
});
