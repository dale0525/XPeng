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

test('probe 解析失败（null）：返回 error 且不写缓存', async () => {
  clearRemoteCapabilitiesCache();
  const result = await probeRemoteCapabilities(async () => 'not-a-valid-shape', 'VIN-BAD');
  assert.equal(result.result, 'error');
  assert.equal(getCachedRemoteCapabilities('VIN-BAD'), null);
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
