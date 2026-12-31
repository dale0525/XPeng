/**
 * WP-A：二代只测距采集 + 三重零发令隔离（纯逻辑 + 静态源码断言）。
 *
 * 锁死：
 * - `shouldDispatchProximityAction({ collectorOnly: true }) === false`，且采集门禁下
 *   喂穿越 near 阈值的样本序列 0 派发；
 * - `ble.ts` 的 `executeV2` / `runProximityAction` 入口含采集守卫（`executeV2` 在
 *   `materials.take` 之前），连接/标定入口同样短路；采集分支源码不含发令 token；
 * - `summarizeRangingRounds` 产出的 `RangingSummary` 直方图/分位/trend 正确且
 *   `JSON.stringify` ≤ 250B（纯聚合，不含 MAC/VIN/坐标）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PROXIMITY_CONFIG,
  evaluateProximity,
  shouldDispatchProximityAction,
  summarizeRangingRounds,
} from '../packages/protocol/src/proximity.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BLE_PATH = join(ROOT, 'apps/mobile/src/core/ble.ts');
const ble = readFileSync(BLE_PATH, 'utf8');

function extractFunction(src: string, signature: string): string {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, `找不到函数：${signature}`);
  const brace = src.indexOf('{', start);
  assert.ok(brace >= 0, `找不到函数体：${signature}`);
  let depth = 0;
  for (let i = brace; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数体未闭合：${signature}`);
}

// ── 1. 纯逻辑：采集门禁恒不派发 ──

test('shouldDispatchProximityAction：collectorOnly=true 恒 false，非采集放行', () => {
  assert.equal(shouldDispatchProximityAction({ collectorOnly: true }), false);
  assert.equal(shouldDispatchProximityAction({ collectorOnly: false }), true);
});

test('采集门禁下穿越 near 阈值的样本序列 0 dispatch', () => {
  // 走近（连续 >= -75 三轮）→ 走远（连续 < -75 超过 8 s），默认配置下会触发 unlock + lock。
  const rssi: Array<number | null> = [
    -90, -90, -90,
    -70, -70, -70, -70, -70, -70,
    -90, -90, -90, -90, -90, -90, -90,
  ];
  const samples = rssi.map((r, i) => ({ t: i * 1500, rssi: r }));
  const actions = evaluateProximity(samples, DEFAULT_PROXIMITY_CONFIG);
  assert.ok(actions.includes('unlock'), '样本序列应能触发 unlock（否则断言无意义）');
  const dispatched = actions.filter(() => shouldDispatchProximityAction({ collectorOnly: true }));
  assert.equal(dispatched.length, 0, `采集模式下仍派发了动作：${dispatched.join(',')}`);
});

// ── 2. 静态源码断言：三重隔离 ──

test('executeV2 入口第一行采集守卫且在 materials.take 之前', () => {
  const body = extractFunction(ble, 'async function executeV2(options: BleV2CommandOptions)');
  assert.match(
    body,
    /^async function executeV2\(options: BleV2CommandOptions\) \{\s*if \(rangingCollectorOnly\) throw new Error\('ranging-collector: no command'\);/,
    'executeV2 函数入口第一行缺少采集守卫',
  );
  const guardAt = body.indexOf('if (rangingCollectorOnly)');
  const takeAt = body.indexOf('vaultCoordinator.prepareWrite(');
  assert.ok(guardAt >= 0 && takeAt > guardAt, '采集守卫必须在材料扣减之前（不消耗材料）');
});

test('runProximityAction 入口含纵深采集守卫', () => {
  const body = extractFunction(ble, 'async function runProximityAction(action: ProximityAction, triggerRssi: number | null = null): Promise<void>');
  assert.match(
    body,
    /^async function runProximityAction\(action: ProximityAction, triggerRssi: number \| null = null\): Promise<void> \{\s*if \(rangingCollectorOnly\) return;/,
    'runProximityAction 入口缺少采集纵深守卫',
  );
});

test('连接/标定/发令入口全部被采集模式短路', () => {
  for (const sig of [
    'async function holdLink(mac: string, options?: HoldLinkOptions): Promise<void>',
    'async function onLinkEstablished(mac: string): Promise<void>',
    'async function startLinkRssiFeed(mac: string): Promise<void>',
    'async function enterLinkMode(): Promise<void>',
  ]) {
    const body = extractFunction(ble, sig);
    assert.match(body, /\{\s*if \(rangingCollectorOnly\) return;/, `${sig} 缺少采集短路守卫`);
  }
  assert.match(
    ble,
    /async function startCalibration\(durationMs = 15000\): Promise<\{[\s\S]*?\}> \{\s*if \(rangingCollectorOnly\) return \{ ok: false, reason: 'ranging-collector', count: 0 \};/,
    'startCalibration 缺少采集短路守卫',
  );
  // 手动车控入口同样零发令。
  const prepared = extractFunction(ble, 'async function executePreparedV2(vin: string, commandCode: number, expectCommandAck = true, auth?: ControlAuthContext, commandId?: string, args?: Record<string, unknown>, shouldAbort?: () => boolean)');
  assert.match(prepared, /\{\s*if \(rangingCollectorOnly\) throw new Error\('ranging-collector: no command'\);/);
});

test('采集分支源码不含任何发令/建链 token', () => {
  const start = ble.indexOf('// >>> ranging-collector:start');
  const end = ble.indexOf('// <<< ranging-collector:end');
  assert.ok(start >= 0 && end > start, '缺少 ranging-collector 标记区');
  const region = ble.slice(start, end);
  for (const token of ['holdLink(', 'startLinkRssiFeed(', 'executeV2(', 'executePreparedV2(']) {
    assert.ok(!region.includes(token), `采集分支出现禁止 token：${token}`);
  }
  // 扫描回调的采集分支只累计 RSSI 并返回，不进入连接态/判距派发。
  const branch = ble.match(/if \(rangingCollectorOnly\) \{\s*recordRangingRound\(event\.rssi\);\s*return;\s*\}/);
  assert.ok(branch, '扫描回调缺少采集分支（应只 recordRangingRound 后返回）');
  assert.ok(!branch![0].includes('enterLinkMode'), '采集分支不得调用 enterLinkMode');
});

test('feedProximity dispatch 分支先过 shouldDispatchProximityAction', () => {
  const feed = extractFunction(ble, 'function feedProximity(rssi: number | null, scanHits?: number): void');
  assert.match(
    feed,
    /if \(action\) \{\s*if \(!shouldDispatchProximityAction\(\{ collectorOnly: rangingCollectorOnly \}\)\) return;/,
    'feedProximity 派发分支缺少纯逻辑门禁',
  );
});

test('setRangingCollectorEnabled 导出且切车重置采集状态', () => {
  assert.match(ble, /export async function setRangingCollectorEnabled\(vin: string, on: boolean\): Promise<ProximityEnableResult>/);
  assert.match(ble, /permissionDenied: true/);
  assert.match(ble, /setProximityEnabled,\n\s*setRangingCollectorEnabled,/);
  const sw = extractFunction(ble, 'async function switchVehicle(vehicle: Vehicle | null): Promise<void>');
  assert.match(sw, /clearRangingCollectorState\(\);/, 'switchVehicle 未重置采集状态');
});

// ── 2b. 长跑内存有界 + 采集态通知文案 ──

test('recordRangingRound 设滑动窗口上限（内存有界）且用独立计数控制 flush', () => {
  assert.match(ble, /const RANGING_WINDOW_MAX_ROUNDS = 600;/);
  const body = extractFunction(ble, 'function recordRangingRound(rssi: number | null): void');
  assert.match(body, /rangingRounds\.splice\(0, rangingRounds\.length - RANGING_WINDOW_MAX_ROUNDS\)/);
  assert.match(body, /rangingRoundsSeen \+= 1;/);
  assert.match(body, /rangingRoundsSeen % RANGING_FLUSH_EVERY_ROUNDS === 0/);
  // 不再靠数组长度取模触发 flush（窗口截断后长度恒定，会失真）。
  assert.ok(!/rangingRounds\.length % RANGING_FLUSH_EVERY_ROUNDS/.test(body), 'flush 仍依赖数组长度');
});

test('采集态起扫通知文案不再说自动解闭锁', () => {
  const body = extractFunction(ble, 'async function startScanUnlessSuppressed(): Promise<void>');
  assert.match(body, /rangingCollectorOnly \? '蓝牙测距采集中（不动车）' : '靠近自动解闭锁运行中'/);
});

// ── 3. RangingSummary 纯聚合 + 体量 ──

test('summarizeRangingRounds：直方图/分位/trend/近远计数与体量 ≤250B', () => {
  const rounds: Array<number | null> = [-95, -85, null, -78, -72, -72, -68, null, -55, -35];
  const summary = summarizeRangingRounds({ rounds, at: 1_700_000_000_000 });
  assert.equal(summary.at, 1_700_000_000_000);
  assert.equal(summary.win, 10);
  assert.equal(summary.n, 8);
  assert.equal(summary.miss, 2);
  assert.equal(summary.hist.length, 8);
  assert.deepEqual(summary.hist, [1, 1, 1, 2, 1, 1, 0, 1]);
  assert.equal(summary.p50, -72);
  assert.equal(summary.p90, -35);
  assert.equal(summary.trend, 1);
  assert.equal(summary.nearHits, 5);
  assert.equal(summary.farHits, 3);
  const json = JSON.stringify(summary);
  assert.ok(Buffer.byteLength(json, 'utf8') <= 250, `摘要超 250B：${Buffer.byteLength(json, 'utf8')}B`);
  assert.deepEqual(Object.keys(summary).sort(), [
    'at', 'farHits', 'hist', 'miss', 'n', 'nearHits', 'p50', 'p90', 'trend', 'win',
  ]);
});

test('summarizeRangingRounds：走远 trend=-1、持平 trend=0、全漏扫占位与体量', () => {
  const far = summarizeRangingRounds({ rounds: [-60, -60, -60, -85, -88, -92], at: 1 });
  assert.equal(far.trend, -1);
  const flat = summarizeRangingRounds({ rounds: [-70, -70, -70, -70, -70, -70], at: 1 });
  assert.equal(flat.trend, 0);
  const empty = summarizeRangingRounds({ rounds: [null, null, null], at: 1 });
  assert.equal(empty.n, 0);
  assert.equal(empty.miss, 3);
  assert.deepEqual(empty.hist, [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(empty.trend, 0);
  // 长会话累计（大计数）仍 ≤250B。
  const big = summarizeRangingRounds({
    rounds: Array.from({ length: 9999 }, (_, i) => (i % 3 === 0 ? null : -70 - (i % 30))),
    at: 1_700_000_000_000,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(big), 'utf8') <= 250, '大计数摘要超 250B');
});
