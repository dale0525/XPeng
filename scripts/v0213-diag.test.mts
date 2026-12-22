/**
 * v0.21.3 纯诊断增强单测：
 * - `downlinkTopics` 追加 Mona/Msg 两条只读订阅（前 3 条顺序不变）+ `isMonaTopic`；
 * - `monaDownlinkLogLine` 脱敏结构行与截断/过滤；
 * - `compactDiagLineForSnapshot` / 读路径对 monadownlink 的通道前缀化；
 * - `appendTraceLine` 优先淘汰（优先保留 cloudcmd/ack/reject/diff + monadownlink）；
 * - `statusdrop keys=` 压缩净化、读回收敛、报告渲染与长度预算；
 * - `car.ts` Mona 分支静态接线：只记诊断行后直接 return，不碰 Xmart 状态逻辑。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downlinkTopics, isMonaTopic } from '../packages/protocol/src/mqtt.ts';
import {
  createRedactor,
  monaDownlinkLogLine,
} from '../packages/protocol/src/diagnostic-log.ts';
import {
  HEALTH_CLOUD_TRACE_MAX_LINES,
  HEALTH_REPORT_MAX_CHARS,
  appendTraceLine,
  compactDiagLineForSnapshot,
  isCloudTracePriorityLine,
  parseHealthSnapshot,
  renderHealthReport,
  sanitizeStatusDropKeys,
  type HealthSnapshot,
  type TraceLine,
} from '../apps/mobile/src/core/health-snapshot.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readApp = (relative: string): string => readFileSync(join(ROOT, 'apps/mobile', relative), 'utf8');
const NOW = Date.UTC(2026, 11, 22, 10, 22, 33);
const REDACTOR = createRedactor('v0213-session-salt');
const FAKE_VIN = 'L1N12345678901234';
const FAKE_TOKEN = 'at_' + '0123456789abcdef';
const FAKE_MOBILE = '13812345678';
const LAT = '22.543096';
const LON = '114.057865';
const CN_VALUE = '秘密中文指令内容';
const EN_VALUE = 'secret-action-value';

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
    appVersion: '0.21.3',
    capturedAt: NOW,
    modelName: 'M03',
    typeCode: 'DM',
    snapshot,
  });
}

// ── 1. 订阅与只读通道判定 ──

test('downlinkTopics：前 3 条保持原顺序，末尾追加 Mona/Msg 与 /# 两条', () => {
  const topics = downlinkTopics('25400867', 'dev-42');
  assert.deepEqual(topics, [
    'Xmart/Msg/User/25400867',
    'Xmart/Msg/User/25400867/#',
    'Xp/Msg/Push/dev-42',
    'Mona/Msg/User/25400867',
    'Mona/Msg/User/25400867/#',
  ]);
  assert.equal(topics.length, 5);
});

test('isMonaTopic：只认 Mona/ 前缀，其它通道与脏值一律 false', () => {
  assert.equal(isMonaTopic('Mona/Msg/User/25400867'), true);
  assert.equal(isMonaTopic('Mona/Msg/User/25400867/#'), true);
  assert.equal(isMonaTopic('Mona/'), true);
  assert.equal(isMonaTopic('Xmart/Msg/User/25400867'), false);
  assert.equal(isMonaTopic('Xp/Msg/Push/dev-42'), false);
  assert.equal(isMonaTopic('mona/Msg/User/1'), false);
  assert.equal(isMonaTopic('Mona'), false);
  assert.equal(isMonaTopic(''), false);
  assert.equal(isMonaTopic(undefined as unknown as string), false);
});

// ── 2. monaDownlinkLogLine 隐私红线 ──

test('monaDownlinkLogLine：字段只出存在标记/安全数字/安全键名，不泄漏任何值或标识', () => {
  const msg = {
    action: EN_VALUE,
    service_type: 19,
    msg_type: 2,
    vin: FAKE_VIN,
    token: FAKE_TOKEN,
    authData: 'AUTH-' + 'f'.repeat(20),
    mobile: FAKE_MOBILE,
    latitude: Number(LAT),
    longitude: Number(LON),
    msg_content: {
      code: 200,
      msg: CN_VALUE,
      vin: FAKE_VIN,
      accessToken: FAKE_TOKEN,
      mobile: FAKE_MOBILE,
      lat: Number(LAT),
      lng: Number(LON),
      door_open: 1,
      free_text: EN_VALUE,
    },
    note: CN_VALUE,
    phone: FAKE_MOBILE,
    extra: EN_VALUE,
  };
  const line = monaDownlinkLogLine(REDACTOR, {
    topic: 'Mona/Msg/User/25400867',
    msg,
  });
  assert.ok(line.startsWith('monadownlink '), line);
  assert.match(line, / topic=Mona\/Msg\/User\/\.\.\. /);
  assert.match(line, / action=1 /);
  assert.match(line, /serviceType=19 msgType=2/);
  assert.match(line, /topkeys=action,service_type,msg_type,msg_content,note/);
  assert.match(line, /contentkeys=code,msg,door_open,free_text$/);
  assert.equal(line, REDACTOR.text(line), '整行应已过 redactor.text 兜底');

  for (const secret of [
    FAKE_VIN,
    FAKE_TOKEN,
    FAKE_MOBILE,
    LAT,
    LON,
    CN_VALUE,
    EN_VALUE,
    'AUTH-',
    '25400867',
  ]) {
    assert.ok(!line.includes(secret), `monadownlink 行泄漏了「${secret}」：${line}`);
  }
});

test('monaDownlinkLogLine：action 只出 0/1 存在标记；非安全 service_type/msg_type 归一为 -', () => {
  const noAction = monaDownlinkLogLine(REDACTOR, {
    topic: 'Mona/Msg/User/1',
    msg: {
      service_type: `19${CN_VALUE}`,
      msg_type: { secret: CN_VALUE },
      msg_content: ['raw', EN_VALUE],
    },
  });
  assert.match(noAction, / action=0 /);
  assert.match(noAction, /serviceType=- msgType=-/);
  assert.match(noAction, /topkeys=service_type,msg_type,msg_content/);
  assert.match(noAction, /contentkeys=-$/);
  assert.ok(!noAction.includes(CN_VALUE) && !noAction.includes(EN_VALUE));

  const actionZero = monaDownlinkLogLine(REDACTOR, {
    topic: 'Mona/Msg/User/1',
    msg: { action: 0 },
  });
  assert.match(actionZero, / action=1 /, '存在标记只看 action 键是否存在，不输出取值');

  const nonObject = monaDownlinkLogLine(REDACTOR, {
    topic: 'Mona/Msg/User/1',
    msg: 'raw-string-secret',
  });
  assert.match(nonObject, / action=0 serviceType=- msgType=- topkeys=- contentkeys=-$/);
  assert.ok(!nonObject.includes('raw-string-secret'));

  const numericStrings = monaDownlinkLogLine(REDACTOR, {
    topic: 'Mona/Msg/User/1',
    msg: { service_type: '19', msg_type: ' 2 ' },
  });
  assert.match(numericStrings, /serviceType=19 msgType=2/);
});

test('monaDownlinkLogLine：topkeys 过滤敏感/非法/超长键名且数量受控', () => {
  const record: Record<string, unknown> = {
    ['A'.repeat(33)]: 1,
    '1bad': 1,
    'bad$key': 1,
    uid: 'raw-uid',
    token: 'raw-token',
    vin: FAKE_VIN,
  };
  for (let i = 0; i < 12; i += 1) record[`ok_key_${i}`] = i;
  const line = monaDownlinkLogLine(REDACTOR, { topic: 'Mona/Msg/User/1', msg: record });
  const match = /topkeys=(\S+)/.exec(line);
  assert.ok(match, line);
  const keys = match![1].split(',');
  assert.ok(keys.length <= 5, `topkeys 数量应受控：${match![1]}`);
  assert.deepEqual(keys, ['ok_key_0', 'ok_key_1', 'ok_key_2', 'ok_key_3', 'ok_key_4']);
  for (const bad of ['A'.repeat(33), '1bad', 'bad$key', 'uid', 'token', 'vin']) {
    assert.ok(!keys.includes(bad), `应过滤键名：${bad}`);
  }
  assert.ok(!line.includes(FAKE_VIN) && !line.includes('raw-token') && !line.includes('raw-uid'));
});

// ── 3. monadownlink 进快照 / 优先级 ──

test('compactDiagLineForSnapshot：monadownlink 进 cloudTrace，topic 只留通道前缀', () => {
  const line = monaDownlinkLogLine(REDACTOR, {
    topic: 'Mona/Msg/User/25400867',
    msg: { action: 1, service_type: 19, msg_type: 2, msg_content: { code: 200, msg: 'ok' } },
  });
  const patch = compactDiagLineForSnapshot(line, NOW);
  assert.ok(patch?.cloudTrace);
  assert.equal(patch.cloudTrace.at, NOW);
  assert.match(patch.cloudTrace.line, /^monadownlink topic=Mona\/Msg\/User\/\.\.\. /);
  assert.ok(!patch.cloudTrace.line.includes('25400867'));
  assert.match(patch.cloudTrace.line, /action=1 serviceType=19 msgType=2/);

  // 缺 topic= 的脏行 fail-closed。
  assert.equal(compactDiagLineForSnapshot('monadownlink action=1', NOW), null);

  // 读路径同样前缀化（脏快照不泄漏 uid）。
  const parsed = parseHealthSnapshot(
    JSON.stringify(
      baseSnapshot({
        cloudTrace: [{ at: NOW, line: 'monadownlink topic=Mona/Msg/User/25400867 action=1' }],
      }),
    ),
  );
  assert.equal(parsed?.cloudTrace.length, 1);
  assert.match(parsed!.cloudTrace[0].line, /^monadownlink topic=Mona\/Msg\/User\/\.\.\. /);
  assert.ok(!parsed!.cloudTrace[0].line.includes('25400867'));
});

test('isCloudTracePriorityLine：云控四类与 monadownlink 优先，普通 downlink 非优先', () => {
  for (const line of [
    'cloudcmd cap=x cmd=y',
    'cloudack cap=x cmd=y ref=abcd1234 code=200 ok=1 elapsedMs=10',
    'cloudreject cap=x cmd=y code=500 reason=no',
    'clouddiff cap=x cmd=y field=instant.seat.door expect=1 read=0 elapsedSec=3',
    'monadownlink topic=Mona/Msg/User/... action=1',
  ]) {
    assert.equal(isCloudTracePriorityLine(line), true, line);
  }
  assert.equal(isCloudTracePriorityLine('downlink topic=Xmart/Msg/User/...'), false);
  assert.equal(isCloudTracePriorityLine(''), false);
});

test('appendTraceLine：超上限优先淘汰最旧非优先行，保持时间顺序，合并行为不变', () => {
  const priority = isCloudTracePriorityLine;
  let list: TraceLine[] = [];
  list = appendTraceLine(list, { at: NOW, line: 'cloudcmd cap=x cmd=y' }, 3, 180, priority);
  list = appendTraceLine(list, { at: NOW + 1, line: 'downlink topic=Xmart/Msg/User/... serviceType=1' }, 3, 180, priority);
  list = appendTraceLine(list, { at: NOW + 2, line: 'downlink topic=Xmart/Msg/User/... serviceType=2' }, 3, 180, priority);
  const before = [...list];
  list = appendTraceLine(list, { at: NOW + 3, line: 'downlink topic=Xmart/Msg/User/... serviceType=3' }, 3, 180, priority);
  assert.equal(list.length, 3);
  assert.deepEqual(
    list.map((item) => item.line),
    [
      'cloudcmd cap=x cmd=y',
      'downlink topic=Xmart/Msg/User/... serviceType=2',
      'downlink topic=Xmart/Msg/User/... serviceType=3',
    ],
  );
  assert.equal(before.length, 3, '不得修改入参数组');

  // 全是非优先：丢最旧。
  let downs: TraceLine[] = [];
  for (let i = 0; i < 5; i += 1) {
    downs = appendTraceLine(downs, { at: NOW + i, line: `downlink topic=Xmart/Msg/User/... serviceType=${i}` }, 3, 180, priority);
  }
  assert.deepEqual(
    downs.map((item) => item.line),
    [
      'downlink topic=Xmart/Msg/User/... serviceType=2',
      'downlink topic=Xmart/Msg/User/... serviceType=3',
      'downlink topic=Xmart/Msg/User/... serviceType=4',
    ],
  );

  // 全是优先：仍丢最旧。
  let prios: TraceLine[] = [];
  for (let i = 0; i < 4; i += 1) {
    prios = appendTraceLine(prios, { at: NOW + i, line: `cloudcmd cmd=${i}` }, 3, 180, priority);
  }
  assert.deepEqual(
    prios.map((item) => item.line),
    ['cloudcmd cmd=1', 'cloudcmd cmd=2', 'cloudcmd cmd=3'],
  );

  // 不传谓词 = 旧行为（slice 丢最旧，不保护 cloudcmd）。
  let legacy: TraceLine[] = [];
  for (const line of [
    'cloudcmd cmd=0',
    'downlink topic=Xmart/Msg/User/... a',
    'downlink topic=Xmart/Msg/User/... b',
    'downlink topic=Xmart/Msg/User/... c',
  ]) {
    legacy = appendTraceLine(legacy, { at: NOW, line }, 3, 180);
  }
  assert.deepEqual(legacy.map((item) => item.line), [
    'downlink topic=Xmart/Msg/User/... a',
    'downlink topic=Xmart/Msg/User/... b',
    'downlink topic=Xmart/Msg/User/... c',
  ]);

  // 优先行连续同文仍合并 ×N，不额外占行。
  let merged: TraceLine[] = [];
  for (let i = 0; i < 4; i += 1) {
    merged = appendTraceLine(
      merged,
      { at: NOW + i, line: 'monadownlink topic=Mona/Msg/User/... action=1' },
      3,
      180,
      priority,
    );
  }
  assert.equal(merged.length, 1);
  assert.match(merged[0].line, /^monadownlink topic=Mona\/Msg\/User\/\.\.\. action=1 ×4$/);
});

test('读路径 normalize：24 行新 downlink 末尾挤压时旧 cloudcmd 仍保留', () => {
  const trace: TraceLine[] = [{ at: NOW, line: 'cloudcmd cap=x cmd=y' }];
  for (let i = 0; i < 24; i += 1) {
    trace.push({ at: NOW + 1 + i, line: `downlink topic=Xmart/Msg/User/... serviceType=${i}` });
  }
  const parsed = parseHealthSnapshot(JSON.stringify(baseSnapshot({ cloudTrace: trace })));
  assert.equal(parsed?.cloudTrace.length, HEALTH_CLOUD_TRACE_MAX_LINES);
  assert.equal(parsed!.cloudTrace[0].line, 'cloudcmd cap=x cmd=y');
});

// ── 4. statusdrop keys ──

test('statusdrop keys=：逐项净化、数量受控，无有效项时不写 keys 字段', () => {
  const patch = compactDiagLineForSnapshot(
    'statusdrop reason=no-instant serviceType=19 msgType=2 keys=msg,code,driver_door_lock_st',
    NOW,
  );
  assert.deepEqual(patch?.cloud?.statusDrop, {
    at: NOW,
    reason: 'no-instant',
    serviceType: 19,
    msgType: 2,
    keys: 'msg,code,driver_door_lock_st',
  });

  const ok = Array.from({ length: 12 }, (_, i) => `ok_key_${i}`);
  const injected = [
    'code',
    'uid',
    'token',
    'accessToken',
    'vin',
    'latitude',
    '1bad',
    'bad$key',
    'a'.repeat(33),
    '中文键',
    ...ok,
  ].join(',');
  const dirty = compactDiagLineForSnapshot(
    `statusdrop reason=no-instant serviceType=19 msgType=2 keys=${injected}`,
    NOW,
  );
  const keys = dirty?.cloud?.statusDrop?.keys ?? '';
  const kept = keys.split(',');
  assert.ok(kept.length > 0 && kept.length <= 8, `keys 数量应受控：${keys}`);
  assert.equal(kept[0], 'code');
  for (const bad of [
    'uid',
    'token',
    'accessToken',
    'vin',
    'latitude',
    '1bad',
    'bad$key',
    'a'.repeat(33),
    '中文键',
  ]) {
    assert.ok(!kept.includes(bad), `敏感/非法键名未被过滤：${bad}`);
  }
  for (const key of kept) {
    assert.match(key, /^[A-Za-z][A-Za-z0-9_.-]*$/);
    assert.ok(key.length <= 32);
  }

  const none = compactDiagLineForSnapshot(
    'statusdrop reason=timeout elapsedMs=15002 keys=-',
    NOW,
  );
  assert.equal('keys' in (none?.cloud?.statusDrop ?? {}), false);

  assert.equal(sanitizeStatusDropKeys('uid,vin,<script>,' + 'a'.repeat(33)), undefined);
  assert.equal(sanitizeStatusDropKeys('code,code,msg'), 'code,msg');
});

test('statusdrop keys 读回再净化：脏快照里的敏感键名被丢弃', () => {
  const dirty = parseHealthSnapshot(
    JSON.stringify(
      baseSnapshot({
        cloud: {
          statusDrop: {
            at: NOW,
            reason: 'no-instant',
            serviceType: 19,
            msgType: 2,
            keys: 'code,uid,<script>,dr?iver,ok_key',
          },
        },
      }),
    ),
  );
  assert.equal(dirty?.cloud.statusDrop?.keys, 'code,ok_key');

  const allBad = parseHealthSnapshot(
    JSON.stringify(
      baseSnapshot({
        cloud: {
          statusDrop: { at: NOW, reason: 'no-instant', keys: 'uid,vin,<script>,' + 'a'.repeat(33) },
        },
      }),
    ),
  );
  assert.equal('keys' in (allBad?.cloud.statusDrop ?? {}), false);
});

test('报告 [cloud] lastdrop：有 keys 时带 st/mt/keys，无 keys 保持旧格式，长度 ≤4000', () => {
  const withKeys = reportOf(
    baseSnapshot({
      cloud: {
        status: { at: NOW, frames: 1 },
        statusDrop: {
          at: NOW,
          reason: 'no-instant',
          serviceType: 19,
          msgType: 2,
          keys: 'code,msg',
        },
      },
    }),
  );
  assert.match(
    withKeys,
    /status at=\d{2}:\d{2}:\d{2} frames=1 lastdrop=no-instant\(st=19,mt=2,keys=code,msg\)/,
  );

  const without = reportOf(
    baseSnapshot({
      cloud: {
        status: { at: NOW, frames: 1 },
        statusDrop: { at: NOW, reason: 'no-instant', serviceType: 19, msgType: 2 },
      },
    }),
  );
  assert.match(without, /lastdrop=no-instant\(st=19,mt=2\)/);
  assert.ok(!without.includes('keys='));

  // 注入超多键名：渲染前被净化到 ≤8 个，报告仍 ≤4000。
  const manyKeys = Array.from({ length: 12 }, (_, i) => `long_key_${String(i).padStart(2, '0')}_${'x'.repeat(18)}`).join(',');
  const noisy = reportOf(
    baseSnapshot({
      cloud: {
        statusDrop: { at: NOW, reason: 'no-instant', serviceType: 19, msgType: 2, keys: manyKeys },
      },
    }),
  );
  assert.ok(noisy.length <= HEALTH_REPORT_MAX_CHARS);
  const keysToken = /lastdrop=no-instant\(st=19,mt=2,keys=([^)]+)\)/.exec(noisy);
  assert.ok(keysToken, noisy);
  assert.ok(keysToken![1].split(',').length <= 8);
});

// ── 5. 报告 4000 字裁剪优先级 ──

test('报告 4000 字裁剪：优先保留云控证据与 monadownlink，普通 downlink 先淘汰', () => {
  const trace: TraceLine[] = [
    { at: NOW - 40_000, line: 'cloudcmd cap=hvac cmd=hvac.on st=3 ct=16 cv=1 mode=- zone=- src=cloud ref=5d0c1a2b' },
    { at: NOW - 39_000, line: 'cloudack cap=hvac cmd=hvac.on ref=5d0c1a2b code=200 ok=1 elapsedMs=842' },
    { at: NOW - 38_000, line: 'cloudreject cap=hvac cmd=hvac.on code=500 reason=denied' },
    {
      at: NOW - 37_000,
      line: 'monadownlink topic=Mona/Msg/User/... action=1 serviceType=19 msgType=2 topkeys=code,msg contentkeys=code',
    },
  ];
  for (let i = 0; i < 20; i += 1) {
    trace.push({
      at: NOW - 30_000 + i * 500,
      line:
        `downlink topic=Xmart/Msg/User/... serviceType=19 msgType=2 hasVin=true` +
        ` vin=9f8e7d6c current=1a2b3c4d matchedCurrent=true pad=${'x'.repeat(80)}`,
    });
  }
  const report = reportOf(baseSnapshot({ cloudTrace: trace }));
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS, `报告长度 ${report.length}`);
  for (const marker of [
    'cloudcmd cap=hvac cmd=hvac.on',
    'cloudack cap=hvac cmd=hvac.on',
    'cloudreject cap=hvac cmd=hvac.on',
    'monadownlink topic=Mona/Msg/User/...',
  ]) {
    assert.ok(report.includes(marker), `优先行被 downlink 挤掉：${marker}`);
  }
  const downlinkShown = (report.match(/^  \d{2}:\d{2} downlink topic=/gm) ?? []).length;
  assert.ok(downlinkShown < 20, `普通 downlink 应被优先淘汰：${downlinkShown}`);
  assert.match(report, /…\(\+\d+ 条已省略\)/);
});

// ── 6. 接线静态断言（car.ts / store） ──

test('car.ts：Mona 分支只记 monadownlink 后直接 return，绝不进入 Xmart 状态逻辑', () => {
  const car = readApp('src/core/car.ts');
  assert.match(car, /isMonaTopic,/);
  assert.match(car, /monaDownlinkLogLine,/);
  const start = car.indexOf('if (isMonaTopic(topic)) {');
  assert.ok(start > 0, '缺少 isMonaTopic(topic) 分支');
  const end = car.indexOf('return;', start);
  assert.ok(end > start);
  const branch = car.slice(start, end + 'return;'.length);
  assert.match(branch, /diagLog\(monaDownlinkLogLine\(redactor, \{ topic, msg \}\)\);\s*return;/);
  for (const forbidden of [
    'decideDownlinkVin',
    'acceptPushVerdict',
    'statusdrop',
    'statusadopt',
    'statusListeners',
    'pending',
    'mergeStatus',
    'safeKeyNames',
  ]) {
    assert.ok(!branch.includes(forbidden), `Mona 只读分支不应含 ${forbidden}`);
  }
  const vinDecisionAt = car.indexOf('const vinDecision = decideDownlinkVin');
  assert.ok(vinDecisionAt > start, 'Mona 分支必须在 decideDownlinkVin 之前');
  // 严禁向 Mona/Send 发任何指令。
  assert.ok(!car.includes('Mona/Send'), 'car.ts 不得出现 Mona/Send');
  const mqtt = readFileSync(join(ROOT, 'packages/protocol/src/mqtt.ts'), 'utf8');
  assert.ok(!mqtt.includes('Mona/Send'), 'mqtt.ts 不得出现 Mona/Send 发送主题');
});

test('store 写路径：cloudTrace 追加时传入 isCloudTracePriorityLine 优先谓词', () => {
  const store = readApp('src/core/health-snapshot-store.ts');
  assert.match(
    store,
    /appendTraceLine\(\s*snap\.cloudTrace,\s*patch\.cloudTrace,\s*HEALTH_CLOUD_TRACE_MAX_LINES,\s*HEALTH_TRACE_LINE_MAX_CHARS,\s*isCloudTracePriorityLine,?\s*\)/,
  );
});
