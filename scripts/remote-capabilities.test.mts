/**
 * 官方远程能力旁路采集（Spec §1.6）——纯逻辑单测。
 *
 * 覆盖三种响应形态归一、非法输入降级、按 vin 缓存、超时/异常静默返回 error、
 * 固定调用路径与 body、清缓存。所有期望值来自 §1.6 的判据，不重算实现。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearRemoteCapabilitiesCache,
  getCachedRemoteCapabilities,
  parseRemoteCapabilitiesResponse,
  probeRemoteCapabilities,
  shouldLogRemoteCapabilities,
  type RemoteCapabilitiesResult,
} from '../apps/mobile/src/core/remote-capabilities.ts';
import { createRedactor, remoteCapabilitiesLogLine } from '../packages/protocol/src/diagnostic-log.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile/App.tsx');

test('string[] 原样返回', () => {
  assert.deepEqual(parseRemoteCapabilitiesResponse(['WHEEL_HEAT', 'FRONT_MIRROR_HEAT']), [
    'WHEEL_HEAT',
    'FRONT_MIRROR_HEAT',
  ]);
  assert.deepEqual(parseRemoteCapabilitiesResponse([]), []);
});

test('{code,desc}[] 取 code', () => {
  assert.deepEqual(
    parseRemoteCapabilitiesResponse([
      { code: 'WHEEL_HEAT', desc: '方向盘加热' },
      { code: 'FRONT_MIRROR_HEAT' },
    ]),
    ['WHEEL_HEAT', 'FRONT_MIRROR_HEAT'],
  );
});

test('Record<string,boolean> 取 true 键', () => {
  assert.deepEqual(
    parseRemoteCapabilitiesResponse({ WHEEL_HEAT: true, FRONT_MIRROR_HEAT: false, SEAT_HEAT: true }),
    ['WHEEL_HEAT', 'SEAT_HEAT'],
  );
  assert.deepEqual(parseRemoteCapabilitiesResponse({}), []);
});

test('非法输入返回 null', () => {
  assert.equal(parseRemoteCapabilitiesResponse(null), null);
  assert.equal(parseRemoteCapabilitiesResponse(undefined), null);
  assert.equal(parseRemoteCapabilitiesResponse('WHEEL_HEAT'), null);
  assert.equal(parseRemoteCapabilitiesResponse(42), null);
  // 混合非法项：数组里既不是 string 也不是带 string code 的对象。
  assert.equal(parseRemoteCapabilitiesResponse(['WHEEL_HEAT', 42]), null);
  assert.equal(parseRemoteCapabilitiesResponse([{ code: 42 }]), null);
  // 对象里出现非布尔值，不当作 Record<string,boolean>。
  assert.equal(parseRemoteCapabilitiesResponse({ WHEEL_HEAT: true, other: 'x' }), null);
});

test('capabilities 包络（#19）：数组/JSON 字符串/空数组归一，非法仍 null', () => {
  // 官方实际下发形态：{ vin, uid, capabilities: string[] }
  assert.deepEqual(
    parseRemoteCapabilitiesResponse({
      vin: 'VIN-A',
      uid: 25400867,
      capabilities: ['WHEEL_HEAT', 'FRONT_MIRROR_HEAT'],
    }),
    ['WHEEL_HEAT', 'FRONT_MIRROR_HEAT'],
  );
  // 落库形态：capabilities 为 JSON 字符串。
  assert.deepEqual(parseRemoteCapabilitiesResponse({ capabilities: '["WHEEL_HEAT"]' }), ['WHEEL_HEAT']);
  assert.deepEqual(parseRemoteCapabilitiesResponse({ capabilities: '[]' }), []);
  assert.deepEqual(parseRemoteCapabilitiesResponse({ capabilities: [] }), []);
  // 包络内的 Record<string,boolean> 也归一。
  assert.deepEqual(parseRemoteCapabilitiesResponse({ capabilities: { A: true, B: false } }), ['A']);
  // 非法：包络内非法项 / 非法 JSON / 非布尔 Record / 非数组非对象。
  assert.equal(parseRemoteCapabilitiesResponse({ capabilities: [42] }), null);
  assert.equal(parseRemoteCapabilitiesResponse({ capabilities: { a: 'x' } }), null);
  assert.equal(parseRemoteCapabilitiesResponse({ capabilities: 'not-json' }), null);
  assert.equal(parseRemoteCapabilitiesResponse({ capabilities: 'null' }), null);
  assert.equal(parseRemoteCapabilitiesResponse({ capabilities: 42 }), null);
  assert.equal(parseRemoteCapabilitiesResponse({ capabilities: undefined }), null);
});

test('probe 成功：固定路径 + {vin} body，并写入按 vin 缓存', async () => {
  clearRemoteCapabilitiesCache();
  const calls: Array<{ path: string; body: unknown }> = [];
  const result = await probeRemoteCapabilities(
    async (path, body) => {
      calls.push({ path, body });
      return ['WHEEL_HEAT', { code: 'SEAT_HEAT' }];
    },
    'VIN-A',
  );
  assert.deepEqual(result, { vin: 'VIN-A', result: 'ok', keys: ['WHEEL_HEAT', 'SEAT_HEAT'] });
  assert.deepEqual(calls, [{ path: '/biz/v5/vehicle/remoteCapabilities', body: { vin: 'VIN-A' } }]);
  assert.deepEqual(getCachedRemoteCapabilities('VIN-A'), ['WHEEL_HEAT', 'SEAT_HEAT']);
  // 未缓存的 vin 返回 null。
  assert.equal(getCachedRemoteCapabilities('VIN-B'), null);
  clearRemoteCapabilitiesCache();
});

test('probe 超时：静默返回 error，不抛', async () => {
  clearRemoteCapabilitiesCache();
  const started = Date.now();
  const result = await probeRemoteCapabilities(
    () => new Promise((resolve) => setTimeout(() => resolve(['WHEEL_HEAT']), 200)),
    'VIN-SLOW',
    30,
  );
  assert.equal(result.result, 'error');
  assert.ok(Date.now() - started < 180, '应在超时后立即返回，不等底层完成');
  // 超时不写缓存。
  assert.equal(getCachedRemoteCapabilities('VIN-SLOW'), null);
});

test('probe 抛异常：静默返回 error；带数字 code 时回传 code', async () => {
  const plain = await probeRemoteCapabilities(async () => {
    throw new Error('boom');
  }, 'VIN-ERR');
  assert.equal(plain.result, 'error');

  const coded = await probeRemoteCapabilities(async () => {
    throw Object.assign(new Error('rejected'), { code: 40101 });
  }, 'VIN-CODE');
  assert.deepEqual(coded, { vin: 'VIN-CODE', result: 'error', code: 40101 });
});

test('probe 解析失败（null）：返回 error + shape 字段形状且不写缓存', async () => {
  clearRemoteCapabilitiesCache();
  const result = await probeRemoteCapabilities(async () => 'not-a-valid-shape', 'VIN-BAD');
  assert.equal(result.result, 'error');
  assert.equal(getCachedRemoteCapabilities('VIN-BAD'), null);
  // 非对象 payload → fieldShapes 返回 '-'。
  assert.equal(result.result === 'error' ? result.shape : undefined, '-');

  const envelopeBad = await probeRemoteCapabilities(
    async () => ({ vin: 'VIN-S', uid: 1, capabilities: [42] }),
    'VIN-SHAPE',
  );
  assert.deepEqual(envelopeBad, {
    vin: 'VIN-SHAPE',
    result: 'error',
    shape: 'capabilities:array(1),uid:number,vin:string(5)',
  });
  assert.equal(getCachedRemoteCapabilities('VIN-SHAPE'), null);

  // payload undefined（例如 data 不在 r.json.data）→ shape='-'。
  const undefinedPayload = await probeRemoteCapabilities(async () => undefined, 'VIN-UNDEF');
  assert.deepEqual(undefinedPayload, { vin: 'VIN-UNDEF', result: 'error', shape: '-' });
});

test('probe 成功：capabilities 包络响应写入缓存', async () => {
  clearRemoteCapabilitiesCache();
  const result = await probeRemoteCapabilities(
    async () => ({ vin: 'VIN-E', uid: 25400867, capabilities: '["WHEEL_HEAT","AUTO_PARK"]' }),
    'VIN-E',
  );
  assert.deepEqual(result, { vin: 'VIN-E', result: 'ok', keys: ['WHEEL_HEAT', 'AUTO_PARK'] });
  assert.deepEqual(getCachedRemoteCapabilities('VIN-E'), ['WHEEL_HEAT', 'AUTO_PARK']);
  clearRemoteCapabilitiesCache();
});

test('remotecap error 行 C1：提供 shape 时在 code= 后追加，ok 行不变', () => {
  const redactor = createRedactor('salt-a');
  const withShape = remoteCapabilitiesLogLine(redactor, {
    vin: 'VIN-A',
    result: 'error',
    code: 502,
    shape: 'capabilities:array(1),uid:number,vin:string(5)',
  });
  assert.match(
    withShape,
    /^remotecap vin=[0-9a-f]{8} result=error code=502 shape=capabilities:array\(1\),uid:number,vin:string\(5\)$/,
  );
  const shapeOnly = remoteCapabilitiesLogLine(redactor, {
    vin: 'VIN-A',
    result: 'error',
    shape: '-',
  });
  assert.match(shapeOnly, /^remotecap vin=[0-9a-f]{8} result=error code=- shape=-$/);
  // 未提供 shape 时格式不变。
  assert.match(
    remoteCapabilitiesLogLine(redactor, { vin: 'VIN-A', result: 'error', code: 502 }),
    /^remotecap vin=[0-9a-f]{8} result=error code=502$/,
  );
  // ok 行不受 shape 影响。
  assert.match(
    remoteCapabilitiesLogLine(redactor, {
      vin: 'VIN-A',
      result: 'ok',
      keys: ['WHEEL_HEAT'],
      shape: 'should-not-appear',
    }),
    /^remotecap vin=[0-9a-f]{8} result=ok count=1 keys=WHEEL_HEAT$/,
  );
});

test('shouldLogRemoteCapabilities：首次写；error 非终态（error→ok 补写）；ok 是终态', () => {
  const logged = new Map<string, 'ok' | 'error'>();
  assert.equal(shouldLogRemoteCapabilities(logged, 'VIN-A', 'error'), true);
  logged.set('VIN-A', 'error');
  // 重复 error 不刷屏。
  assert.equal(shouldLogRemoteCapabilities(logged, 'VIN-A', 'error'), false);
  // error → ok 是变更，必须补写。
  assert.equal(shouldLogRemoteCapabilities(logged, 'VIN-A', 'ok'), true);
  logged.set('VIN-A', 'ok');
  // ok 之后再 ok / error 都不再写（ok 是终态）。
  assert.equal(shouldLogRemoteCapabilities(logged, 'VIN-A', 'ok'), false);
  assert.equal(shouldLogRemoteCapabilities(logged, 'VIN-A', 'error'), false);
  // 另一个 vin 互不影响。
  assert.equal(shouldLogRemoteCapabilities(logged, 'VIN-B', 'ok'), true);
});

test('remotecap：先 error 后 ok 必须出现 result=ok 行（P1-5）', async () => {
  clearRemoteCapabilitiesCache();
  const logged = new Map<string, 'ok' | 'error'>();
  const redactor = createRedactor();
  const lines: string[] = [];
  const log = (result: RemoteCapabilitiesResult): void => {
    if (!shouldLogRemoteCapabilities(logged, result.vin, result.result)) return;
    logged.set(result.vin, result.result);
    lines.push(
      remoteCapabilitiesLogLine(
        redactor,
        result.result === 'ok'
          ? { vin: result.vin, result: 'ok', keys: result.keys }
          : { vin: result.vin, result: 'error', code: result.code },
      ),
    );
  };
  // 1) 切车旁路探测超时 → 写 error 行。
  log(await probeRemoteCapabilities(async () => {
    throw new Error('timeout');
  }, 'VIN-X'));
  // 2) 导出前补探成功（ensureRemoteCapabilities 走同一条 probe）→ 必须补写 ok 行。
  log(await probeRemoteCapabilities(async () => ['WHEEL_HEAT'], 'VIN-X'));
  // 3) 再探一次成功 → 不重复写。
  log(await probeRemoteCapabilities(async () => ['WHEEL_HEAT'], 'VIN-X'));

  assert.equal(lines.length, 2, `应写 error + ok 两行，实际 ${lines.length}`);
  assert.match(lines[0], /^remotecap vin=[0-9a-f]{8} result=error code=-$/);
  assert.match(lines[1], /^remotecap vin=[0-9a-f]{8} result=ok count=1 keys=WHEEL_HEAT$/);
  assert.deepEqual(getCachedRemoteCapabilities('VIN-X'), ['WHEEL_HEAT']);
  clearRemoteCapabilitiesCache();
});

test('App 接线：remotecap 去重记录每 vin 结果类型，且改走 diagRemoteCapabilities 包装', () => {
  const app = readFileSync(APP, 'utf8');
  // 记录 Map<vin, 'ok'|'error'>，error 非终态由 shouldLogRemoteCapabilities 判定。
  assert.match(app, /const remoteCapLoggedVins = useRef<Map<string, 'ok' \| 'error'>>\(new Map\(\)\)/);
  assert.match(app, /shouldLogRemoteCapabilities\(remoteCapLoggedVins\.current, vin, result\.result\)/);
  assert.match(app, /remoteCapLoggedVins\.current\.set\(vin, result\.result\)/);
  // 体检快照行统一走 diag.ts 的包装（P3-4），不再直接 diagLog(xxxLogLine(redactor, ...))。
  assert.match(app, /diagRemoteCapabilities\(/);
  assert.match(app, /diagVehicleFunctions\(/);
  assert.match(app, /diagStatusSchema\(/);
  assert.ok(!app.includes('remoteCapabilitiesLogLine'), 'App.tsx 仍直接调用 remoteCapabilitiesLogLine');
  assert.ok(!app.includes('vehicleFunctionsLogLine'), 'App.tsx 仍直接调用 vehicleFunctionsLogLine');
  assert.ok(!app.includes('statusSchemaLogLine('), 'App.tsx 仍直接调用 statusSchemaLogLine');
  // ensureRemoteCapabilities 复用 probeAndLogRemoteCapabilities（成功即补写 ok 行）。
  assert.match(app, /await probeAndLogRemoteCapabilities\(vin\)/);
});
