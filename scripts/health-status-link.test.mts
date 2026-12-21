/**
 * A2 体检报告「状态链路」诊断补齐的单测（S 级快修二期 · 项 1）。
 *
 * 覆盖三块：
 * 1) `downlink` 行进 `[cloud trace]`，topic 只留通道类别前缀（uid / deviceId 一律丢）；
 * 2) `statusadopt` / `statusdrop` 行压缩为 `cloud.status` / `cloud.statusDrop`，
 *    并在 `[cloud]` 段渲染成 `status at=… frames=… lastdrop=…`；
 * 3) `acceptPushVerdict` 把三种拒绝原因（in-flight / ignore-window / replay）带出来，
 *    布尔入口 `acceptPush` 行为不变；`VehicleRuntime` 的状态到达时刻 / 帧数随切车与断链清零。
 *
 * `car.ts` / 原生依赖 react-native 与 Android，Node 里加载不了：接线部分（诊断行拼装、
 * SUBACK 回传）用源码静态断言钉住，与仓库既有 `*-static.test.mts` 同口径。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compactDiagLineForSnapshot,
  parseHealthSnapshot,
  renderHealthReport,
  serializeHealthSnapshot,
  type HealthSnapshot,
} from '../apps/mobile/src/core/health-snapshot.ts';
import { topicChannelPrefix } from '../packages/protocol/src/diagnostic-log.ts';
import { acceptPush, acceptPushVerdict } from '../packages/protocol/src/status-freshness.ts';
import {
  createVehicleRuntime,
  resetForDisconnect,
  resetForSwitch,
} from '../packages/protocol/src/vehicle-runtime.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readApp = (relative: string): string => readFileSync(join(ROOT, 'apps/mobile', relative), 'utf8');
const NOW = Date.UTC(2026, 11, 7, 10, 22, 33);

function baseSnapshot(overrides: Partial<HealthSnapshot> = {}): HealthSnapshot {
  return {
    v: 1,
    bucket: '3f9a1c02',
    updatedAt: NOW,
    typeCode: 'DM',
    cloud: {},
    ble: { trace: [] },
    cloudTrace: [],
    ...overrides,
  };
}

// ── 1. 通道前缀 ──

test('topicChannelPrefix：只留结构性通道段，其余段（uid/deviceId）整体丢弃', () => {
  assert.equal(topicChannelPrefix('Xmart/Msg/User/1234567890'), 'Xmart/Msg/User/...');
  assert.equal(topicChannelPrefix('Xp/Msg/Push/device-42'), 'Xp/Msg/Push/...');
  assert.equal(topicChannelPrefix('Mona/Send/User/1000001'), 'Mona/Send/User/...');
  // 纯结构主题（没有敏感段）原样保留，不加省略号。
  assert.equal(topicChannelPrefix('Xmart/Msg/User'), 'Xmart/Msg/User');
  // 一个结构段都没有：不输出任何原文。
  assert.equal(topicChannelPrefix('8f3a2b1c/whatever'), '-');
  assert.equal(topicChannelPrefix(''), '-');
  assert.equal(topicChannelPrefix('lsvam4187n2000001'), '-');
});

test('topicChannelPrefix：哈希后的主题同样只留前缀（双道脱敏后仍是前缀）', () => {
  // redactor.topic() 会把非结构段变成 8 位哈希；再过前缀截断，连哈希都不进报告。
  assert.equal(topicChannelPrefix('Xmart/Msg/User/a1b2c3d4'), 'Xmart/Msg/User/...');
  assert.equal(topicChannelPrefix('Mona/Msg/User/a1b2c3d4/#'), 'Mona/Msg/User/...');
});

// ── 2. downlink 行进快照 ──

test('compact downlink：进 [cloud trace]，topic 只剩通道类别前缀', () => {
  const line =
    'downlink topic=Xmart/Msg/User/a1b2c3d4 serviceType=19 msgType=2 hasVin=true' +
    ' vin=9f8e7d6c current=1a2b3c4d matchedCurrent=true';
  const patch = compactDiagLineForSnapshot(line, NOW);
  assert.ok(patch?.cloudTrace);
  assert.equal(patch.cloudTrace.at, NOW);
  assert.match(patch.cloudTrace.line, /^downlink topic=Xmart\/Msg\/User\/\.\.\. /);
  assert.ok(!patch.cloudTrace.line.includes('a1b2c3d4'), 'topic 里的 uid 哈希不得留下');
  assert.ok(patch.cloudTrace.line.includes('serviceType=19'));
  assert.ok(patch.cloudTrace.line.includes('matchedCurrent=true'));
});

test('compact downlink：异车丢弃标记仍保留（dropped=foreign-vin）', () => {
  const line =
    'downlink topic=Xp/Msg/Push/dev-42 serviceType=19 msgType=2 hasVin=true' +
    ' vin=9f8e7d6c current=1a2b3c4d matchedCurrent=false dropped=foreign-vin';
  const patch = compactDiagLineForSnapshot(line, NOW);
  assert.ok(patch?.cloudTrace);
  assert.match(patch.cloudTrace.line, /^downlink topic=Xp\/Msg\/Push\/\.\.\. /);
  assert.ok(patch.cloudTrace.line.includes('dropped=foreign-vin'));
});

// ── 3. statusadopt / statusdrop 行 ──

test('compact statusadopt：只留帧数，归到 cloud.status', () => {
  const patch = compactDiagLineForSnapshot('statusadopt frames=7', NOW);
  assert.deepEqual(patch, { cloud: { status: { at: NOW, frames: 7 } } });
});

test('compact statusadopt：脏帧数夹到合法范围', () => {
  assert.deepEqual(compactDiagLineForSnapshot('statusadopt frames=abc', NOW)?.cloud?.status, {
    at: NOW,
    frames: 0,
  });
});

test('compact statusdrop：只留原因 token（no-instant / timeout …）', () => {
  const noInstant = compactDiagLineForSnapshot(
    'statusdrop reason=no-instant serviceType=19 msgType=2 keys=msg,code,interval',
    NOW,
  );
  assert.deepEqual(noInstant, { cloud: { statusDrop: { at: NOW, reason: 'no-instant' } } });
  const timeout = compactDiagLineForSnapshot('statusdrop reason=timeout elapsedMs=15002', NOW);
  assert.deepEqual(timeout?.cloud?.statusDrop, { at: NOW, reason: 'timeout' });
});

test('compact statusdrop：非法原因不得把任意文本写进快照', () => {
  const patch = compactDiagLineForSnapshot('statusdrop reason=Uid-123456', NOW);
  assert.deepEqual(patch?.cloud?.statusDrop, { at: NOW, reason: '-' });
});

// ── 4. 报告 [cloud] 段 ──

test('报告 [cloud] 恒有 status 行：一帧未到就是 at=- frames=0', () => {
  const report = renderHealthReport({
    appVersion: '0.21.1',
    capturedAt: NOW,
    modelName: 'M03',
    typeCode: 'DM',
    snapshot: baseSnapshot(),
  });
  assert.match(report, /status at=- frames=0 lastdrop=-/);
  // 不能写死「未接入」之类断言。
  assert.ok(!report.includes('未接入'));
});

test('报告 [cloud]：帧数 / 最后丢弃原因 / 到达时刻（含秒）都上屏', () => {
  const report = renderHealthReport({
    appVersion: '0.21.1',
    capturedAt: NOW,
    modelName: 'M03',
    typeCode: 'DM',
    snapshot: baseSnapshot({
      cloud: {
        status: { at: NOW, frames: 12 },
        statusDrop: { at: NOW, reason: 'no-instant' },
      },
    }),
  });
  assert.match(report, /status at=\d{2}:\d{2}:\d{2} frames=12 lastdrop=no-instant/);
});

test('报告：downlink 行进 [cloud trace]，topic 前缀不泄漏 uid', () => {
  const line =
    'downlink topic=Xmart/Msg/User/a1b2c3d4 serviceType=19 msgType=2 hasVin=true' +
    ' vin=9f8e7d6c current=1a2b3c4d matchedCurrent=true';
  const patch = compactDiagLineForSnapshot(line, NOW)!;
  const report = renderHealthReport({
    appVersion: '0.21.1',
    capturedAt: NOW,
    modelName: 'M03',
    typeCode: 'DM',
    snapshot: baseSnapshot({ cloudTrace: [patch.cloudTrace!] }),
  });
  assert.match(report, /\[cloud trace\]/);
  assert.match(report, /downlink topic=Xmart\/Msg\/User\/\.\.\./);
  assert.ok(!report.includes('a1b2c3d4'));
});

test('快照落盘往返：status / statusDrop 保留，且非法原因归一为 -', () => {
  const snap = baseSnapshot({
    cloud: {
      status: { at: NOW, frames: 5 },
      statusDrop: { at: NOW, reason: 'no-instant' },
    },
  });
  const parsed = parseHealthSnapshot(serializeHealthSnapshot(snap));
  assert.deepEqual(parsed?.cloud.status, { at: NOW, frames: 5 });
  assert.deepEqual(parsed?.cloud.statusDrop, { at: NOW, reason: 'no-instant' });

  // 脏快照（历史遗留 / 手工改盘）不得把任意文本透传到报告。
  const dirty = parseHealthSnapshot(
    JSON.stringify({
      ...snap,
      cloud: { statusDrop: { at: NOW, reason: 'uid-123456789 abc' } },
    }),
  );
  assert.equal(dirty?.cloud.statusDrop?.reason, '-');
});

// ── 5. acceptPushVerdict / acceptPush ──

test('acceptPushVerdict：三种拒绝各自带出原因', () => {
  const seen = new Set<string>(['dup-1']);
  const base = { msgId: 'm-1', now: 1_000, ignoreUntil: 0, seen };
  assert.deepEqual(
    acceptPushVerdict({ ...base, isReply: false, statusQueryInFlight: true }),
    { accepted: false, reason: 'in-flight' },
  );
  assert.deepEqual(acceptPushVerdict({ ...base, isReply: false, ignoreUntil: 2_000 }), {
    accepted: false,
    reason: 'ignore-window',
  });
  assert.deepEqual(acceptPushVerdict({ ...base, isReply: false, msgId: 'dup-1' }), {
    accepted: false,
    reason: 'replay',
  });
  assert.deepEqual(acceptPushVerdict({ ...base, isReply: true }), { accepted: true });
});

test('acceptPush（布尔入口）与 verdict 完全同判，行为不变', () => {
  const cases = [
    { isReply: true, msgId: 'a', statusQueryInFlight: true },
    { isReply: false, msgId: 'a', statusQueryInFlight: true },
    { isReply: false, msgId: 'a', ignoreUntil: 5_000 },
    { isReply: false, msgId: 'b', ignoreUntil: 0 },
  ];
  for (const item of cases) {
    const makeArgs = () => ({
      isReply: item.isReply,
      msgId: item.msgId,
      now: 1_000,
      ignoreUntil: item.ignoreUntil ?? 0,
      seen: new Set<string>(['a']),
      statusQueryInFlight: item.statusQueryInFlight,
    });
    assert.equal(acceptPush(makeArgs()), acceptPushVerdict(makeArgs()).accepted);
  }
});

test('被 in-flight 拦下的 msg_id 不进去重集（否则回执后真快照会被当重放）', () => {
  const seen = new Set<string>();
  acceptPushVerdict({
    isReply: false,
    msgId: 'm-9',
    now: 1_000,
    ignoreUntil: 0,
    seen,
    statusQueryInFlight: true,
  });
  assert.equal(seen.has('m-9'), false);
});

// ── 6. VehicleRuntime 的状态到达时刻 / 帧数 ──

test('runtime：新运行时 statusAt 为空、帧数 0', () => {
  const runtime = createVehicleRuntime();
  assert.equal(runtime.statusAt, null);
  assert.equal(runtime.statusFrames, 0);
});

test('runtime：切车与断链都把状态到达时刻 / 帧数清零', () => {
  const runtime = createVehicleRuntime();
  runtime.statusAt = 123;
  runtime.statusFrames = 9;
  resetForSwitch(runtime, 'L1NSPGHA0P2000001', '42');
  assert.equal(runtime.statusAt, null);
  assert.equal(runtime.statusFrames, 0);
  runtime.statusAt = 456;
  runtime.statusFrames = 3;
  resetForDisconnect(runtime);
  assert.equal(runtime.statusAt, null);
  assert.equal(runtime.statusFrames, 0);
});

// ── 7. 接线静态断言（car.ts / 原生）────────────────────────────

test('car.ts：状态采纳记 statusadopt、丢弃按原因记 statusdrop（键名不含取值）', () => {
  const car = readApp('src/core/car.ts');
  assert.match(car, /this\.runtime\.statusAt = Date\.now\(\)/, '状态采纳时未更新 statusAt');
  assert.match(car, /this\.runtime\.statusFrames \+= 1/, '状态采纳时未累加帧数');
  assert.match(car, /diagLog\(`statusadopt frames=\$\{this\.runtime\.statusFrames\}`\)/);
  // if/else：无 instant 或被新鲜度守卫丢弃时必须有 else 分支落 statusdrop。
  assert.match(car, /const verdict = acceptPushVerdict\(\{/);
  assert.match(car, /const reason = accepted \? 'no-instant' : \(verdict\.reason \?\? 'dropped'\)/);
  assert.match(car, /`statusdrop reason=\$\{reason\}`/);
  assert.match(car, /keys=\$\{topLevelKeyNames\(content\)\}/);
  // 读状态超时 / 发布失败各一条（耗时，无报文）。
  assert.match(car, /statusdrop reason=timeout elapsedMs=/);
  assert.match(car, /statusdrop reason=publish-failed elapsedMs=/);
});

test('car.ts：建连另写 mqttlink 行（返回码 + 通道前缀 + SUBACK 摘要）', () => {
  const car = readApp('src/core/car.ts');
  assert.match(car, /const rc = typeof connResult === 'number' \? connResult : \(connResult\?\.rc \?\? -1\);/);
  assert.match(car, /const subCodes =\s*\n?\s*typeof connResult === 'number' \|\| !Array\.isArray\(connResult\?\.sub\) \? \[\] : connResult\.sub;/);
  assert.match(car, /diagLog\(\s*`mqttlink rc=\$\{rc\} topics=\$\{Object\.keys\(topics\)\.length\}`/);
  assert.match(car, /topicChannelPrefix\(redactor\.topic\(topic\)\)/);
  assert.match(car, /slice\(0, MQTT_LINK_MAX_NAMES\)/);
  assert.match(car, /sub=\$\{subackSummary\(subCodes\)\}/);
  // 不得把完整主题原文写进日志（只有前缀函数参与拼装）。
  assert.ok(!/names=\$\{[^}]*\.join\(','\)\}/.test(car.replace(/topicChannelPrefix\(redactor\.topic\(topic\)\)/g, '')), 'names 里出现了未脱敏主题');
});

test('原生：SUBACK 逐 topic 返回码回传 JS，QoS 与订阅报文不变', () => {
  const kt = readFileSync(
    join(
      ROOT,
      'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/net/MqttClient.kt',
    ),
    'utf8',
  );
  assert.match(kt, /fun subscribe\(topics: List<String>\): List<Int>/);
  assert.match(kt, /9 -> \{/);
  assert.match(kt, /subackCodes = codes/);
  assert.match(kt, /subackLatch\.countDown\(\)/);
  assert.match(kt, /subackLatch\.await\(SUBACK_TIMEOUT_MS/);
  // 订阅报文与 QoS 必须逐字保持（不能顺手改协议行为）。
  assert.match(kt, /body \+= 1 \/\/ QoS 1/);
  assert.match(kt, /write\(frame\(0x82, body\.toByteArray\(\)\)\)/);

  const bridge = readFileSync(
    join(
      ROOT,
      'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengNetModule.kt',
    ),
    'utf8',
  );
  assert.match(bridge, /val codes = if \(rc == 0\) client\.subscribe\(topics\) else emptyList\(\)/);
  assert.match(bridge, /result\.putInt\("rc", rc\)/);
  assert.match(bridge, /result\.putArray\("sub", sub\)/);
  assert.match(bridge, /promise\.resolve\(result\)/);
  // 连接/发布逻辑不得因诊断而改变。
  assert.match(bridge, /val rc = client\.connect\(\)/);
});