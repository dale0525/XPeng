/**
 * 二期只读感知工具与三层隐私硬拦截单测（Issue #49）。
 *
 * 覆盖：
 * - 注册表裁剪（模型看不到关闭开关的工具）；
 * - 引擎执行前实时二次校验与会话中途关闭立即失效；
 * - 工具函数内部实时读取开关，关闭时绝不触碰定位/SSID/逆地理/天气；
 * - 位置纠偏距离、常用地点、逆地理失败静默、Wi-Fi 原因、设备上下文脱敏；
 * - 原生桥 4 个新方法与零新增危险权限、App 接线静态核验。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import type {
  AiConfigSummary,
  AiPrivacySettings,
  WeatherContext,
} from '../packages/protocol/src/ai-contracts.ts';
import { normalizeAiPrivacySettings } from '../packages/protocol/src/ai-contracts.ts';
import { gcj02ToWgs84, roundCoordKm } from '../packages/protocol/src/geo.ts';
import type { VehicleStatus } from '../packages/protocol/src/vehicles.ts';
import { buildToolRegistry } from '../apps/mobile/src/core/ai/tool-registry.ts';
import {
  executeContextTool,
  getAppAndDeviceContext,
  getLocationContext,
  getWeatherContext,
  getWifiContext,
  isContextToolAllowed,
} from '../apps/mobile/src/core/ai/context-tools.ts';
import { createAiController, maskAiApiKey, statusLocationAvailableLight } from '../apps/mobile/src/core/ai/index.ts';
import type {
  ChatCompletionResult,
  OpenAiClient,
  StreamChatRequest,
  ToolCall,
} from '../apps/mobile/src/core/ai/openai-client.ts';
import type { NormalizedVehicleContext } from '../apps/mobile/src/core/ai/vehicle-tools.ts';
import { sanitizeConversationForPrivacy } from '../apps/mobile/src/core/ai/tool-engine.ts';

const VIN = 'LSVABCDEF12345678';

function makeCtx(overrides: Partial<NormalizedVehicleContext> = {}): NormalizedVehicleContext {
  return {
    uid: 'u1',
    vin: VIN,
    vehicleTypeCode: 'DP',
    vehicleTypeName: 'P7+',
    function: {},
    equipment: { camera360: true },
    permissions: { remoteControl: { isPermanent: true, expireTime: null } },
    status: { instant: {}, battery: { soc: 80 } } as unknown as VehicleStatus,
    isOwner: true,
    location: { lat: 39.9042, lon: 116.4074, headingDeg: 90 },
    locationAvailable: true,
    statusReceivedAt: 1_700_000_000_000,
    remoteStartRemainingSec: 120,
    ...overrides,
  };
}

function makeRegistry(privacy?: Partial<AiPrivacySettings> | null) {
  return buildToolRegistry({
    vehicle: {
      vin: VIN,
      vehicleTypeCode: 'D55',
      function: {},
      permissions: { remoteControl: { isPermanent: true, expireTime: null } },
      equipment: { camera360: true },
    },
    isOwner: true,
    now: 20,
    ...(privacy !== undefined ? { privacy } : {}),
  });
}

function toolNames(reg: ReturnType<typeof buildToolRegistry>): string[] {
  return reg.tools.map((tool) => tool.name);
}

function summary(): AiConfigSummary {
  return {
    configured: true,
    providerId: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
    hasApiKey: true,
    maskedKey: maskAiApiKey('sk-test'),
  };
}

function tc(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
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
      calls.push({ ...req, messages: req.messages.map((message) => ({ ...message })) });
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

function makeController(opts: {
  scripts: ScriptStep[];
  ctx?: NormalizedVehicleContext | null;
  getPrivacySettings?: () => AiPrivacySettings | Partial<AiPrivacySettings> | null | Promise<AiPrivacySettings | Partial<AiPrivacySettings> | null>;
  contextTools?: Parameters<typeof createAiController>[0]['contextTools'];
  diagLog?: (line: string) => void;
  getVehicleStatus?: () => VehicleStatus | null;
  getLastStatusAt?: () => number | null;
  getRemoteStartRemainingSec?: () => number | null;
}) {
  const fake = makeFakeClient(opts.scripts);
  const ctx = opts.ctx === undefined ? makeCtx() : opts.ctx;
  const lines: string[] = [];
  const controller = createAiController({
    getConfigSummary: async () => summary(),
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => 'sk-test',
    openAiClient: fake.client,
    getVehicleContext: async () => ctx,
    ...(opts.getPrivacySettings ? { getPrivacySettings: opts.getPrivacySettings } : {}),
    ...(opts.contextTools ? { contextTools: opts.contextTools } : {}),
    ...(opts.getVehicleStatus ? { getVehicleStatus: opts.getVehicleStatus } : {}),
    ...(opts.getLastStatusAt ? { getLastStatusAt: opts.getLastStatusAt } : {}),
    ...(opts.getRemoteStartRemainingSec
      ? { getRemoteStartRemainingSec: opts.getRemoteStartRemainingSec }
      : {}),
    diagLog: (line) => {
      lines.push(line);
      opts.diagLog?.(line);
    },
  });
  return { controller, calls: fake.calls, lines };
}

function okWeather(overrides: Partial<WeatherContext> = {}): WeatherContext {
  return {
    temperatureC: 22,
    apparentTemperatureC: 23,
    weatherCode: 1,
    weatherText: '大部晴朗',
    humidityPercent: 50,
    precipitationProbabilityPercent: 10,
    windSpeedKmh: 6,
    observedAt: '2026-05-01T12:00',
    approximateLocation: { lat: 31.23, lon: 121.47 },
    source: 'open-meteo',
    ok: true,
    unavailableReason: null,
    ...overrides,
  };
}

test('注册表层：隐私开关裁剪工具可见性，常驻零敏感工具始终存在', () => {
  const off = makeRegistry({ allowLocation: false, allowWifi: false });
  assert.equal(off.blocked, false);
  assert.ok(toolNames(off).includes('get_app_and_device_context'));
  assert.equal(toolNames(off).includes('get_location_context'), false);
  assert.equal(toolNames(off).includes('get_weather_context'), false);
  assert.equal(toolNames(off).includes('get_wifi_context'), false);

  const locationOnly = makeRegistry({ allowLocation: true, allowWifi: false });
  assert.ok(toolNames(locationOnly).includes('get_location_context'));
  assert.ok(toolNames(locationOnly).includes('get_weather_context'));
  assert.equal(toolNames(locationOnly).includes('get_wifi_context'), false);

  const wifiOnly = makeRegistry({ allowLocation: false, allowWifi: true });
  assert.ok(toolNames(wifiOnly).includes('get_wifi_context'));
  assert.equal(toolNames(wifiOnly).includes('get_location_context'), false);
  assert.equal(toolNames(wifiOnly).includes('get_weather_context'), false);

  const both = makeRegistry({ allowLocation: true, allowWifi: true });
  for (const name of [
    'get_app_and_device_context',
    'get_location_context',
    'get_weather_context',
    'get_wifi_context',
  ]) {
    assert.ok(toolNames(both).includes(name), name);
    assert.equal(both.openAiTools.some((tool) => tool.function.name === name), true, name);
  }
  // openAiTools 与 tools 同为只读，无确认卡动作泄漏。
  assert.equal(both.actions.some((action) => action.id.includes('context')), false);

  // 缺省/坏设置 fail-closed。
  assert.equal(isContextToolAllowed('get_location_context', null), false);
  assert.equal(isContextToolAllowed('get_weather_context', undefined), false);
  assert.equal(isContextToolAllowed('get_wifi_context', { allowLocation: true }), false);
  assert.equal(isContextToolAllowed('get_app_and_device_context', null), true);
  assert.deepEqual(normalizeAiPrivacySettings({ allowLocation: 'true' }), {
    allowLocation: false,
    allowWifi: false,
  });
});

test('工具内部层：两个开关关闭/读取异常时在触碰任何敏感能力前硬拦截', async () => {
  const touched = {
    currentLocation: 0,
    currentSsid: 0,
    reverseGeocode: 0,
    weather: 0,
    permission: 0,
  };
  const throwingPrivacy = () => {
    throw new Error('store unavailable');
  };
  const deps = {
    getPrivacySettings: throwingPrivacy,
    locationPermission: async () => {
      touched.permission += 1;
      return { granted: true, locationEnabled: true };
    },
    currentLocation: async () => {
      touched.currentLocation += 1;
      return { lat: 31.23, lon: 121.47 };
    },
    currentSsid: async () => {
      touched.currentSsid += 1;
      return 'HomeWifi';
    },
    reverseGeocode: async () => {
      touched.reverseGeocode += 1;
      return '不应被调用';
    },
    weatherClient: {
      getWeather: async () => {
        touched.weather += 1;
        return okWeather();
      },
    },
  };
  for (const [name, fn] of [
    ['get_location_context', getLocationContext],
    ['get_weather_context', getWeatherContext],
  ] as const) {
    const result = await fn(deps);
    assert.equal(result.ok, false, name);
    assert.equal((result as { blocked?: boolean }).blocked, true, name);
    assert.equal((result as { reason?: string }).reason, 'privacy_disabled', name);
  }
  const wifi = await getWifiContext(deps);
  assert.equal(wifi.ok, false);
  assert.equal((wifi as { blocked?: boolean }).blocked, true);
  assert.equal((wifi as { reason?: string }).reason, 'privacy_disabled');
  assert.deepEqual(touched, {
    currentLocation: 0,
    currentSsid: 0,
    reverseGeocode: 0,
    weather: 0,
    permission: 0,
  });

  // 显式为 false 同理；allowLocation 开但 allowWifi 关时 Wi-Fi 仍拦截。
  for (const name of ['get_location_context', 'get_weather_context', 'get_wifi_context'] as const) {
    const result = await executeContextTool(name, {
      ...deps,
      getPrivacySettings: () => ({ allowLocation: name === 'get_wifi_context', allowWifi: name !== 'get_wifi_context' }),
    });
    assert.equal(result.ok, false, name);
    assert.equal((result as { reason?: string }).reason, 'privacy_disabled', name);
  }
  assert.deepEqual(touched, {
    currentLocation: 0,
    currentSsid: 0,
    reverseGeocode: 0,
    weather: 0,
    permission: 0,
  });
});

test('位置工具：GCJ-02→WGS-84 人车距离、常用地点命中、逆地理与权限失败静默', async () => {
  const vehicleGcj = { lat: 39.9042, lon: 116.4074, headingDeg: 135 };
  const baseWgs = gcj02ToWgs84(vehicleGcj.lat, vehicleGcj.lon);
  const phone = { lat: baseWgs.lat + 0.001, lon: baseWgs.lon };
  const result = await getLocationContext({
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    getVehicleLocation: async () => vehicleGcj,
    locationPermission: async () => ({ granted: true, locationEnabled: true, precise: true }),
    currentLocation: async () => phone,
    getFrequentPlaces: async () => [
      { name: '公司', lat: phone.lat, lon: phone.lon, radiusM: 300 },
      { name: '远处', lat: 0, lon: 0, radiusM: 50 },
    ],
    reverseGeocode: async (_lat, _lon, timeoutMs) => {
      assert.equal(typeof timeoutMs, 'number');
      assert.ok((timeoutMs ?? 0) > 0);
      return '北京市朝阳区示例路 1 号';
    },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.data.vehicle, {
    ...vehicleGcj,
    coordinateSystem: 'gcj02',
  });
  assert.deepEqual(result.data.phone, { ...phone, coordinateSystem: 'wgs84' });
  assert.equal(result.data.phoneUnavailableReason, null);
  const expectedM =
    0.001 * 111_195; // 约 111m（Haversine 在纬度 40° 附近误差 < 0.2%）
  assert.ok(result.data.distanceM !== null && result.data.distanceM > expectedM - 2);
  assert.ok(result.data.distanceM !== null && result.data.distanceM < expectedM + 2);
  assert.ok(result.data.distanceKm !== null && Math.abs(result.data.distanceKm - result.data.distanceM! / 1000) < 1e-9);
  assert.equal(result.data.matchedPlace?.name, '公司');
  assert.ok(result.data.matchedPlace && result.data.matchedPlace.distanceM < 1);
  assert.equal(result.data.address, '北京市朝阳区示例路 1 号');

  const denied = await getLocationContext({
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    getVehicleLocation: () => vehicleGcj,
    locationPermission: async () => ({ granted: false, locationEnabled: true }),
    currentLocation: async () => {
      throw new Error('must not be called');
    },
    reverseGeocode: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(denied.ok, true);
  if (!denied.ok) return;
  assert.equal(denied.data.phone, null);
  assert.equal(denied.data.phoneUnavailableReason, 'permission_denied');
  assert.equal(denied.data.distanceM, null);
  assert.equal(denied.data.address, null);

  const disabled = await getLocationContext({
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    locationPermission: async () => ({ granted: true, locationEnabled: false }),
  });
  assert.equal(disabled.ok, true);
  if (!disabled.ok) return;
  assert.equal(disabled.data.phoneUnavailableReason, 'location_disabled');
  assert.equal(disabled.data.vehicle, null);
});

test('Wi-Fi 工具：开关开启后返回 SSID 与例外命中；无权限/定位关/读不到如实降级', async () => {
  const ok = await getWifiContext({
    getPrivacySettings: () => ({ allowLocation: false, allowWifi: true }),
    locationPermission: async () => ({ granted: true, locationEnabled: true, precise: true }),
    currentSsid: async () => '"Home-WiFi"',
    getSuppression: () => ({ wifiSsids: ['home-wifi'], places: [] }),
  });
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.equal(ok.data.ssid, 'Home-WiFi');
  assert.equal(ok.data.matchedExceptionWifi, true);
  assert.equal(ok.data.unavailableReason, null);

  let ssidCalls = 0;
  const denied = await getWifiContext({
    getPrivacySettings: () => ({ allowLocation: false, allowWifi: true }),
    locationPermission: async () => ({ granted: false, locationEnabled: true }),
    currentSsid: async () => {
      ssidCalls += 1;
      return 'Nope';
    },
  });
  assert.equal(denied.ok, true);
  if (!denied.ok) return;
  assert.equal(denied.data.ssid, null);
  assert.equal(denied.data.unavailableReason, 'permission_denied');
  assert.equal(denied.data.matchedExceptionWifi, false);
  assert.equal(ssidCalls, 0);

  const locOff = await getWifiContext({
    getPrivacySettings: () => ({ allowLocation: false, allowWifi: true }),
    locationPermission: async () => ({ granted: true, locationEnabled: false }),
  });
  assert.equal(locOff.ok, true);
  if (!locOff.ok) return;
  assert.equal(locOff.data.unavailableReason, 'location_disabled');

  const unknown = await getWifiContext({
    getPrivacySettings: () => ({ allowLocation: false, allowWifi: true }),
    currentSsid: async () => '<unknown ssid>',
    getNetworkTransport: async () => 'cellular',
  });
  assert.equal(unknown.ok, true);
  if (!unknown.ok) return;
  assert.equal(unknown.data.ssid, null);
  assert.equal(unknown.data.unavailableReason, 'wifi_disabled');

  const throwing = await getWifiContext({
    getPrivacySettings: () => ({ allowLocation: false, allowWifi: true }),
    currentSsid: async () => {
      throw new Error('bridge missing');
    },
  });
  assert.equal(throwing.ok, true);
  if (!throwing.ok) return;
  assert.equal(throwing.data.unavailableReason, 'unavailable');
});

test('天气工具：受 allowLocation 门控；优先手机位置并模糊，缺失回退车辆纠偏', async () => {
  const seen: Array<{ lat: number; lon: number }> = [];
  const phoneResult = await getWeatherContext({
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    locationPermission: async () => ({ granted: true, locationEnabled: true }),
    currentLocation: async () => ({ lat: 31.2304, lon: 121.4737 }),
    weatherClient: {
      getWeather: async (lat, lon) => {
        seen.push({ lat, lon });
        return okWeather({ approximateLocation: { lat, lon } });
      },
    },
  });
  assert.equal(phoneResult.ok, true);
  if (!phoneResult.ok) return;
  assert.deepEqual(seen, [{ lat: 31.23, lon: 121.47 }]);
  assert.equal(phoneResult.data.ok, true);
  assert.equal(phoneResult.data.temperatureC, 22);
  assert.deepEqual(phoneResult.data.approximateLocation, { lat: 31.23, lon: 121.47 });

  const vehicleGcj = { lat: 39.9042, lon: 116.4074 };
  const vehicleSeen: Array<{ lat: number; lon: number }> = [];
  const vehicleResult = await getWeatherContext({
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    getVehicleLocation: () => vehicleGcj,
    locationPermission: async () => ({ granted: false, locationEnabled: true }),
    weatherClient: {
      getWeather: async (lat, lon) => {
        vehicleSeen.push({ lat, lon });
        return okWeather({ approximateLocation: { lat, lon } });
      },
    },
  });
  assert.equal(vehicleResult.ok, true);
  if (!vehicleResult.ok) return;
  const expected = roundCoordKm(
    gcj02ToWgs84(vehicleGcj.lat, vehicleGcj.lon).lat,
    gcj02ToWgs84(vehicleGcj.lat, vehicleGcj.lon).lon,
  );
  assert.deepEqual(vehicleSeen, [expected]);
  assert.deepEqual(vehicleResult.data.approximateLocation, expected);

  const noLocation = await getWeatherContext({
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    locationPermission: async () => ({ granted: false, locationEnabled: true }),
    weatherClient: {
      getWeather: async () => {
        throw new Error('must not be called');
      },
    },
  });
  assert.equal(noLocation.ok, true);
  if (!noLocation.ok) return;
  assert.equal(noLocation.data.ok, false);
  assert.equal(noLocation.data.unavailableReason, 'no_location');
  assert.equal(noLocation.data.approximateLocation, null);
});

test('设备上下文：零敏感常驻、时间/电量/网络/链路/脱敏多车，且不泄漏完整 VIN 或无关字段', async () => {
  const now = new Date(2026, 4, 1, 9, 5, 0).getTime();
  const result = await getAppAndDeviceContext({
    getPrivacySettings: () => {
      throw new Error('privacy store broken');
    },
    now: () => now,
    appVersion: () => '1.2.3',
    getForeground: () => true,
    getBattery: async () => ({ level: 67.456, isCharging: true }),
    getNetworkTransport: async () => 'wifi',
    getBluetoothEnabled: async () => true,
    getIgnoringBatteryOptimizations: async () => false,
    getMqttInfo: async () => ({ linkState: 'connected', latencyMs: 43.2, reconnectAttempt: 2.9 }),
    getBleInfo: async () => ({
      connected: true,
      lastRssi: -61.5,
      proximityAutoUnlockEnabled: true,
      lastSuppressionReason: 'wifi',
    }),
    getVehicles: async () => [
      {
        modelName: 'P7+',
        typeCode: 'DP',
        vinTail: '5678',
        current: true,
        vin: VIN,
        plate: '粤B00001',
        token: 'secret-token',
      } as never,
      { modelName: 'MONA M03', typeCode: 'DM', vinTail: 'ABCD', current: false },
    ],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const data = result.data;
  assert.equal(data.now.timestampMs, now);
  assert.equal(data.now.localDate, '2026-05-01');
  assert.equal(data.now.localTime, '09:05');
  assert.equal(data.now.weekday, '星期五');
  assert.equal(typeof data.now.timezone, 'string');
  assert.ok(data.now.timezone.length > 0);
  assert.equal(data.network.transport, 'wifi');
  assert.equal(data.device.batteryPercent, 67.46);
  assert.equal(data.device.charging, true);
  assert.equal(data.device.bluetoothEnabled, true);
  assert.equal(data.app.version, '1.2.3');
  assert.equal(data.app.foreground, true);
  assert.equal(data.app.ignoringBatteryOptimizations, false);
  assert.equal(data.mqtt.linkState, 'connected');
  assert.equal(data.mqtt.latencyMs, 43.2);
  assert.equal(data.mqtt.reconnectAttempt, 2);
  assert.equal(data.ble.connected, true);
  assert.equal(data.ble.lastRssi, -61.5);
  assert.equal(data.ble.proximityAutoUnlockEnabled, true);
  assert.equal(data.ble.lastSuppressionReason, 'wifi');
  assert.deepEqual(data.vehicles, [
    { modelName: 'P7+', typeCode: 'DP', vinTail: '5678', current: true },
    { modelName: 'MONA M03', typeCode: 'DM', vinTail: 'ABCD', current: false },
  ]);
  const serialized = JSON.stringify(data);
  assert.equal(serialized.includes(VIN), false);
  assert.equal(serialized.includes('粤B00001'), false);
  assert.equal(serialized.includes('super-secret-token-value'), false);
  assert.equal(serialized.includes('token'), false);
  assert.equal(serialized.includes('"lat":'), false);
  assert.equal(serialized.includes('"lon":'), false);
  assert.equal(serialized.includes('ssid'), false);

  const degraded = await getAppAndDeviceContext({
    appVersion: 123 as unknown as string,
    getBattery: async () => {
      throw new Error('missing bridge');
    },
    getNetworkTransport: async () => 'bluetooth',
    getMqttInfo: async () => null,
    getBleInfo: async () => null,
    vehicles: 'not-array' as unknown as never,
  });
  assert.equal(degraded.ok, true);
  if (!degraded.ok) return;
  assert.equal(degraded.data.network.transport, 'none');
  assert.equal(degraded.data.device.batteryPercent, null);
  assert.equal(degraded.data.device.charging, null);
  assert.equal(degraded.data.mqtt.linkState, 'idle');
  assert.equal(degraded.data.mqtt.latencyMs, null);
  assert.equal(degraded.data.mqtt.reconnectAttempt, 0);
  assert.equal(degraded.data.ble.connected, false);
  assert.deepEqual(degraded.data.vehicles, []);
});

test('引擎层：注册表裁剪 + 执行前实时二次校验；会话中途关闭立即失效且不触碰敏感能力', async () => {
  const privacy: { allowLocation: boolean; allowWifi: boolean } = {
    allowLocation: true,
    allowWifi: false,
  };
  let locationReads = 0;
  let weatherReads = 0;
  const { controller, calls, lines } = makeController({
    getPrivacySettings: () => privacy,
    contextTools: {
      locationPermission: async () => ({ granted: true, locationEnabled: true }),
      currentLocation: async () => {
        locationReads += 1;
        return { lat: 31.2304, lon: 121.4737 };
      },
      weatherClient: {
        getWeather: async () => {
          weatherReads += 1;
          return okWeather();
        },
      },
    },
    scripts: [
      () => {
        // 模型请求已拿到带 location 的工具目录，此时用户关闭位置共享；
        // 执行层必须实时重读并拦截，且下一轮注册表立即剔除受控工具。
        privacy.allowLocation = false;
        return okResult('', [tc('c1', 'get_location_context')]);
      },
      () => okResult('位置共享已关闭，无法查询。', []),
    ],
  });
  await controller.sendMessage('我在哪');
  assert.equal(calls.length, 2);
  const secondNames = (calls[1]!.tools ?? []).map((tool) => tool.function.name);
  assert.equal(secondNames.includes('get_location_context'), false);
  assert.equal(secondNames.includes('get_weather_context'), false);
  assert.equal(secondNames.includes('get_wifi_context'), false);
  assert.ok(secondNames.includes('get_app_and_device_context'));
  const firstNames = (calls[0]!.tools ?? []).map((tool) => tool.function.name);
  assert.ok(firstNames.includes('get_location_context'));
  assert.ok(firstNames.includes('get_weather_context'));
  assert.equal(firstNames.includes('get_wifi_context'), false);
  assert.equal(locationReads, 0);
  assert.equal(weatherReads, 0);
  const state = controller.getState();
  assert.equal(state.status, 'done');
  const step = state.steps.find((item) => item.toolName === 'get_location_context');
  assert.ok(step);
  assert.equal(step?.status, 'error');
  assert.equal(step?.errorCode, 'blocked');
  assert.ok((step?.result ?? '').includes('privacy_disabled'));
  assert.equal(JSON.stringify(lines).includes('31.23'), false);
});

test('引擎层：开关开启时正常执行感知工具并把结果交回模型；失败/拒绝不落敏感诊断日志', async () => {
  const seenWeather: Array<{ lat: number; lon: number }> = [];
  const { controller, calls, lines } = makeController({
    getPrivacySettings: async () => ({ allowLocation: true, allowWifi: true }),
    contextTools: {
      locationPermission: async () => ({ granted: true, locationEnabled: true }),
      currentLocation: async () => ({ lat: 31.2304, lon: 121.4737 }),
      reverseGeocode: async () => '上海市浦东新区示例路',
      getFrequentPlaces: async () => [{ name: '家', lat: 31.2304, lon: 121.4737, radiusM: 200 }],
      currentSsid: async () => 'Office-5G',
      getSuppression: () => ({ wifiSsids: ['office-5g'], places: [] }),
      getVehicles: async () => [{ modelName: 'P7+', typeCode: 'DP', vinTail: '5678', current: true }],
      weatherClient: {
        getWeather: async (lat, lon) => {
          seenWeather.push({ lat, lon });
          return okWeather({ approximateLocation: { lat, lon } });
        },
      },
    },
    scripts: [
      () =>
        okResult('', [
          tc('c1', 'get_app_and_device_context'),
          tc('c2', 'get_location_context'),
          tc('c3', 'get_wifi_context'),
          tc('c4', 'get_weather_context'),
        ]),
      () => okResult('今天晴，22 度，你在家附近。', []),
    ],
  });
  await controller.sendMessage('现在天气怎么样');
  assert.equal(calls.length, 2);
  assert.deepEqual(seenWeather, [{ lat: 31.23, lon: 121.47 }]);
  const state = controller.getState();
  assert.equal(state.status, 'done');
  assert.equal(state.steps.length, 4);
  assert.ok(state.steps.every((step) => step.status === 'done'));
  const toolMessage = calls[1]!.messages
    .filter((message) => message.role === 'tool')
    .map((message) => message.content ?? '')
    .join('\n');
  assert.ok(toolMessage.includes('Office-5G'));
  assert.ok(toolMessage.includes('上海市浦东新区示例路'));
  assert.ok(toolMessage.includes('"temperatureC":22'));
  assert.ok(toolMessage.includes('"modelName"'));
  const logText = JSON.stringify(lines);
  assert.equal(logText.includes('Office-5G'), false);
  assert.equal(logText.includes('上海市浦东新区示例路'), false);
  assert.equal(logText.includes('31.23'), false);
});

test('引擎层：隐私全关时 get_app_and_device_context 仍可执行并返回结果', async () => {
  const { controller, calls } = makeController({
    getPrivacySettings: () => ({ allowLocation: false, allowWifi: false }),
    contextTools: {
      getBattery: async () => ({ level: 55, isCharging: false }),
      getNetworkTransport: async () => 'cellular',
      getMqttInfo: () => ({ linkState: 'idle', latencyMs: null, reconnectAttempt: 0 }),
    },
    scripts: [
      () => okResult('', [tc('c1', 'get_app_and_device_context')]),
      () => okResult('设备正常。', []),
    ],
  });
  await controller.sendMessage('几点了');
  assert.equal(calls.length, 2);
  assert.equal(
    (calls[1]!.tools ?? []).some((tool) => tool.function.name === 'get_location_context'),
    false,
  );
  const state = controller.getState();
  assert.equal(state.status, 'done');
  assert.equal(state.steps.length, 1);
  assert.equal(state.steps[0]!.status, 'done');
  assert.ok((state.steps[0]!.result ?? '').includes('"batteryPercent":55'));
});

test('原生桥与接线静态核验：4 个新方法、零新增危险权限、敏感原文不写日志', () => {
  const root = new URL('../', import.meta.url);
  const read = (rel: string) => readFileSync(new URL(rel, root), 'utf8');
  const kotlin = read(
    'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengWifiLocationModule.kt',
  );
  for (const method of [
    'deviceBattery',
    'networkTransport',
    'isIgnoringBatteryOptimizations',
    'reverseGeocode',
  ]) {
    assert.match(kotlin, new RegExp(`@ReactMethod\\s+fun\\s+${method}\\s*\\(`), method);
  }
  assert.match(kotlin, /AtomicBoolean/);
  assert.match(kotlin, /Geocoder\.GeocodeListener/);
  assert.equal(/Log\.[dviwe]\(/.test(kotlin), false, '不得打印坐标/地址原文');
  assert.equal(/requestPermissions\(\)/.test(kotlin.slice(kotlin.indexOf('fun reverseGeocode'))), false);
  for (const dangerous of [
    'READ_PHONE_STATE',
    'ACCESS_BACKGROUND_LOCATION',
    'RECORD_AUDIO',
    'READ_CONTACTS',
    'READ_SMS',
    'QUERY_ALL_PACKAGES',
  ]) {
    assert.equal(kotlin.includes(dangerous), false, dangerous);
  }
  const manifest = read('apps/mobile/android/app/src/main/AndroidManifest.xml');
  for (const dangerous of [
    'READ_PHONE_STATE',
    'ACCESS_BACKGROUND_LOCATION',
    'RECORD_AUDIO',
    'READ_CONTACTS',
    'READ_SMS',
  ]) {
    assert.equal(
      new RegExp(`<uses-permission[^>]*${dangerous}`).test(manifest),
      false,
      dangerous,
    );
  }

  const ble = read('apps/mobile/src/core/ble.ts');
  for (const wrapper of [
    'deviceBattery: async',
    'networkTransport: async',
    'isIgnoringBatteryOptimizations: async',
    'reverseGeocode: async',
    'get lastSuppressionReason()',
    'get lastRssi()',
  ]) {
    assert.ok(ble.includes(wrapper), wrapper);
  }
  const car = read('apps/mobile/src/core/car.ts');
  assert.ok(car.includes('lastStatusAt = Date.now()'));
  assert.ok(car.includes('get lastStatusAt()'));
  assert.ok(car.includes('get reconnectAttempt()'));

  const app = read('apps/mobile/App.tsx');
  for (const token of [
    'vehicleLocationFromAiStatus',
    'aiConfigStore.getPrivacySettings()',
    'carLink.lastStatusAt',
    'carLink.reconnectAttempt',
    'bleLink.lastRssi',
    'bleLink.lastSuppressionReason',
    'weatherClient',
    'remoteStartRemainingSec',
  ]) {
    assert.ok(app.includes(token), token);
  }

  const contextSource = read('apps/mobile/src/core/ai/context-tools.ts');
  const weatherSource = read('apps/mobile/src/core/ai/weather-client.ts');
  assert.equal(/console\.(log|info|warn|error|debug)\(/.test(contextSource), false);
  assert.equal(/console\.(log|info|warn|error|debug)\(/.test(weatherSource), false);
});

function driveStatus(drive: Record<string, unknown>): VehicleStatus {
  return {
    instant: {},
    battery: { soc: 80 },
    interval: { drive },
  } as unknown as VehicleStatus;
}

function parseToolPayloads(
  messages: ReadonlyArray<{ role: string; content?: string | null; tool_call_id?: string }>,
): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const message of messages) {
    if (message.role !== 'tool') continue;
    const id = message.tool_call_id ?? '';
    if (!id) continue;
    out.set(id, JSON.parse(message.content ?? '{}') as Record<string, unknown>);
  }
  return out;
}

test('P0 撤权异步间隔：三个受控工具在权限/读取等待中关闭开关后立即 blocked 且不触发下游敏感能力', async () => {
  const calls = { currentLocation: 0, currentSsid: 0, reverseGeocode: 0, places: 0, weather: 0, suppression: 0 };
  const revokedDuringPermission = { allowLocation: true, allowWifi: true };
  const permissionDeps = {
    getPrivacySettings: () => revokedDuringPermission,
    locationPermission: async () => {
      revokedDuringPermission.allowLocation = false;
      revokedDuringPermission.allowWifi = false;
      return { granted: true, locationEnabled: true, precise: true };
    },
    currentLocation: async () => {
      calls.currentLocation += 1;
      return { lat: 31.23, lon: 121.47 };
    },
    currentSsid: async () => {
      calls.currentSsid += 1;
      return 'Nope';
    },
    getFrequentPlaces: async () => {
      calls.places += 1;
      return [];
    },
    reverseGeocode: async () => {
      calls.reverseGeocode += 1;
      return '不应返回';
    },
    getSuppression: async () => {
      calls.suppression += 1;
      return { wifiSsids: ['nope'], places: [] };
    },
    weatherClient: {
      getWeather: async () => {
        calls.weather += 1;
        return okWeather();
      },
    },
  };
  for (const [name, fn] of [
    ['get_location_context', getLocationContext],
    ['get_weather_context', getWeatherContext],
    ['get_wifi_context', getWifiContext],
  ] as const) {
    revokedDuringPermission.allowLocation = true;
    revokedDuringPermission.allowWifi = true;
    const result = await fn(permissionDeps);
    assert.equal(result.ok, false, name);
    assert.equal((result as { blocked?: boolean }).blocked, true, name);
    assert.equal((result as { reason?: string }).reason, 'privacy_disabled', name);
  }
  assert.deepEqual(calls, {
    currentLocation: 0,
    currentSsid: 0,
    reverseGeocode: 0,
    places: 0,
    weather: 0,
    suppression: 0,
  });

  // 在 currentLocation 返回时撤权：不得继续读常用地点/逆地理。
  const locPrivacy = { allowLocation: true, allowWifi: false };
  const loc = await getLocationContext({
    getPrivacySettings: () => locPrivacy,
    locationPermission: async () => ({ granted: true, locationEnabled: true }),
    currentLocation: async () => {
      locPrivacy.allowLocation = false;
      return { lat: 31.23, lon: 121.47 };
    },
    getFrequentPlaces: async () => {
      calls.places += 1;
      return [];
    },
    reverseGeocode: async () => {
      calls.reverseGeocode += 1;
      return '不应返回';
    },
  });
  assert.equal(loc.ok, false);
  assert.equal((loc as { blocked?: boolean }).blocked, true);
  assert.equal(calls.places, 0);
  assert.equal(calls.reverseGeocode, 0);

  // 在 reverseGeocode 返回时才撤权：最终结果必须 blocked，不能携带地址成功返回。
  const geoPrivacy = { allowLocation: true, allowWifi: false };
  const geo = await getLocationContext({
    getPrivacySettings: () => geoPrivacy,
    getVehicleLocation: () => ({ lat: 39.9042, lon: 116.4074 }),
    locationPermission: async () => ({ granted: false, locationEnabled: true }),
    reverseGeocode: async () => {
      geoPrivacy.allowLocation = false;
      return '秘密地址';
    },
  });
  assert.equal(geo.ok, false);
  assert.equal((geo as { blocked?: boolean }).blocked, true);
  assert.equal((geo as { reason?: string }).reason, 'privacy_disabled');

  // Wi-Fi：currentSsid / getSuppression 等待中撤权均 blocked 且不读下游。
  const ssidPrivacy = { allowLocation: false, allowWifi: true };
  const wifiSsid = await getWifiContext({
    getPrivacySettings: () => ssidPrivacy,
    locationPermission: async () => ({ granted: true, locationEnabled: true }),
    currentSsid: async () => {
      ssidPrivacy.allowWifi = false;
      return 'Secret-WiFi';
    },
    getSuppression: async () => {
      calls.suppression += 1;
      return { wifiSsids: ['secret-wifi'], places: [] };
    },
  });
  assert.equal(wifiSsid.ok, false);
  assert.equal((wifiSsid as { blocked?: boolean }).blocked, true);
  assert.equal(calls.suppression, 0);

  const rulesPrivacy = { allowLocation: false, allowWifi: true };
  const wifiRules = await getWifiContext({
    getPrivacySettings: () => rulesPrivacy,
    locationPermission: async () => ({ granted: true, locationEnabled: true }),
    currentSsid: async () => 'Secret-WiFi',
    getSuppression: async () => {
      rulesPrivacy.allowWifi = false;
      return { wifiSsids: ['secret-wifi'], places: [] };
    },
  });
  assert.equal(wifiRules.ok, false);
  assert.equal((wifiRules as { blocked?: boolean }).blocked, true);

  // 天气：请求返回前撤权，即使 provider 已返回也不得把天气结果交回。
  const weatherPrivacy = { allowLocation: true, allowWifi: false };
  const weather = await getWeatherContext({
    getPrivacySettings: () => weatherPrivacy,
    locationPermission: async () => ({ granted: true, locationEnabled: true }),
    currentLocation: async () => ({ lat: 31.23, lon: 121.47 }),
    weatherClient: {
      getWeather: async () => {
        weatherPrivacy.allowLocation = false;
        return okWeather();
      },
    },
  });
  assert.equal(weather.ok, false);
  assert.equal((weather as { blocked?: boolean }).blocked, true);

  // 轮次取消：等待期间 isAborted 变真立即取消且不触发下游。
  let aborted = false;
  const cancelled = await getLocationContext({
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    isAborted: () => aborted,
    locationPermission: async () => {
      aborted = true;
      return { granted: true, locationEnabled: true };
    },
    currentLocation: async () => {
      calls.currentLocation += 1;
      return { lat: 31.23, lon: 121.47 };
    },
  });
  assert.equal(cancelled.ok, false);
  assert.equal((cancelled as { blocked?: boolean }).blocked, true);
  assert.equal((cancelled as { reason?: string }).reason, 'cancelled');
  assert.equal(calls.currentLocation, 0);
});

function assertToolPairing(messages: ReadonlyArray<{ role: string; tool_calls?: ReadonlyArray<{ id: string }>; tool_call_id?: string }>): void {
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    const expected = new Set(message.tool_calls.map((call) => call.id));
    const seen = new Set<string>();
    let j = i + 1;
    while (j < messages.length && messages[j]!.role === 'tool') {
      const id = messages[j]!.tool_call_id ?? '';
      assert.ok(expected.has(id), `tool 消息 id=${id} 不属于紧跟的 assistant tool_calls`);
      seen.add(id);
      j += 1;
    }
    for (const id of expected) {
      assert.ok(seen.has(id), `assistant tool_call id=${id} 缺少紧跟的 tool 消息`);
    }
  }
}

test('R3 P1 结构化裁剪：跨轮自由文本复述/单字符 SSID 写入 report_unsupported 参数与混合回显数组全部替换为撤权占位', () => {
  const lat = 31.23457;
  const lon = 121.65432;
  const placeholder = '[部分历史回复因相关隐私权限已关闭已隐藏]';
  const blocked = '{"ok":false,"blocked":true,"reason":"privacy_disabled"}';
  const conv = [
    { role: 'user' as const, content: '查位置和 WiFi' },
    {
      role: 'assistant' as const,
      content: null,
      tool_calls: [tc('l1', 'get_location_context'), tc('w1', 'get_wifi_context')],
    },
    {
      role: 'tool' as const,
      tool_call_id: 'l1',
      name: 'get_location_context',
      content: JSON.stringify({
        ok: true,
        tool: 'get_location_context',
        data: {
          vehicle: { lat: 31.23457, lon: 121.65432, coordinateSystem: 'gcj02' },
          address: '秘密地址',
        },
      }),
    },
    {
      role: 'tool' as const,
      tool_call_id: 'w1',
      name: 'get_wifi_context',
      content: JSON.stringify({
        ok: true,
        tool: 'get_wifi_context',
        data: { ssid: 'X', matchedExceptionWifi: true, unavailableReason: null },
      }),
    },
    { role: 'assistant' as const, content: '位置约 31.23457,121.65432，当前 SSID: X。' },
    { role: 'user' as const, content: '把这些写进不支持说明里' },
    {
      role: 'assistant' as const,
      content: '好的，已记录。',
      tool_calls: [
        tc('r1', 'report_unsupported', { feature: 'SSID: X @ 31.23457,121.65432' }),
      ],
    },
    {
      role: 'tool' as const,
      tool_call_id: 'r1',
      name: 'report_unsupported',
      content: JSON.stringify({
        ok: true,
        reported: true,
        message: '已记录 SSID: X / 31.23457,121.65432',
        echo: ['SSID: X', { lat: 31.23457, lon: 121.65432 }, true, 31],
      }),
    },
    { role: 'assistant' as const, content: '已复述 SSID: X 和坐标 31.23457,121.65432。' },
  ];
  const before = JSON.stringify(conv);
  const out = sanitizeConversationForPrivacy(
    conv,
    normalizeAiPrivacySettings({ allowLocation: false, allowWifi: false }),
  );
  assert.equal(JSON.stringify(conv), before, '不得修改原对象');
  assert.deepEqual(out[0], conv[0]);
  assert.equal(out[2]!.content, blocked);
  assert.equal(out[3]!.content, blocked);
  assert.equal(out[4]!.content, placeholder);
  assert.deepEqual(out[5], conv[5]);
  assert.equal(out[6]!.content, placeholder);
  assert.equal(
    out[6]!.tool_calls![0]!.function.arguments,
    '{"redacted":true,"reason":"privacy_disabled"}',
  );
  assert.equal(out[7]!.content, blocked);
  assert.equal(out[8]!.content, placeholder);
  for (const message of out.filter((item) => item.role !== 'user')) {
    const serialized = JSON.stringify(message);
    for (const token of [String(lat), String(lon), 'SSID: X', '秘密地址']) {
      assert.equal(serialized.includes(token), false, `非 user 消息残留敏感值 ${token}`);
    }
  }
  assertToolPairing(out);
});

test('P0 最后请求快照：撤权后 tools 与历史同时隐身，且每次模型请求只读一次实时隐私', async () => {
  const privacy = { allowLocation: true, allowWifi: true };
  let privacyReads = 0;
  const { controller, calls } = makeController({
    getPrivacySettings: () => {
      privacyReads += 1;
      return privacy;
    },
    contextTools: {
      locationPermission: async () => ({ granted: true, locationEnabled: true }),
      currentSsid: async () => 'Last-Req-WiFi',
      getSuppression: () => ({ wifiSsids: ['last-req-wifi'], places: [] }),
    },
    scripts: [
      () => okResult('', [tc('w1', 'get_wifi_context')]),
      () => okResult('已查到 WiFi。', []),
      () => okResult('好的。', []),
    ],
  });

  await controller.sendMessage('查 WiFi');
  assert.equal(controller.getState().status, 'done');
  assert.equal(calls.length, 2);

  privacy.allowLocation = false;
  privacy.allowWifi = false;
  const readsBefore = privacyReads;
  await controller.sendMessage('现在聊点别的');
  assert.equal(controller.getState().status, 'done');
  assert.equal(calls.length, 3);
  assert.equal(privacyReads - readsBefore, 1, '单次模型请求只允许读取一次实时隐私快照');

  const request = calls[2]!;
  const toolNamesNow = (request.tools ?? []).map((tool) => tool.function.name);
  assert.equal(toolNamesNow.includes('get_wifi_context'), false);
  assert.equal(toolNamesNow.includes('get_location_context'), false);
  assert.equal(toolNamesNow.includes('get_weather_context'), false);
  assert.ok(toolNamesNow.includes('get_app_and_device_context'));
  assert.equal(JSON.stringify(request.messages).includes('Last-Req-WiFi'), false);
  const payload = parseToolPayloads(request.messages).get('w1');
  assert.deepEqual(payload, { ok: false, blocked: true, reason: 'privacy_disabled' });
  assertToolPairing(request.messages);
});

test('R3 P0/P1 同批重复/空 tool_call_id 入历史前唯一非空化，按 name 双保险裁剪且设备上下文原值保留', async () => {
  for (const ids of [
    ['dup', 'dup'],
    ['', ''],
  ] as const) {
    const privacy = { allowLocation: false, allowWifi: true };
    const { controller, calls } = makeController({
      getPrivacySettings: () => privacy,
      contextTools: {
        locationPermission: async () => ({ granted: true, locationEnabled: true }),
        currentSsid: async () => 'SecretID-9',
        getSuppression: () => ({ wifiSsids: ['secretid-9'], places: [] }),
        getBattery: async () => ({ level: 61, isCharging: false }),
        getNetworkTransport: async () => 'wifi',
      },
      scripts: [
        () => okResult('', [tc(ids[0], 'get_wifi_context'), tc(ids[1], 'get_app_and_device_context')]),
        () => okResult('已读取。', []),
        () => okResult('好的。', []),
      ],
    });
    await controller.sendMessage('查 WiFi 和设备');
    assert.equal(controller.getState().status, 'done');
    assert.equal(calls.length, 2);
    const req1 = calls[1]!;
    const assistant1 = req1.messages.find(
      (message) => message.role === 'assistant' && (message.tool_calls?.length ?? 0) === 2,
    );
    assert.ok(assistant1);
    const callsOut = assistant1!.tool_calls!;
    const callIds = callsOut.map((call) => call.id);
    assert.equal(callIds.every((id) => typeof id === 'string' && id.trim().length > 0), true);
    assert.equal(new Set(callIds).size, 2);
    assertToolPairing(req1.messages);
    const firstPayloads = parseToolPayloads(req1.messages);
    assert.equal(
      (firstPayloads.get(callIds[0]!)?.data as { ssid?: string })?.ssid,
      'SecretID-9',
    );
    const deviceMessage1 = req1.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === callIds[1],
    );
    assert.ok(deviceMessage1);
    const deviceContentBefore = deviceMessage1!.content ?? '';
    assert.equal(
      (firstPayloads.get(callIds[1]!)?.data as { device?: { batteryPercent?: number } })?.device
        ?.batteryPercent,
      61,
    );

    privacy.allowWifi = false;
    await controller.sendMessage('聊点别的');
    assert.equal(controller.getState().status, 'done');
    assert.equal(calls.length, 3);
    const req2 = calls[2]!;
    assert.equal(JSON.stringify(req2.messages).includes('SecretID-9'), false);
    assertToolPairing(req2.messages);
    const wifiMessage2 = req2.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === callIds[0],
    );
    assert.deepEqual(JSON.parse(wifiMessage2?.content ?? '{}'), {
      ok: false,
      blocked: true,
      reason: 'privacy_disabled',
    });
    const deviceMessage2 = req2.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === callIds[1],
    );
    assert.equal(deviceMessage2?.content, deviceContentBefore);
    const assistant2 = req2.messages.find(
      (message) => message.role === 'assistant' && message.content === '已读取。',
    );
    assert.equal(assistant2, undefined, '撤权后助手历史正文须被占位替换');
  }

  // 双保险：即使调用名不是敏感工具，toolMessage.name 为关闭类别敏感工具也阻断并置 taint。
  const nameChecked = sanitizeConversationForPrivacy(
    [
      {
        role: 'assistant',
        content: null,
        tool_calls: [tc('same', 'get_app_and_device_context')],
      },
      {
        role: 'tool',
        tool_call_id: 'same',
        name: 'get_wifi_context',
        content: JSON.stringify({ ok: true, data: { ssid: 'NameCheck-SSID' } }),
      },
      { role: 'assistant', content: '看到了。' },
    ],
    normalizeAiPrivacySettings({ allowLocation: true, allowWifi: false }),
  );
  assert.equal(
    nameChecked[1]!.content,
    '{"ok":false,"blocked":true,"reason":"privacy_disabled"}',
  );
  assert.equal(nameChecked[2]!.content, '[部分历史回复因相关隐私权限已关闭已隐藏]');
});

test('R3 P1 结构化裁剪：get_vehicle_snapshot/get_app_and_device_context 的 batteryPercent:31 与 {"ok":true} 原值原类型保留', () => {
  const snapshotContent = JSON.stringify({
    ok: true,
    tool: 'get_vehicle_snapshot',
    data: { batteryPercent: 31, ok: true, nested: { flag: true, count: 31 } },
  });
  const deviceContent = JSON.stringify({
    ok: true,
    tool: 'get_app_and_device_context',
    data: { device: { batteryPercent: 31, charging: true }, network: { transport: 'wifi' } },
  });
  const capabilitiesContent = '{"ok":true}';
  const conv = [
    {
      role: 'assistant' as const,
      content: null,
      tool_calls: [tc('w1', 'get_wifi_context')],
    },
    {
      role: 'tool' as const,
      tool_call_id: 'w1',
      name: 'get_wifi_context',
      content: JSON.stringify({ ok: true, tool: 'get_wifi_context', data: { ssid: 'true' } }),
    },
    {
      role: 'assistant' as const,
      content: null,
      tool_calls: [tc('l1', 'get_location_context')],
    },
    {
      role: 'tool' as const,
      tool_call_id: 'l1',
      name: 'get_location_context',
      content: JSON.stringify({ ok: true, data: { vehicle: { lat: 31, lon: 121 } } }),
    },
    {
      role: 'assistant' as const,
      content: '已读取。',
      tool_calls: [
        tc('s1', 'get_vehicle_snapshot'),
        tc('d1', 'get_app_and_device_context'),
        tc('c1', 'get_vehicle_capabilities'),
        tc('r1', 'report_unsupported', { feature: 'echo true 31' }),
      ],
    },
    {
      role: 'tool' as const,
      tool_call_id: 's1',
      name: 'get_vehicle_snapshot',
      content: snapshotContent,
    },
    {
      role: 'tool' as const,
      tool_call_id: 'd1',
      name: 'get_app_and_device_context',
      content: deviceContent,
    },
    {
      role: 'tool' as const,
      tool_call_id: 'c1',
      name: 'get_vehicle_capabilities',
      content: capabilitiesContent,
    },
    {
      role: 'tool' as const,
      tool_call_id: 'r1',
      name: 'report_unsupported',
      content: JSON.stringify({ ok: true, echo: ['true', 31, true] }),
    },
  ];
  const out = sanitizeConversationForPrivacy(
    conv,
    normalizeAiPrivacySettings({ allowLocation: false, allowWifi: false }),
  );
  assert.equal(out[5]!.content, snapshotContent);
  assert.equal(out[6]!.content, deviceContent);
  assert.equal(out[7]!.content, capabilitiesContent);
  const snap = JSON.parse(out[5]!.content ?? '{}') as {
    ok: boolean;
    data: { batteryPercent: number; ok: boolean; nested: { flag: boolean } };
  };
  assert.equal(snap.ok, true);
  assert.equal(typeof snap.ok, 'boolean');
  assert.equal(snap.data.batteryPercent, 31);
  assert.equal(typeof snap.data.batteryPercent, 'number');
  assert.equal(snap.data.ok, true);
  assert.equal(snap.data.nested.flag, true);
  const device = JSON.parse(out[6]!.content ?? '{}') as {
    ok: boolean;
    data: { device: { batteryPercent: number; charging: boolean } };
  };
  assert.equal(device.ok, true);
  assert.equal(device.data.device.batteryPercent, 31);
  assert.equal(typeof device.data.device.batteryPercent, 'number');
  assert.equal(device.data.device.charging, true);
  assert.equal(JSON.parse(out[7]!.content ?? '{}').ok, true);
  // 同批第 4 类 report_unsupported 参数与回显仍被撤权占位替换，class3 无参参数保留。
  assert.equal(
    out[4]!.tool_calls![3]!.function.arguments,
    '{"redacted":true,"reason":"privacy_disabled"}',
  );
  assert.equal(out[4]!.tool_calls![0]!.function.arguments, '{}');
  assert.equal(out[8]!.content, '{"ok":false,"blocked":true,"reason":"privacy_disabled"}');
  assert.equal(out[4]!.content, '[部分历史回复因相关隐私权限已关闭已隐藏]');
  assertToolPairing(out);
});

test('R4 P0 taint 后第3类无参工具参数统一为 {}，真实车况结果原值保留', async () => {
  const privacy: { allowLocation: boolean; allowWifi: boolean } = {
    allowLocation: true,
    allowWifi: true,
  };
  const maliciousArgs = { lat: 31.234567, lon: 121.654321, 'sample-net': true };
  const { controller, calls } = makeController({
    getPrivacySettings: () => privacy,
    contextTools: {
      locationPermission: async () => ({ granted: true, locationEnabled: true }),
      currentLocation: async () => ({ lat: 31.234567, lon: 121.654321 }),
      currentSsid: async () => 'Snapshot-Privacy-WiFi',
      getSuppression: () => ({ wifiSsids: ['snapshot-privacy-wifi'], places: [] }),
      getBattery: async () => ({ level: 66, isCharging: false }),
      getNetworkTransport: async () => 'wifi',
    },
    scripts: [
      () => okResult('', [tc('l1', 'get_location_context'), tc('w1', 'get_wifi_context')]),
      () => okResult('', [tc('s1', 'get_vehicle_snapshot', maliciousArgs)]),
      () => okResult('已读取。', []),
      () => okResult('好的。', []),
    ],
  });

  await controller.sendMessage('先看位置和 WiFi，再看车况');
  assert.equal(controller.getState().status, 'done');
  assert.equal(calls.length, 3);
  const snapshotTool = calls[2]!.messages.find(
    (message) => message.role === 'tool' && message.tool_call_id === 's1',
  );
  const snapshotContent = snapshotTool?.content ?? '';
  assert.ok(snapshotContent.length > 0, '应记录真实 get_vehicle_snapshot 结果');

  privacy.allowLocation = false;
  privacy.allowWifi = false;
  await controller.sendMessage('现在继续聊');
  assert.equal(controller.getState().status, 'done');
  assert.equal(calls.length, 4);
  const finalRequest = calls[3]!;
  const snapshotAssistant = finalRequest.messages.find(
    (message) =>
      message.role === 'assistant' &&
      (message.tool_calls?.some((call) => call.id === 's1') ?? false),
  );
  assert.ok(snapshotAssistant);
  const snapshotCall = snapshotAssistant!.tool_calls!.find((call) => call.id === 's1');
  assert.equal(snapshotCall?.function.arguments, '{}');
  const serialized = JSON.stringify(finalRequest.messages);
  assert.equal(serialized.includes('31.234567'), false);
  assert.equal(serialized.includes('121.654321'), false);
  assert.equal(serialized.includes('sample-net'), false);
  const snapshotToolAfter = finalRequest.messages.find(
    (message) => message.role === 'tool' && message.tool_call_id === 's1',
  );
  assert.equal(snapshotToolAfter?.content, snapshotContent);
  assertToolPairing(finalRequest.messages);
});

test('R4 P1 乱序/歧义/孤立回复整批保守重建 blocked 并按调用顺序严格配对', () => {
  const blocked = '{"ok":false,"blocked":true,"reason":"privacy_disabled"}';
  const placeholder = '[部分历史回复因相关隐私权限已关闭已隐藏]';
  const snapshotContent = JSON.stringify({
    ok: true,
    tool: 'get_vehicle_snapshot',
    data: { batteryPercent: 31 },
  });
  const wifiContent = JSON.stringify({
    ok: true,
    tool: 'get_wifi_context',
    data: { ssid: 'Out-Order-Secret-WiFi' },
  });
  const conv = [
    { role: 'user' as const, content: '查 WiFi 和车况' },
    {
      role: 'assistant' as const,
      content: '我来查。',
      tool_calls: [tc('a', 'get_wifi_context'), tc('b', 'get_vehicle_snapshot')],
    },
    // 无 name 且按 b、a 乱序返回，外加一条多余无主 tool 回复。
    { role: 'tool' as const, tool_call_id: 'b', content: snapshotContent },
    { role: 'tool' as const, tool_call_id: 'a', content: wifiContent },
    {
      role: 'tool' as const,
      tool_call_id: 'orphan-extra',
      content: JSON.stringify({ ok: true, data: { ssid: 'Orphan-Secret-SSID' } }),
    },
    { role: 'assistant' as const, content: '已读取。' },
  ];
  const before = JSON.stringify(conv);
  const out = sanitizeConversationForPrivacy(
    conv,
    normalizeAiPrivacySettings({ allowLocation: false, allowWifi: false }),
  );
  assert.equal(JSON.stringify(conv), before, '不得修改原对象');
  const toolsOut = out.filter((message) => message.role === 'tool');
  assert.equal(toolsOut.length, 2);
  assert.deepEqual(
    toolsOut.map((message) => message.tool_call_id),
    ['a', 'b'],
  );
  assert.deepEqual(
    toolsOut.map((message) => message.name),
    ['get_wifi_context', 'get_vehicle_snapshot'],
  );
  assert.equal(toolsOut.every((message) => message.content === blocked), true);
  const serialized = JSON.stringify(out);
  assert.equal(serialized.includes('Out-Order-Secret-WiFi'), false);
  assert.equal(serialized.includes('Orphan-Secret-SSID'), false);
  assert.equal(serialized.includes('batteryPercent'), false);
  const assistantBatch = out.find(
    (message) => message.role === 'assistant' && message.tool_calls !== undefined,
  );
  assert.ok(assistantBatch);
  assert.equal(assistantBatch!.content, placeholder);
  assert.deepEqual(
    assistantBatch!.tool_calls!.map((call) => call.id),
    ['a', 'b'],
  );
  assert.equal(
    assistantBatch!.tool_calls!.every((call) => call.function.arguments === '{}'),
    true,
  );
  assert.equal(out[out.length - 1]!.content, placeholder);
  assertToolPairing(out);

  // 直接输入重复/空 ID 时同样重编号修成合法配对，且不保留 SSID/第3类结果。
  const malformed = [
    {
      role: 'assistant' as const,
      content: null,
      tool_calls: [
        tc('dup', 'get_wifi_context'),
        tc('dup', 'get_vehicle_snapshot'),
        tc('', 'get_app_and_device_context'),
      ],
    },
    { role: 'tool' as const, tool_call_id: 'dup', name: 'get_wifi_context', content: wifiContent },
    {
      role: 'tool' as const,
      tool_call_id: 'dup',
      name: 'get_vehicle_snapshot',
      content: snapshotContent,
    },
    {
      role: 'tool' as const,
      tool_call_id: '',
      name: 'get_app_and_device_context',
      content: JSON.stringify({ ok: true, data: { device: { batteryPercent: 31 } } }),
    },
  ];
  const repaired = sanitizeConversationForPrivacy(
    malformed,
    normalizeAiPrivacySettings({ allowLocation: false, allowWifi: false }),
  );
  const repairedAssistant = repaired.find((message) => message.role === 'assistant')!;
  const repairedIds = repairedAssistant.tool_calls!.map((call) => call.id);
  assert.equal(repairedIds.every((id) => typeof id === 'string' && id.trim().length > 0), true);
  assert.equal(new Set(repairedIds).size, repairedIds.length);
  const repairedTools = repaired.filter((message) => message.role === 'tool');
  assert.deepEqual(
    repairedTools.map((message) => message.tool_call_id),
    repairedIds,
  );
  assert.deepEqual(
    repairedTools.map((message) => message.name),
    repairedAssistant.tool_calls!.map((call) => call.function.name),
  );
  assert.equal(repairedTools.every((message) => message.content === blocked), true);
  assert.equal(JSON.stringify(repaired).includes('Out-Order-Secret-WiFi'), false);
  assert.equal(JSON.stringify(repaired).includes('batteryPercent'), false);
  assertToolPairing(repaired);

  // 独立出现的无主孤立 tool 消息直接丢弃。
  const orphanOnly = sanitizeConversationForPrivacy(
    [
      { role: 'user' as const, content: '你好' },
      {
        role: 'tool' as const,
        tool_call_id: 'lost',
        name: 'get_wifi_context',
        content: wifiContent,
      },
      { role: 'assistant' as const, content: '完成。' },
    ],
    normalizeAiPrivacySettings({ allowLocation: false, allowWifi: false }),
  );
  assert.deepEqual(
    orphanOnly.map((message) => message.role),
    ['user', 'assistant'],
  );
  assert.equal(JSON.stringify(orphanOnly).includes('Out-Order-Secret-WiFi'), false);
});

test('R5 P2 严格配对要求原始 call.id 已规范化且与 tool_call_id 原样相等：a 与 " a " 走重建阻断', () => {
  const blocked = '{"ok":false,"blocked":true,"reason":"privacy_disabled"}';
  const conv = [
    {
      role: 'assistant' as const,
      content: null,
      tool_calls: [tc('a', 'get_wifi_context')],
    },
    {
      role: 'tool' as const,
      tool_call_id: ' a ',
      name: 'get_wifi_context',
      content: JSON.stringify({
        ok: true,
        tool: 'get_wifi_context',
        data: { ssid: 'Whitespace-Secret-WiFi' },
      }),
    },
  ];
  const out = sanitizeConversationForPrivacy(
    conv,
    normalizeAiPrivacySettings({ allowLocation: false, allowWifi: false }),
  );
  const assistant = out.find((message) => message.role === 'assistant');
  assert.ok(assistant);
  assert.deepEqual(
    assistant!.tool_calls!.map((call) => call.id),
    ['a'],
  );
  const tools = out.filter((message) => message.role === 'tool');
  assert.equal(tools.length, 1);
  assert.equal(tools[0]!.tool_call_id, 'a');
  assert.equal(tools[0]!.name, 'get_wifi_context');
  assert.equal(tools[0]!.content, blocked);
  const serialized = JSON.stringify(out);
  assert.equal(serialized.includes('Whitespace-Secret-WiFi'), false);
  assert.equal(serialized.includes('" a "'), false, '不得原样外发带空白的原始 tool_call_id');
  assertToolPairing(out);
});

test('R3 P1 判权前零读精确坐标：真实 createAiController + drive.lat/lon getter 在隐私关闭时读取 0 次', async () => {
  let latReads = 0;
  let lonReads = 0;
  const drive: Record<string, unknown> = { coordValid: 1, angle: 12, speed: '0.000000', shift_state: 1 };
  for (const key of ['lat', 'lon', 'latitude', 'longitude']) {
    Object.defineProperty(drive, key, {
      enumerable: true,
      get() {
        if (key === 'lat' || key === 'latitude') latReads += 1;
        else lonReads += 1;
        throw new Error(`pre-auth coordinate getter ${key}`);
      },
    });
  }
  const status = {
    instant: {},
    battery: { soc: 80 },
    interval: { drive },
  } as unknown as VehicleStatus;
  const fake = makeFakeClient([
    () => okResult('', [tc('s1', 'get_vehicle_snapshot'), tc('a1', 'get_app_and_device_context')]),
    () => okResult('完成。', []),
  ]);
  const controller = createAiController({
    getConfigSummary: async () => summary(),
    getConfig: async () => ({
      providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    }),
    getApiKey: async () => 'sk-test',
    openAiClient: fake.client,
    vehicleProvider: () => ({
      vehicle: {
        vin: VIN,
        vehicleTypeCode: 'DP',
        vehicleTypeName: 'P7+',
        function: {},
        equipment: { camera360: true },
        permissions: { remoteControl: { isPermanent: true, expireTime: null } },
      },
      status,
      uid: 'u1',
      isOwner: true,
      locationAvailable: statusLocationAvailableLight(status),
    }),
    getVehicleStatus: () => status,
    getPrivacySettings: () => ({ allowLocation: false, allowWifi: false }),
    contextTools: {
      getBattery: async () => ({ level: 55, isCharging: false }),
      getNetworkTransport: async () => 'wifi',
    },
  });
  await controller.sendMessage('看看车况');
  assert.equal(controller.getState().status, 'done');
  assert.equal(fake.calls.length, 2);
  assert.equal(latReads, 0, '判权前不得读取 lat/latitude getter');
  assert.equal(lonReads, 0, '判权前不得读取 lon/longitude getter');
});

test('P1 异步 fallback：getVehicleLocation Promise 成功被 await，rejection 被捕获且无未处理拒绝', async () => {
  let unhandled = 0;
  const listener = () => {
    unhandled += 1;
  };
  process.on('unhandledRejection', listener);
  try {
    const directOk = await getLocationContext({
      getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
      getVehicleLocation: async () => ({ lat: 39.9042, lon: 116.4074, headingDeg: 45 }),
      locationPermission: async () => ({ granted: false, locationEnabled: true }),
    });
    assert.equal(directOk.ok, true);
    if (!directOk.ok) return;
    assert.equal(directOk.data.vehicle?.lat, 39.9042);
    assert.equal(directOk.data.vehicle?.lon, 116.4074);

    const rejectedDirect = await getLocationContext({
      getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
      getVehicleLocation: async () => {
        throw new Error('vehicle bridge unavailable');
      },
      locationPermission: async () => ({ granted: false, locationEnabled: true }),
    });
    assert.equal(rejectedDirect.ok, true);
    if (!rejectedDirect.ok) return;
    assert.equal(rejectedDirect.data.vehicle, null);

    const resolvedRun = makeController({
      ctx: makeCtx({ location: null, locationAvailable: false }),
      getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
      contextTools: {
        getVehicleLocation: async () => ({ lat: 39.9042, lon: 116.4074, headingDeg: 30 }),
        locationPermission: async () => ({ granted: false, locationEnabled: true }),
        currentLocation: async () => null,
      },
      scripts: [
        () => okResult('', [tc('v1', 'get_location_context')]),
        () => okResult('已读到位置。', []),
      ],
    });
    await resolvedRun.controller.sendMessage('车在哪');
    assert.equal(resolvedRun.controller.getState().status, 'done');
    assert.equal(resolvedRun.calls.length, 2);
    const resolvedPayload = parseToolPayloads(resolvedRun.calls[1]!.messages).get('v1');
    assert.equal(resolvedPayload?.ok, true);
    assert.equal(
      (resolvedPayload?.data as { vehicle?: { lat?: number } })?.vehicle?.lat,
      39.9042,
    );

    const rejectedRun = makeController({
      ctx: makeCtx({ location: null, locationAvailable: false }),
      getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
      contextTools: {
        getVehicleLocation: async () => {
          throw new Error('async vehicle location rejected');
        },
        locationPermission: async () => ({ granted: false, locationEnabled: true }),
      },
      scripts: [
        () => okResult('', [tc('v2', 'get_location_context')]),
        () => okResult('暂时读不到位置。', []),
      ],
    });
    await rejectedRun.controller.sendMessage('车在哪');
    assert.equal(rejectedRun.controller.getState().status, 'done');
    assert.equal(rejectedRun.calls.length, 2);
    const rejectedPayload = parseToolPayloads(rejectedRun.calls[1]!.messages).get('v2');
    assert.equal(rejectedPayload?.ok, true);
    assert.equal((rejectedPayload?.data as { vehicle?: unknown })?.vehicle, null);
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', listener);
  }
  assert.equal(unhandled, 0);
});

test('P1 最新状态帧：new frame 刷新；getter 显式 null/缺 drive 不回退旧值；判权前不读取精确经纬度', async () => {
  // A. new frame 刷新位置与元数据。
  let latestStatus = driveStatus({
    coordValid: 1,
    latitude: 39.9042,
    longitude: 116.4074,
    angle: 90,
  });
  let lastStatusAt = 1000;
  let remaining = 120;
  const ctx = makeCtx({
    status: driveStatus({ coordValid: 1, latitude: 39.0, longitude: 116.0, angle: 10 }),
    location: { lat: 39.0, lon: 116.0, headingDeg: 10 },
    locationAvailable: true,
    statusReceivedAt: 1000,
    remoteStartRemainingSec: 999,
  });
  const refreshed = makeController({
    ctx,
    getVehicleStatus: () => latestStatus,
    getLastStatusAt: () => lastStatusAt,
    getRemoteStartRemainingSec: () => remaining,
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    contextTools: {
      locationPermission: async () => ({ granted: true, locationEnabled: true }),
      currentLocation: async () => null,
    },
    scripts: [
      () => {
        latestStatus = driveStatus({
          coordValid: 1,
          latitude: 31.2304,
          longitude: 121.4737,
          angle: 180,
        });
        lastStatusAt = 2000;
        remaining = 45;
        return okResult('', [
          tc('s1', 'get_vehicle_snapshot'),
          tc('l1', 'get_location_context'),
        ]);
      },
      () => okResult('已读取最新帧。', []),
    ],
  });
  await refreshed.controller.sendMessage('车况');
  assert.equal(refreshed.controller.getState().status, 'done');
  assert.equal(refreshed.calls.length, 2);
  const refreshedPayloads = parseToolPayloads(refreshed.calls[1]!.messages);
  const refreshedSnap = refreshedPayloads.get('s1')?.data as Record<string, unknown>;
  assert.equal(refreshedSnap?.statusReceivedAt, 2000);
  assert.equal(refreshedSnap?.remoteStartRemainingSec, 45);
  assert.equal(refreshedSnap?.locationAvailable, true);
  const refreshedLoc = refreshedPayloads.get('l1')?.data as {
    vehicle?: { lat?: number; lon?: number };
  };
  assert.equal(refreshedLoc?.vehicle?.lat, 31.2304);
  assert.equal(refreshedLoc?.vehicle?.lon, 121.4737);

  // B. getter 显式返回 null：禁止回退旧帧/旧坐标/旧时间戳。
  const explicitNull = makeController({
    ctx,
    getVehicleStatus: () => null,
    getLastStatusAt: () => null,
    getRemoteStartRemainingSec: () => null,
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    contextTools: {
      locationPermission: async () => ({ granted: true, locationEnabled: true }),
      currentLocation: async () => null,
    },
    scripts: [
      () => okResult('', [
        tc('s2', 'get_vehicle_snapshot'),
        tc('l2', 'get_location_context'),
      ]),
      () => okResult('位置暂不可用。', []),
    ],
  });
  await explicitNull.controller.sendMessage('车况');
  assert.equal(explicitNull.controller.getState().status, 'done');
  assert.equal(explicitNull.calls.length, 2);
  const nullPayloads = parseToolPayloads(explicitNull.calls[1]!.messages);
  const nullSnap = nullPayloads.get('s2')?.data as Record<string, unknown>;
  assert.equal(nullSnap?.statusReceivedAt, null);
  assert.equal(nullSnap?.remoteStartRemainingSec, null);
  assert.equal(nullSnap?.locationAvailable, false);
  assert.equal((nullPayloads.get('l2')?.data as { vehicle?: unknown })?.vehicle, null);
  const nullSerialized = JSON.stringify(explicitNull.calls[1]!.messages);
  assert.equal(nullSerialized.includes('39.9042'), false);
  assert.equal(nullSerialized.includes('116.4074'), false);

  // C. 缺 drive：locationAvailable 置 false（不保留旧 true），旧坐标也不回退。
  const missingDrive = makeController({
    ctx,
    getVehicleStatus: () => ({ instant: {}, battery: { soc: 80 } }) as unknown as VehicleStatus,
    getLastStatusAt: () => 555,
    getRemoteStartRemainingSec: () => 66,
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    contextTools: {
      locationPermission: async () => ({ granted: true, locationEnabled: true }),
      currentLocation: async () => null,
    },
    scripts: [
      () => okResult('', [
        tc('s3', 'get_vehicle_snapshot'),
        tc('l3', 'get_location_context'),
      ]),
      () => okResult('已读取。', []),
    ],
  });
  await missingDrive.controller.sendMessage('车况');
  assert.equal(missingDrive.controller.getState().status, 'done');
  assert.equal(missingDrive.calls.length, 2);
  const missingPayloads = parseToolPayloads(missingDrive.calls[1]!.messages);
  const missingSnap = missingPayloads.get('s3')?.data as Record<string, unknown>;
  assert.equal(missingSnap?.locationAvailable, false);
  assert.equal(missingSnap?.statusReceivedAt, 555);
  assert.equal(missingSnap?.remoteStartRemainingSec, 66);
  assert.equal((missingPayloads.get('l3')?.data as { vehicle?: unknown })?.vehicle, null);

  // D. 隐私关闭时读取快照/设备上下文，绝不能碰 drive.latitude/drive.longitude getter。
  let latReads = 0;
  let lonReads = 0;
  const guardedDrive: Record<string, unknown> = { coordValid: 1, angle: 0 };
  Object.defineProperty(guardedDrive, 'latitude', {
    enumerable: true,
    get() {
      latReads += 1;
      return 31.2304;
    },
  });
  Object.defineProperty(guardedDrive, 'longitude', {
    enumerable: true,
    get() {
      lonReads += 1;
      return 121.4737;
    },
  });
  const guardedStatus = {
    instant: {},
    battery: { soc: 80 },
    interval: { drive: guardedDrive },
  } as unknown as VehicleStatus;
  const noAuthReads = makeController({
    ctx: makeCtx({ status: guardedStatus, location: null, locationAvailable: true }),
    getVehicleStatus: () => guardedStatus,
    getPrivacySettings: () => ({ allowLocation: false, allowWifi: false }),
    scripts: [
      () => okResult('', [
        tc('s4', 'get_vehicle_snapshot'),
        tc('a4', 'get_app_and_device_context'),
      ]),
      () => okResult('设备正常。', []),
    ],
  });
  await noAuthReads.controller.sendMessage('车况');
  assert.equal(noAuthReads.controller.getState().status, 'done');
  assert.equal(noAuthReads.calls.length, 2);
  assert.equal(latReads, 0, '判权前不得读取精确纬度');
  assert.equal(lonReads, 0, '判权前不得读取精确经度');
});

test('P2 多车列表：缺失 vin 不拖垮整组 map，短串（<4 位）不原样外泄', async () => {
  const result = await getAppAndDeviceContext({
    getVehicles: async () => [
      { modelName: '坏车A', typeCode: 'X', vin: 'AB' } as never,
      { modelName: '坏车B', typeCode: 'X', vinTail: '12' } as never,
      { modelName: '坏车C', typeCode: 'X' } as never,
      { modelName: 'P7+', typeCode: 'DP', vin: 'LSVABCDEF12345678', current: true } as never,
      { modelName: 'MONA M03', typeCode: 'DM', vinTail: 'WXYZ', current: false } as never,
    ],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.data.vehicles, [
    { modelName: 'P7+', typeCode: 'DP', vinTail: '5678', current: true },
    { modelName: 'MONA M03', typeCode: 'DM', vinTail: 'WXYZ', current: false },
  ]);
  const serialized = JSON.stringify(result.data.vehicles);
  assert.equal(serialized.includes('"AB"'), false);
  assert.equal(serialized.includes('"12"'), false);
});

test('P2 无天气客户端时不发起请求且 approximateLocation 保持 null', async () => {
  const result = await getWeatherContext({
    getPrivacySettings: () => ({ allowLocation: true, allowWifi: false }),
    locationPermission: async () => ({ granted: true, locationEnabled: true }),
    currentLocation: async () => ({ lat: 31.2304, lon: 121.4737 }),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.data.ok, false);
  assert.equal(result.data.unavailableReason, 'unavailable');
  assert.equal(result.data.approximateLocation, null);
});

test('R3 P1 BLE 权限缓存代次守卫、stale 不当 clear、起扫前二次规则代次校验且无新增固定文本日志', () => {
  const root = new URL('../', import.meta.url);
  assert.equal(existsSync(new URL('apps/mobile/src/core/proximity-write-guard.ts', root)), false);
  const ble = readFileSync(new URL('apps/mobile/src/core/ble.ts', root), 'utf8');
  assert.equal(ble.includes("from './proximity-write-guard'"), false);
  assert.match(ble, /function isProximityWriteStale\(/);
  assert.match(
    ble,
    /type SuppressionProbeResult = 'clear' \| 'stale' \| 'wifi' \| 'place' \| 'unknown'/,
  );
  assert.equal(/suppressed \?\? 'clear'/.test(ble), false);
  assert.equal(ble.includes('scan start aborted: suppression stale'), false);

  const lacksStart = ble.indexOf('async function lacksPreciseLocation');
  const lacksEnd = ble.indexOf('async function isSuppressed', lacksStart);
  assert.ok(lacksStart >= 0 && lacksEnd > lacksStart);
  const lacksBlock = ble.slice(lacksStart, lacksEnd);
  assert.match(lacksBlock, /const accountGen = accountGeneration/);
  assert.match(lacksBlock, /const suppressionGen = suppressionGeneration/);
  assert.match(lacksBlock, /const checkGen = \+\+permissionCheckGeneration/);
  assert.match(lacksBlock, /accountGen !== accountGeneration/);
  assert.match(lacksBlock, /suppressionGen !== suppressionGeneration/);
  assert.match(lacksBlock, /checkGen !== permissionCheckGeneration/);
  const staleCheckIndex = lacksBlock.indexOf('checkGen !== permissionCheckGeneration');
  const cacheWriteIndex = lacksBlock.indexOf('preciseLocationKnown = known');
  assert.ok(staleCheckIndex >= 0 && cacheWriteIndex > staleCheckIndex, '权限缓存赋值必须在代次校验之后');
  assert.ok((ble.match(/permissionCheckGeneration \+= 1/g) ?? []).length >= 3);

  const suppressStart = ble.indexOf('async function isSuppressed');
  const suppressEnd = ble.indexOf('/** 停扫后的统一恢复入口', suppressStart);
  const suppressBlock = ble.slice(suppressStart, suppressEnd);
  assert.match(suppressBlock, /return 'stale'/);
  assert.match(suppressBlock, /if \(stillCurrent\(\)\) lastSuppressionReason = reason === 'clear' \? null : reason/);
  assert.match(suppressBlock, /checkSuppression: true/);

  const scanStart = ble.indexOf('async function startScanUnlessSuppressed');
  const scanEnd = ble.indexOf('async function setForeground', scanStart);
  const scanBlock = ble.slice(scanStart, scanEnd);
  assert.match(scanBlock, /if \(suppressed === 'stale'\)\s*\{/);
  const staleIdx = scanBlock.indexOf("if (suppressed === 'stale')");
  const heldIdx = scanBlock.indexOf("if (suppressed !== 'clear')");
  assert.ok(staleIdx >= 0 && heldIdx > staleIdx, '起扫端必须先拦截 stale，不能按 clear 放行');
  const seedCallIdx = scanBlock.indexOf('await seedProximityState(');
  const secondaryCheckIdx = scanBlock.indexOf('suppressionGen !== suppressionGeneration', seedCallIdx);
  const startScanIdx = scanBlock.indexOf('await bridge.startProximityScan(mac)', secondaryCheckIdx);
  assert.ok(seedCallIdx >= 0 && secondaryCheckIdx > seedCallIdx && startScanIdx > secondaryCheckIdx, '播种后起扫前必须二次校验规则代次');
  const secondaryBlock = scanBlock.slice(secondaryCheckIdx - 180, startScanIdx);
  assert.ok(secondaryBlock.includes('await rollbackStaleScan(mac)'));
  assert.ok(secondaryBlock.includes('await bridge.scheduleSuppressionTimer(SUPPRESSION_RECHECK_MS)'));

  assert.match(ble, /async function seedProximityState\(mac: string, isStale: \(\) => boolean\)/);
  const seedStart = ble.indexOf('async function seedProximityState');
  const seedEnd = ble.indexOf('async function startScanUnlessSuppressed', seedStart);
  const seedBlock = ble.slice(seedStart, seedEnd);
  const seedStale = seedBlock.indexOf('if (isStale()) return;');
  const writeRssi = seedBlock.indexOf('lastRssi = result.rssi');
  assert.ok(seedStale >= 0 && writeRssi > seedStale);
  const seedCallStart = ble.indexOf('await seedProximityState(');
  const seedCallBlock = ble.slice(seedCallStart, seedCallStart + 360);
  assert.ok(seedCallBlock.includes('scanChainStale(vehicleGen, accountGen, mac)'));
  assert.ok(seedCallBlock.includes('suppressionGen !== suppressionGeneration'));
});

test('R3 P1 reverseGeocode 原生静态核验：同一把 geocodeLock 串行化启动与 invalidate 清理，invalidated 后绝不启动', () => {
  const root = new URL('../', import.meta.url);
  const kotlin = readFileSync(
    new URL(
      'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengWifiLocationModule.kt',
      root,
    ),
    'utf8',
  );
  assert.match(kotlin, /ThreadPoolExecutor/);
  assert.match(kotlin, /SynchronousQueue/);
  assert.match(kotlin, /RejectedExecutionException/);
  assert.match(kotlin, /geocodeBusy\.compareAndSet\(false, true\)/);
  assert.match(kotlin, /pendingGeocodeFinishes/);
  assert.equal(kotlin.includes('newSingleThreadExecutor'), false);

  const revStart = kotlin.indexOf('@ReactMethod fun reverseGeocode');
  const revEnd = kotlin.indexOf('/** 去掉系统给 SSID 加的双引号', revStart);
  assert.ok(revStart >= 0 && revEnd > revStart);
  const rev = kotlin.slice(revStart, revEnd);
  const invalidCheck = rev.indexOf('if (geocodeInvalidated.get())');
  const presentCheck = rev.indexOf('Geocoder.isPresent()');
  const pendingAdd = rev.indexOf('pendingGeocodeFinishes.add(entry)');
  const postDelayed = rev.indexOf('handler.postDelayed(timeoutTask, timeout)');
  const api33Start = rev.indexOf('geocoder.getFromLocation(lat, lon, 1, object');
  const executorStart = rev.indexOf('geocodeExecutor.execute');
  const mainLock = rev.indexOf('synchronized(geocodeLock)', rev.indexOf('var resolveNull = false'));
  assert.ok(invalidCheck > mainLock && mainLock >= 0);
  assert.ok(presentCheck > invalidCheck);
  assert.ok(pendingAdd > presentCheck);
  assert.ok(postDelayed > pendingAdd);
  assert.ok(api33Start > postDelayed);
  assert.ok(executorStart > postDelayed);
  // 启动/注册段中间不得提前退出同一把锁（仅允许最外层 synchronized(geocodeLock)）。
  assert.equal(rev.slice(mainLock + 1, api33Start).includes('synchronized('), false);
  assert.equal(rev.slice(mainLock + 1, executorStart).includes('synchronized('), false);
  assert.match(rev, /entry\.promise\.resolve\(finalResult\)/);
  assert.match(rev, /Thread\.holdsLock\(geocodeLock\)/);
  assert.match(rev, /onGeocode[\s\S]{0,260}try\s*\{[\s\S]{0,160}formatAddress\(addresses\)/);
  assert.match(rev, /catch \(_: Exception\) \{\s*resolveNull = true/);
  assert.match(rev, /if \(resolveNull\) \{\s*finish\(null\)/);

  const invStart = kotlin.indexOf('override fun invalidate()');
  const invEnd = kotlin.indexOf('@ReactMethod fun reverseGeocode', invStart);
  assert.ok(invStart >= 0 && invEnd > invStart);
  const inv = kotlin.slice(invStart, invEnd);
  assert.match(inv, /synchronized\(geocodeLock\)\s*\{[\s\S]*geocodeInvalidated\.set\(true\)[\s\S]*for \(entry in pendingGeocodeFinishes\)[\s\S]*entry\.settled\.compareAndSet\(false, true\)[\s\S]*pendingGeocodeFinishes\.clear\(\)/);
  assert.match(inv, /runCatching \{ entry\.promise\.resolve\(null\) \}/);
  assert.match(inv, /shutdownNow\(\)/);
  assert.match(inv, /super\.invalidate\(\)/);

  const app = readFileSync(new URL('apps/mobile/App.tsx', root), 'utf8');
  const appFnStart = app.indexOf('function vehicleHasAiLocation');
  const appFnEnd = app.indexOf('/** 未配置空摘要', appFnStart);
  assert.ok(appFnStart >= 0 && appFnEnd > appFnStart);
  const appFn = app.slice(appFnStart, appFnEnd);
  assert.ok(appFn.includes('statusLocationAvailableLight'));
  assert.equal(/\b(lat|lon|latitude|longitude)\b/.test(appFn), false);
});

test('R4 P1 reverseGeocode invalidate 锁内原子夺取结算权，低版本工作线程启动前复核 invalidated/settled', () => {
  const root = new URL('../', import.meta.url);
  const kotlin = readFileSync(
    new URL(
      'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengWifiLocationModule.kt',
      root,
    ),
    'utf8',
  );
  const invStart = kotlin.indexOf('override fun invalidate()');
  const invEnd = kotlin.indexOf('@ReactMethod fun reverseGeocode', invStart);
  assert.ok(invStart >= 0 && invEnd > invStart);
  const inv = kotlin.slice(invStart, invEnd);
  const invLockStart = inv.indexOf('synchronized(geocodeLock)');
  const invAfterLock = inv.indexOf('for ((entry, timeout) in grabbed)', invLockStart);
  assert.ok(invLockStart >= 0 && invAfterLock > invLockStart);
  const invLockBody = inv.slice(invLockStart, invAfterLock);
  assert.match(invLockBody, /geocodeInvalidated\.set\(true\)/);
  assert.match(invLockBody, /for \(entry in pendingGeocodeFinishes\)/);
  assert.match(invLockBody, /if \(entry\.settled\.compareAndSet\(false, true\)\)/);
  assert.match(invLockBody, /pendingGeocodeFinishes\.clear\(\)/);
  assert.equal(invLockBody.includes('removeCallbacks'), false, 'removeCallbacks 必须在释放锁后执行');
  assert.equal(invLockBody.includes('promise.resolve'), false, 'resolve(null) 必须在释放锁后执行');
  const invOutsideLock = inv.slice(invAfterLock);
  assert.match(invOutsideLock, /handler\.removeCallbacks\(it\)/);
  assert.match(invOutsideLock, /entry\.promise\.resolve\(null\)/);
  assert.match(invOutsideLock, /geocodeExecutor\.shutdownNow\(\)/);
  assert.match(invOutsideLock, /super\.invalidate\(\)/);

  const revStart = kotlin.indexOf('@ReactMethod fun reverseGeocode');
  const revEnd = kotlin.indexOf('/** 去掉系统给 SSID 加的双引号', revStart);
  assert.ok(revStart >= 0 && revEnd > revStart);
  const rev = kotlin.slice(revStart, revEnd);
  const finishStart = rev.indexOf('fun finish(');
  const finishEnd = rev.indexOf('var resolveNull = false', finishStart);
  assert.ok(finishStart >= 0 && finishEnd > finishStart);
  const finish = rev.slice(finishStart, finishEnd);
  assert.match(
    finish,
    /pendingGeocodeFinishes\.remove\(entry\)\s*[\s\S]{0,160}entry\.settled\.compareAndSet\(false, true\)/,
  );
  assert.match(finish, /handler\.post \{ deliver\(entry, rawResult\) \}/);
  assert.match(finish, /else \{\s*deliver\(entry, rawResult\)\s*\}/);
  assert.equal(finish.includes('finalResult'), false, 'finish 不得在 post/removeCallbacks 前预计算 finalResult');
  assert.equal(finish.includes('removeCallbacks'), false, 'removeCallbacks 必须在 deliver 内先于锁内检查执行');
  assert.equal(finish.includes('geocodeInvalidated'), false, 'invalidated 检查必须收敛到 deliver 锁内');

  const deliverStart = rev.indexOf('private fun deliver(entry: GeocodeEntry, rawResult: String?)');
  assert.ok(deliverStart >= 0);
  const deliver = rev.slice(deliverStart);
  const deliverRemoveStart = deliver.indexOf('handler.removeCallbacks(it)');
  const deliverLockStart = deliver.indexOf('synchronized(geocodeLock)', deliverRemoveStart);
  const deliverCheck = deliver.indexOf(
    'val finalResult = if (geocodeInvalidated.get()) null else rawResult',
    deliverLockStart,
  );
  const deliverResolve = deliver.indexOf('entry.promise.resolve(finalResult)', deliverCheck);
  assert.ok(deliverRemoveStart >= 0 && deliverLockStart > deliverRemoveStart);
  assert.ok(deliverCheck > deliverLockStart && deliverResolve > deliverCheck);
  assert.match(
    deliver,
    /synchronized\(geocodeLock\)\s*\{[\s\S]*val finalResult = if \(geocodeInvalidated\.get\(\)\) null else rawResult[\s\S]*entry\.promise\.resolve\(finalResult\)\s*\}/,
  );

  const execStart = rev.indexOf('geocodeExecutor.execute');
  assert.ok(execStart >= 0);
  const worker = rev.slice(execStart);
  const workerLock = worker.indexOf('synchronized(geocodeLock)');
  const workerGuard = worker.indexOf(
    'if (geocodeInvalidated.get() || entry.settled.get()) return@execute',
  );
  const lowApiCall = worker.indexOf('geocoder.getFromLocation(lat, lon, 1)');
  assert.ok(workerLock >= 0);
  assert.ok(workerGuard > workerLock, '低版本工作线程启动前必须锁内复核');
  assert.ok(lowApiCall > workerGuard, '未通过启动权复核前绝不调用 Geocoder');
});
