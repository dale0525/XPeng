/**
 * A2 体检报告「状态链路」诊断补齐的单测（S 级快修二期 · 项 1，含修复轮 1 F1–F6/F11）。
 *
 * 覆盖：
 * 1) `downlink` 行进 `[cloud trace]`，topic 只留通道类别前缀（uid / deviceId 一律丢），
 *    读/写两道都前缀化，认不出 `topic=` 时 fail-closed 丢弃；
 * 2) `statusadopt` / `statusdrop` / `mqttlink` 行压缩与 `[cloud]` 段渲染；
 *    只有状态帧（st=19 或带状态域键）才记 statusdrop，采纳后清 lastdrop；
 * 3) `acceptPushVerdict` 把三种拒绝原因带出来，布尔入口 `acceptPush` 行为不变；
 *    `VehicleRuntime.statusFrames` 随切车与断链清零；
 * 4) `mqttConnect` 返回契约恒为 CONNACK 数字（旧 JS 旧写法 `rc !== 0` 不会误判），
 *    SUBACK 走独立 `mqttLastSuback`；`safeKeyNames` / `mqttLinkLogLine` 纯函数输出断言；
 * 5) 报告裁剪优先淘汰 `downlink` 行，保留 cloudcmd/ack/reject/diff 云控证据。
 *
 * `car.ts` / 原生依赖 react-native 与 Android，Node 里加载不了：接线部分用源码静态断言钉住，
 * 与仓库既有 `*-static.test.mts` 同口径。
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
import {
  createRedactor,
  MQTT_LINK_MAX_NAMES,
  mqttLinkLogLine,
  safeKeyNames,
  topicChannelPrefix,
} from '../packages/protocol/src/diagnostic-log.ts';
import { normalizeSubackCodes } from '../packages/protocol/src/mqtt.ts';
import {
  acceptPush,
  acceptPushVerdict,
  isStatusFrame,
} from '../packages/protocol/src/status-freshness.ts';
import {
  createVehicleRuntime,
  resetForDisconnect,
  resetForSwitch,
} from '../packages/protocol/src/vehicle-runtime.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readApp = (relative: string): string => readFileSync(join(ROOT, 'apps/mobile', relative), 'utf8');
const readKt = (relative: string): string =>
  readFileSync(join(ROOT, 'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo', relative), 'utf8');
const NOW = Date.UTC(2026, 11, 7, 10, 22, 33);
const REDACTOR = createRedactor('session-salt-0001');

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

function reportOf(snapshot: HealthSnapshot): string {
  return renderHealthReport({
    appVersion: '0.21.1',
    capturedAt: NOW,
    modelName: 'M03',
    typeCode: 'DM',
    snapshot,
  });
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

// ── 2. downlink 行进快照（F5：读/写两道 + fail-closed）──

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

test('F5：无 topic= 的 downlink 行 fail-closed 丢弃（不写快照、不进 trace）', () => {
  const patch = compactDiagLineForSnapshot('downlink uid=1234567890 serviceType=19', NOW);
  assert.equal(patch, null);
  const parsed = parseHealthSnapshot(
    JSON.stringify(
      baseSnapshot({
        cloudTrace: [{ at: NOW, line: 'downlink uid=1234567890 serviceType=19' }],
      }),
    ),
  );
  assert.equal(parsed?.cloudTrace.length, 0);
});

test('F5：脏快照（未压缩 topic）经 parse / render 也不得输出 uid 原文', () => {
  const dirty = baseSnapshot({
    cloudTrace: [{ at: NOW, line: 'downlink topic=Xmart/Msg/User/1234567890 serviceType=19 msgType=2' }],
  });
  const parsed = parseHealthSnapshot(JSON.stringify(dirty));
  assert.match(parsed!.cloudTrace[0].line, /^downlink topic=Xmart\/Msg\/User\/\.\.\. /);
  assert.ok(!parsed!.cloudTrace[0].line.includes('1234567890'));
  const report = reportOf(dirty);
  assert.match(report, /downlink topic=Xmart\/Msg\/User\/\.\.\./);
  assert.ok(!report.includes('1234567890'), '报告泄漏脏快照里的 uid 原文');
});

// ── 3. statusadopt / statusdrop / statusother / mqttlink 行 ──

test('compact statusadopt：只留帧数，并清掉旧的 statusDrop（lastdrop 回到 -）', () => {
  const patch = compactDiagLineForSnapshot('statusadopt frames=7', NOW);
  assert.equal(patch?.cloud?.status?.frames, 7);
  assert.equal(patch?.cloud?.status?.at, NOW);
  assert.ok('statusDrop' in (patch?.cloud ?? {}), 'statusadopt 必须显式带 statusDrop 清空键');
  assert.equal(patch?.cloud?.statusDrop, undefined);

  // 走一遍合并语义（store 是浅合并 cloud）：旧 drop 被清空 → 报告 lastdrop=-
  const snap = baseSnapshot({
    cloud: {
      status: { at: NOW - 1000, frames: 3 },
      statusDrop: { at: NOW - 500, reason: 'no-instant', serviceType: 19, msgType: 2 },
    },
  });
  const merged: HealthSnapshot = {
    ...snap,
    cloud: { ...snap.cloud, ...(patch?.cloud ?? {}) },
  };
  assert.equal(merged.cloud.statusDrop, undefined);
  assert.match(reportOf(merged), /status at=\d{2}:\d{2}:\d{2} frames=7 lastdrop=-\s*$/m);
});

test('compact statusadopt：脏帧数夹到合法范围', () => {
  assert.deepEqual(compactDiagLineForSnapshot('statusadopt frames=abc', NOW)?.cloud?.status, {
    at: NOW,
    frames: 0,
  });
});

test('compact statusdrop：留原因 token 与安全数字 st/mt（F2 报告渲染用）', () => {
  const noInstant = compactDiagLineForSnapshot(
    'statusdrop reason=no-instant serviceType=19 msgType=2 keys=msg,code,interval',
    NOW,
  );
  assert.deepEqual(noInstant, {
    cloud: { statusDrop: { at: NOW, reason: 'no-instant', serviceType: 19, msgType: 2 } },
  });
  const timeout = compactDiagLineForSnapshot('statusdrop reason=timeout elapsedMs=15002', NOW);
  assert.deepEqual(timeout?.cloud?.statusDrop, { at: NOW, reason: 'timeout' });
});

test('compact statusdrop：非法原因不得把任意文本写进快照；非数字 st/mt 不进快照', () => {
  const patch = compactDiagLineForSnapshot(
    'statusdrop reason=Uid-123456 serviceType=abc msgType=lsvam4187n2000001',
    NOW,
  );
  assert.deepEqual(patch?.cloud?.statusDrop, { at: NOW, reason: '-' });
});

test('F2：statusother（非状态下行）不进快照、不改 lastdrop', () => {
  assert.equal(
    compactDiagLineForSnapshot('statusother serviceType=12 msgType=2 keys=code,msg', NOW),
    null,
  );
});

test('compact mqttlink：进 cloud.mqttLink，报告 [cloud] 出 mqtt 行（只含前缀与数字）', () => {
  const line =
    'mqttlink rc=0 topics=3 names=Xmart/Msg/User/...,Xp/Msg/Push/... sub=count=3 codes=0,0,0';
  const patch = compactDiagLineForSnapshot(line, NOW);
  assert.deepEqual(patch?.cloud?.mqttLink, {
    at: NOW,
    rc: 0,
    topics: 3,
    names: 'Xmart/Msg/User/...,Xp/Msg/Push/...',
    sub: 'count=3 codes=0,0,0',
  });
  const report = reportOf(baseSnapshot({ cloud: patch!.cloud! }));
  assert.match(
    report,
    /^mqtt rc=0 topics=3 names=Xmart\/Msg\/User\/\.\.\.,Xp\/Msg\/Push\/\.\.\. sub=count=3 codes=0,0,0$/m,
  );
});

test('compact mqttlink：脏 names / sub 归一为 -，不留任意文本', () => {
  const patch = compactDiagLineForSnapshot(
    'mqttlink rc=0 topics=2 names=Xmart/Msg/User/1234567890 sub=oops',
    NOW,
  );
  assert.equal(patch?.cloud?.mqttLink?.names, '-');
  assert.equal(patch?.cloud?.mqttLink?.sub, '-');
});

// ── 4. 报告 [cloud] 段 ──

test('报告 [cloud] 恒有 status 行：一帧未到就是 at=- frames=0', () => {
  const report = reportOf(baseSnapshot());
  assert.match(report, /status at=- frames=0 lastdrop=-/);
  // 不能写死「未接入」之类断言。
  assert.ok(!report.includes('未接入'));
});

test('F2 报告：lastdrop 渲染为 no-instant(st=19,mt=2)', () => {
  const report = reportOf(
    baseSnapshot({
      cloud: {
        status: { at: NOW, frames: 12 },
        statusDrop: { at: NOW, reason: 'no-instant', serviceType: 19, msgType: 2 },
      },
    }),
  );
  assert.match(report, /status at=\d{2}:\d{2}:\d{2} frames=12 lastdrop=no-instant\(st=19,mt=2\)/);
});

test('报告：downlink 行进 [cloud trace]，topic 前缀不泄漏 uid', () => {
  const line =
    'downlink topic=Xmart/Msg/User/a1b2c3d4 serviceType=19 msgType=2 hasVin=true' +
    ' vin=9f8e7d6c current=1a2b3c4d matchedCurrent=true';
  const patch = compactDiagLineForSnapshot(line, NOW)!;
  const report = reportOf(baseSnapshot({ cloudTrace: [patch.cloudTrace!] }));
  assert.match(report, /\[cloud trace\]/);
  assert.match(report, /downlink topic=Xmart\/Msg\/User\/\.\.\./);
  assert.ok(!report.includes('a1b2c3d4'));
});

test('F6：24 行里大量 downlink 挤不掉 cloudreject（4000 字符裁剪优先淘汰 downlink）', () => {
  const trace: HealthSnapshot['cloudTrace'] = [];
  // 4 条云控证据（最旧）+ 20 条长 downlink（最新）→ 24 行超 4000 字符必被裁剪。
  for (let i = 0; i < 4; i += 1) {
    trace.push({
      at: NOW - 30_000 + i * 1000,
      line: `cloudreject cmd=${i} code=1 msg=指令被车辆拒绝 reason=${'很长的中文拒因'.repeat(4)}`,
    });
  }
  for (let i = 0; i < 20; i += 1) {
    trace.push({
      at: NOW - 20_000 + i * 500,
      line:
        `downlink topic=Xmart/Msg/User/... serviceType=19 msgType=2 hasVin=true` +
        ` vin=9f8e7d6c current=1a2b3c4d matchedCurrent=true dropped=foreign-vin` +
        ` pad=${'x'.repeat(80)}`,
    });
  }
  const report = reportOf(baseSnapshot({ cloudTrace: trace }));
  assert.ok(report.length <= 4000);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(report.includes(`cloudreject cmd=${i}`), `云控证据 cloudreject cmd=${i} 被 downlink 挤掉`);
  }
  // 裁剪先丢 downlink：被省略的只能是 downlink 行。
  assert.match(report, /…\(\+\d+ 条已省略\)/);
  const downlinkShown = (report.match(/downlink topic=/g) ?? []).length;
  assert.ok(downlinkShown < 20, 'downlink 应被优先淘汰');
});

test('快照落盘往返：status / statusDrop / mqttLink 保留，且非法原因归一为 -', () => {
  const snap = baseSnapshot({
    cloud: {
      status: { at: NOW, frames: 5 },
      statusDrop: { at: NOW, reason: 'no-instant', serviceType: 19, msgType: 2 },
      mqttLink: {
        at: NOW,
        rc: 0,
        topics: 2,
        names: 'Xmart/Msg/User/...',
        sub: 'count=2 codes=0,0',
      },
    },
  });
  const parsed = parseHealthSnapshot(serializeHealthSnapshot(snap));
  assert.deepEqual(parsed?.cloud.status, { at: NOW, frames: 5 });
  assert.deepEqual(parsed?.cloud.statusDrop, {
    at: NOW,
    reason: 'no-instant',
    serviceType: 19,
    msgType: 2,
  });
  assert.deepEqual(parsed?.cloud.mqttLink, snap.cloud.mqttLink);

  // 脏快照（历史遗留 / 手工改盘）不得把任意文本透传到报告。
  const dirty = parseHealthSnapshot(
    JSON.stringify({
      ...snap,
      cloud: { statusDrop: { at: NOW, reason: 'uid-123456789 abc', serviceType: 'x' } },
    }),
  );
  assert.equal(dirty?.cloud.statusDrop?.reason, '-');
  assert.equal(dirty?.cloud.statusDrop?.serviceType, undefined);
});

test('F2 场景：st=12 无 instant 回执不改 lastdrop；st=19 无 instant 记 no-instant(st=19,mt=2)；采纳后回到 -', () => {
  const apply = (snap: HealthSnapshot, line: string): HealthSnapshot => {
    const patch = compactDiagLineForSnapshot(line, NOW);
    if (!patch) return snap;
    return { ...snap, cloud: { ...snap.cloud, ...(patch.cloud ?? {}) } };
  };
  const dropLine = (serviceType: number, msgType: number): string => {
    const content = serviceType === 19 ? { code: 200, msg: 'accepted' } : { code: 200, msg: 'ok' };
    const isStatus = isStatusFrame({ serviceType, content });
    const keys = safeKeyNames(content);
    return isStatus
      ? `statusdrop reason=no-instant serviceType=${serviceType} msgType=${msgType} keys=${keys}`
      : `statusother serviceType=${serviceType} msgType=${msgType} keys=${keys}`;
  };

  // 1) st=12 车控回执（无 instant）：不是状态帧 → 不产生 statusdrop，lastdrop 仍为 -
  let snap = apply(baseSnapshot(), dropLine(12, 2));
  assert.equal(snap.cloud.statusDrop, undefined);
  assert.match(reportOf(snap), /status at=- frames=0 lastdrop=-/);

  // 2) st=19 无 instant 确认帧：是状态帧 → no-instant(st=19,mt=2)
  snap = apply(snap, dropLine(19, 2));
  assert.match(reportOf(snap), /lastdrop=no-instant\(st=19,mt=2\)/);

  // 3) 随后采纳一帧：statusadopt 清掉 statusDrop → lastdrop 回到 -
  snap = apply(snap, 'statusadopt frames=1');
  assert.match(reportOf(snap), /status at=\d{2}:\d{2}:\d{2} frames=1 lastdrop=-\s*$/m);
});

// ── 5. F2 状态帧判据 / F4 键名白名单 / F1 SUBACK 归一 ──

test('F2 isStatusFrame：st=19 或带状态域键才算状态帧；st=12 车控回执不算', () => {
  assert.equal(isStatusFrame({ serviceType: 19, content: {} }), true);
  assert.equal(isStatusFrame({ serviceType: 12, content: { code: 200, msg: 'ok' } }), false);
  assert.equal(isStatusFrame({ serviceType: 12, content: { instant: { door: {} } } }), true);
  assert.equal(isStatusFrame({ serviceType: 99, content: { interval: {} } }), true);
  assert.equal(isStatusFrame({ serviceType: 99, content: { digital_vehicle: {} } }), true);
  assert.equal(isStatusFrame({ serviceType: undefined, content: null }), false);
  assert.equal(isStatusFrame({ serviceType: 19, content: [1, 2] }), true);
});

test('F4 safeKeyNames：滤掉敏感键名 / 纯数字键名 / 超长键名，最多 5 个', () => {
  assert.equal(
    safeKeyNames({
      uid: '1234567890',
      vin: 'LSVAM4187N2000001',
      accessToken: 'tok',
      deviceId: 'dev',
      mobile: '13800138000',
      '1234567890': 1,
      instant: {},
      interval: {},
      code: 200,
      msg: 'ok',
      digital_vehicle: {},
      very_long_field_name_over16: 1,
    }),
    'instant,interval,code,msg,digital_vehicle',
  );
  // 全是敏感/非法键名 → '-'
  assert.equal(safeKeyNames({ uid: 1, vin: 'x', '123': 1 }), '-');
  // 非对象
  assert.equal(safeKeyNames(null), '-');
  assert.equal(safeKeyNames('str'), '-');
  // 自检：未过滤的原始键名里确实含敏感键（防止断言变成永真）。
  const raw = Object.keys({ uid: 1, vin: 'x', instant: {} }).join(',');
  assert.ok(raw.includes('uid'));
  assert.ok(!safeKeyNames({ uid: 1, vin: 'x', instant: {} }).includes('uid'));
});

test('F1 normalizeSubackCodes：只留 0..255 整数，缺失/脏值→空表', () => {
  assert.deepEqual(normalizeSubackCodes([0, 1, 2, 128]), [0, 1, 2, 128]);
  assert.deepEqual(normalizeSubackCodes([0, -1, 256, 1.9, NaN, '0', null]), [0, 1]);
  assert.deepEqual(normalizeSubackCodes(undefined), []);
  assert.deepEqual(normalizeSubackCodes(null), []);
  assert.deepEqual(normalizeSubackCodes({ rc: 0, sub: [0] }), []);
});

test('F4/F9 mqttLinkLogLine：真实输出只含通道前缀与数字（未脱敏样本必须失败自检）', () => {
  const line = mqttLinkLogLine(REDACTOR, {
    rc: 0,
    topics: 3,
    topicList: ['Xmart/Msg/User/1234567890', 'Xp/Msg/Push/dev-42', 'Mona/Msg/User/777'],
    subCodes: [0, 0, 128],
  });
  assert.equal(
    line,
    'mqttlink rc=0 topics=3 names=Xmart/Msg/User/...,Xp/Msg/Push/...,Mona/Msg/User/... sub=count=3 codes=0,0,128',
  );
  // 自检：如果把未脱敏主题直接 join，输出一定含 uid —— 上面那条断言才有保护力。
  const rawJoin = `names=${['Xmart/Msg/User/1234567890', 'Xp/Msg/Push/dev-42'].join(',')}`;
  assert.ok(rawJoin.includes('1234567890'));
  assert.ok(!line.includes('1234567890'));
  assert.ok(!line.includes('dev-42'));
  assert.ok(!line.includes('777'));

  // 最多 6 个前缀；没收到 SUBACK → sub=none
  const many = Array.from({ length: 9 }, (_, i) => `Xp/Msg/Push/d${i}`);
  const capped = mqttLinkLogLine(REDACTOR, { rc: 0, topics: 9, topicList: many, subCodes: [] });
  assert.equal((capped.match(/Xp\/Msg\/Push\/\.\.\./g) ?? []).length, MQTT_LINK_MAX_NAMES);
  assert.match(capped, /sub=none$/);
  // 非有限 rc / topics 归一
  assert.match(
    mqttLinkLogLine(REDACTOR, { rc: NaN, topics: -1, topicList: [], subCodes: [128] }),
    /^mqttlink rc=-1 topics=0 names=- sub=count=1 codes=128$/,
  );
});

// ── 6. acceptPushVerdict / acceptPush ──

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

// ── 7. VehicleRuntime（F11：statusAt 已删，只留 statusFrames）──

test('F11 runtime：新运行时帧数 0；statusAt 字段已删除（无消费方，最小充分）', () => {
  const runtime = createVehicleRuntime();
  assert.equal(runtime.statusFrames, 0);
  assert.equal('statusAt' in runtime, false);
});

test('runtime：切车与断链都把状态帧数清零', () => {
  const runtime = createVehicleRuntime();
  runtime.statusFrames = 9;
  resetForSwitch(runtime, 'L1NSPGHA0P2000001', '42');
  assert.equal(runtime.statusFrames, 0);
  runtime.statusFrames = 3;
  resetForDisconnect(runtime);
  assert.equal(runtime.statusFrames, 0);
});

// ── 8. 接线静态断言（car.ts / 原生）────────────────────────────

test('F2 car.ts：状态采纳记 statusadopt；只有状态帧记 statusdrop，非状态下行记 statusother', () => {
  const car = readApp('src/core/car.ts');
  assert.match(car, /this\.runtime\.statusFrames \+= 1/);
  assert.match(car, /diagLog\(`statusadopt frames=\$\{this\.runtime\.statusFrames\}`\)/);
  assert.match(car, /const verdict = acceptPushVerdict\(\{/);
  // else 分支必须先用 isStatusFrame 判据分流。
  assert.match(
    car,
    /\} else if \(isStatusFrame\(\{ serviceType: msg\.service_type, content \}\)\) \{/,
  );
  assert.match(car, /const reason = accepted \? 'no-instant' : \(verdict\.reason \?\? 'dropped'\)/);
  assert.match(car, /`statusdrop reason=\$\{reason\}`/);
  assert.match(car, /serviceType=\$\{numericToken\(msg\.service_type\)\}/);
  assert.match(car, /msgType=\$\{numericToken\(msg\.msg_type\)\}/);
  assert.match(car, /keys=\$\{safeKeyNames\(content\)\}/);
  // 非状态下行走独立 token（不进 statusDrop）。
  assert.match(car, /`statusother serviceType=\$\{numericToken\(msg\.service_type\)\}`/);
  // 读状态超时 / 发布失败各一条（耗时，无报文）。
  assert.match(car, /statusdrop reason=timeout elapsedMs=/);
  assert.match(car, /statusdrop reason=publish-failed elapsedMs=/);
  // F4：不再有旧的宽松 safeToken / topLevelKeyNames；数字 token 只认有限数字/纯数字串。
  assert.ok(!car.includes('function safeToken('), '旧的宽松 safeToken 未删除');
  assert.ok(!car.includes('function topLevelKeyNames('), '旧的宽松 topLevelKeyNames 未删除');
  assert.match(car, /function numericToken\(value: unknown\): string \{/);
  assert.match(car, /\/\^\\d\{1,12\}\$\//);
  assert.match(car, /typeof value === 'number' && Number\.isFinite\(value\)\) return String\(Math\.trunc\(value\)\)/);
});

test('F1 car.ts：mqttConnect 用旧写法拿数字 rc + 可选 mqttLastSuback 尽力取 SUBACK', () => {
  const car = readApp('src/core/car.ts');
  assert.match(car, /const rc = await native\.mqttConnect\(/);
  assert.match(car, /if \(rc !== 0\) \{/);
  assert.match(car, /typeof native\.mqttLastSuback === 'function'/);
  assert.match(car, /normalizeSubackCodes\(await native\.mqttLastSuback\(CONNECTION_ID\)\)/);
  assert.match(car, /diagLog\(\s*mqttLinkLogLine\(redactor, \{/);
  assert.match(car, /topicList: Object\.values\(topics\)/);
  assert.match(car, /subCodes,/);
  // 不得再出现「把 mqttConnect 返回值当对象解构」的旧兼容分支。
  assert.ok(!car.includes('connResult'), '旧的 connResult 对象兼容分支未删除');
});

test('F1 旧 JS 旧写法 rc !== 0 在新原生（resolve 数字 rc）下不会误判', async () => {
  // 新原生契约：mqttConnect 只 resolve 数字 rc。
  const newNativeConnect = async (rc: number): Promise<number> => rc;
  // 旧 JS（origin/main:car.ts）的判据：`const rc = await native.mqttConnect(...); if (rc !== 0)`。
  const oldJsJudgesRefused = async (): Promise<boolean> => {
    const rc = await newNativeConnect(0);
    return rc !== 0;
  };
  assert.equal(await oldJsJudgesRefused(), false, '旧 JS 在新原生 rc=0 时被误判成 broker 拒绝');
  const oldJsJudgesRefusedOnError = async (): Promise<boolean> => {
    const rc = await newNativeConnect(5);
    return rc !== 0;
  };
  assert.equal(await oldJsJudgesRefusedOnError(), true);

  // 自检：若原生违约返回对象，旧 JS 判据确实会误判（证明上面的断言有保护力）。
  const brokenNative = async (): Promise<unknown> => ({ rc: 0, sub: [0] });
  const rc = await brokenNative();
  assert.equal(rc !== 0, true);

  // 静态钉住原生确实 resolve 数字 rc、不再塞 map/object。
  const bridge = readKt('bridge/XpengNetModule.kt');
  const connectBody = bridge.slice(
    bridge.indexOf('fun mqttConnect('),
    bridge.indexOf('fun mqttLastSuback('),
  );
  assert.ok(connectBody.length > 0);
  assert.match(connectBody, /promise\.resolve\(rc\)/);
  assert.ok(!connectBody.includes('Arguments.createMap()'), 'mqttConnect 返回值里又塞了对象');
  assert.ok(!connectBody.includes('putInt("rc"'), 'mqttConnect 返回值里又塞了 rc 键');
  assert.match(bridge, /fun mqttLastSuback\(id: String, promise: Promise\)/);
  assert.match(bridge, /lastSubacks\[id\] = codes/);
  assert.match(bridge, /promise\.resolve\(array\)/);

  // JS 侧声明：mqttConnect 返回 Promise<number>，mqttLastSuback 可选。
  const nativeTs = readApp('src/core/native.ts');
  assert.match(nativeTs, /topics: Record<string, string>,\s*\): Promise<number>;/);
  assert.match(nativeTs, /mqttLastSuback\?\(id: string\): Promise<number\[\] \| null>;/);
});

test('原生：SUBACK 逐 topic 返回码（每次 subscribe 重建闸），QoS 与订阅报文不变', () => {
  const kt = readKt('net/MqttClient.kt');
  assert.match(kt, /fun subscribe\(topics: List<String>\): List<Int>/);
  assert.match(kt, /9 -> \{/);
  assert.match(kt, /subackCodes = codes/);
  assert.match(kt, /subackLatch\?\.countDown\(\)/);
  // 闸按次新建：不再是一次性字段，同一实例二次订阅也能等。
  assert.match(kt, /@Volatile private var subackLatch: CountDownLatch\? = null/);
  assert.match(kt, /val latch = CountDownLatch\(1\)/);
  assert.match(kt, /subackLatch = latch/);
  assert.match(kt, /latch\.await\(SUBACK_TIMEOUT_MS/);
  assert.ok(!/private val subackLatch = CountDownLatch\(1\)/.test(kt), '一次性 latch 未移除');
  // 订阅报文与 QoS 必须逐字保持（不能顺手改协议行为）。
  assert.match(kt, /body \+= 1 \/\/ QoS 1/);
  assert.match(kt, /write\(frame\(0x82, body\.toByteArray\(\)\)\)/);

  const bridge = readKt('bridge/XpengNetModule.kt');
  assert.match(bridge, /val codes = if \(rc == 0\) client\.subscribe\(topics\) else emptyList\(\)/);
  // 连接/发布逻辑不得因诊断而改变。
  assert.match(bridge, /val rc = client\.connect\(\)/);
});
