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
  trimSnapshot,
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
  assert.match(line, /topkeys=action,service_type,msg_type,msg_content,note,\+1 /);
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
  const tokens = match![1].split(',');
  const omitted = tokens.filter((token) => /^\+\d+$/.test(token));
  const keys = tokens.filter((token) => !/^\+\d+$/.test(token));
  assert.ok(keys.length <= 5, `topkeys 数量应受控：${match![1]}`);
  assert.deepEqual(keys, ['ok_key_0', 'ok_key_1', 'ok_key_2', 'ok_key_3', 'ok_key_4']);
  assert.deepEqual(omitted, ['+7'], '超限应按 +N 标记省略数量');
  for (const bad of ['A'.repeat(33), '1bad', 'bad$key', 'uid', 'token', 'vin']) {
    assert.ok(!keys.includes(bad), `应过滤键名：${bad}`);
  }
  assert.ok(!line.includes(FAKE_VIN) && !line.includes('raw-token') && !line.includes('raw-uid'));
});

test('monaDownlinkLogLine：海量/超长/不透明键名整行 ≤180 且 contentkeys 仍在、无值泄漏', () => {
  const manyTop: Record<string, unknown> = {};
  const manyContent: Record<string, unknown> = {};
  const opaqueKeys = [
    'deadbeef'.repeat(2),
    Buffer.from('opaque-key-for-privacy-test!!').toString('base64'),
    'AbCdEf0123456789AbCdEf',
  ];
  // 不透明/敏感键名放在最前：若过滤失效会直接被 topkeys/contentkeys 选中。
  for (const key of opaqueKeys) {
    manyTop[key] = FAKE_VIN;
    manyContent[key] = FAKE_TOKEN;
  }
  manyTop.uid = FAKE_VIN;
  manyTop.token = FAKE_TOKEN;
  manyContent.vin = FAKE_VIN;
  manyContent.accessToken = FAKE_TOKEN;
  for (let i = 0; i < 30; i += 1) {
    manyTop[`top_field_${String(i).padStart(2, '0')}_${'x'.repeat(10)}`] = CN_VALUE;
    manyContent[`content_field_${String(i).padStart(2, '0')}_${'y'.repeat(8)}`] = EN_VALUE;
  }
  manyContent.door_open = CN_VALUE;
  manyContent.window_open = EN_VALUE;

  const line = monaDownlinkLogLine(REDACTOR, {
    topic: 'Mona/Msg/User/25400867',
    msg: {
      ...manyTop,
      action: EN_VALUE,
      service_type: 19,
      msg_type: 2,
      msg_content: manyContent,
    },
  });
  assert.ok(line.length <= 180, `monadownlink 行超 180：${line.length}`);
  assert.match(line, /^monadownlink topic=Mona\/Msg\/User\/\.\.\. action=1 /);
  const contentMatch = /contentkeys=(\S+)$/.exec(line);
  assert.ok(contentMatch, line);
  const contentTokens = contentMatch![1].split(',');
  const contentKeys = contentTokens.filter((token) => !/^\+\d+$/.test(token));
  assert.ok(contentKeys.length > 0 && contentKeys.length <= 5);
  assert.ok(contentMatch![1].length > 0 && contentMatch![1] !== '-');
  assert.ok(
    contentKeys.some((key) => key.startsWith('content_field_00_')),
    `不透明键名被误纳入或合法键名丢失：${contentMatch![1]}`,
  );
  for (const token of [...contentKeys, ...contentTokens.filter((t) => /^\+\d+$/.test(t))]) {
    if (/^\+\d+$/.test(token)) continue;
    assert.match(token, /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/, `键名被截半个：${token}`);
  }
  const topMatch = /topkeys=(\S+)/.exec(line);
  assert.ok(topMatch, line);
  assert.ok(topMatch![1].length > 0 && topMatch![1] !== '-');
  assert.match(topMatch![1], /^top_field_00_/, '不透明/敏感键名应被过滤，合法键名优先');
  for (const opaque of opaqueKeys) {
    assert.ok(!line.includes(opaque), `不透明键名泄漏：${opaque}`);
  }
  for (const secret of [FAKE_VIN, FAKE_TOKEN, CN_VALUE, EN_VALUE, '25400867']) {
    assert.ok(!line.includes(secret), `monadownlink 行泄漏了「${secret}」：${line}`);
  }

  // 超长 service_type/msg_type 也保持短数字 token，整行仍 ≤180。
  const longNums = monaDownlinkLogLine(REDACTOR, {
    topic: `Mona/Msg/User/${'9'.repeat(30)}`,
    msg: {
      service_type: 12345678901234567890,
      msg_type: '999999999999',
      msg_content: manyContent,
    },
  });
  assert.ok(longNums.length <= 180, `超长数字 monadownlink 行超 180：${longNums.length}`);
  assert.match(longNums, /serviceType=123456789012 msgType=999999999999/);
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
  assert.match(
    merged[0].line,
    /^monadownlink topic=Mona\/Msg\/User\/\.\.\. action=1 serviceType=- msgType=- topkeys=- contentkeys=- ×4$/,
  );
});

test('谓词大小写不敏感：CloudCmd/MonaDownlink 优先，Downlink 仍非优先', () => {
  for (const line of [
    'CLOUDCMD cap=x cmd=y',
    'CloudAck cap=x cmd=y',
    'CloudReject cap=x cmd=y',
    'CloudDiff cap=x cmd=y',
    'MonaDownlink topic=Mona/Msg/User/... action=1',
  ]) {
    assert.equal(isCloudTracePriorityLine(line), true, line);
  }
  assert.equal(isCloudTracePriorityLine('Downlink topic=Xmart/Msg/User/...'), false);
  assert.equal(isCloudTracePriorityLine('MONADOWNLINK topic=Mona/Msg/User/...'), true);

  // appendTraceLine 用同一谓词：大写 CloudCmd 优先、大写 Downlink 先被淘汰。
  const priority = isCloudTracePriorityLine;
  let list: TraceLine[] = [];
  for (const line of [
    'CloudCmd cap=x cmd=y',
    'Downlink topic=Xmart/Msg/User/... a',
    'Downlink topic=Xmart/Msg/User/... b',
    'Downlink topic=Xmart/Msg/User/... c',
  ]) {
    list = appendTraceLine(list, { at: NOW, line }, 3, 180, priority);
  }
  assert.equal(list.length, 3);
  assert.equal(list[0].line, 'CloudCmd cap=x cmd=y');
  assert.deepEqual(list.slice(1).map((item) => item.line), [
    'Downlink topic=Xmart/Msg/User/... b',
    'Downlink topic=Xmart/Msg/User/... c',
  ]);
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

test('脏快照 monadownlink 重净化：只重建受控字段，手工塞入的敏感/超长/中文值不进报告', () => {
  const opaqueHex = 'deadbeef'.repeat(2);
  const opaqueB64 = Buffer.from('opaque-key-for-dirty-snapshot!!').toString('base64');
  const dirtyLine =
    'monadownlink topic=Mona/Msg/User/25400867 action=secret serviceType=abc msgType=2 ' +
    `topkeys=code,uid,token,${opaqueHex},${opaqueB64},中文值,ok_key ` +
    `contentkeys=code,token,vin,${opaqueHex},中文内容,ok_key ` +
    `token=raw-token secret-value=${EN_VALUE} extra=${CN_VALUE} ` +
    `pad=${'z'.repeat(200)}`;
  const sanitized = compactDiagLineForSnapshot(dirtyLine, NOW)?.cloudTrace?.line;
  assert.ok(sanitized, '脏 monadownlink 行应被重净化而非整体丢弃');
  assert.ok(sanitized!.length <= 180, `重净化行超 180：${sanitized!.length}`);
  assert.match(
    sanitized!,
    /^monadownlink topic=Mona\/Msg\/User\/\.\.\. action=0 serviceType=- msgType=2 /,
  );
  assert.match(sanitized!, /topkeys=code,ok_key contentkeys=code,ok_key$/);
  for (const secret of ['25400867', 'raw-token', EN_VALUE, CN_VALUE, '中文值', '中文内容', opaqueHex, opaqueB64]) {
    assert.ok(!sanitized!.includes(secret), `重净化行泄漏「${secret}」：${sanitized}`);
  }

  // 读路径（parse + 报告）走同一重净化：脏行原样落盘也不泄漏。
  const parsed = parseHealthSnapshot(
    JSON.stringify(baseSnapshot({ cloudTrace: [{ at: NOW, line: dirtyLine }] })),
  );
  assert.equal(parsed?.cloudTrace.length, 1);
  assert.equal(parsed!.cloudTrace[0].line, sanitized);
  const report = reportOf(
    baseSnapshot({ cloudTrace: [{ at: NOW, line: dirtyLine }] }),
  );
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS);
  for (const secret of ['25400867', 'raw-token', EN_VALUE, CN_VALUE, '中文值', '中文内容', opaqueHex, opaqueB64]) {
    assert.ok(!report.includes(secret), `报告泄漏脏快照内容「${secret}」`);
  }
  assert.match(report, /monadownlink topic=Mona\/Msg\/User\/\.\.\. action=0 serviceType=- msgType=2/);
});

test('trimSnapshot 8000 裁剪：优先保留 CloudCmd/monadownlink，先丢 Downlink；无向下行时才丢最旧优先行', () => {
  const downlinkLine =
    'Downlink topic=Xmart/Msg/User/... serviceType=19 msgType=2 hasVin=true' +
    ` vin=9f8e7d6c current=1a2b3c4d matchedCurrent=true pad=${'x'.repeat(50)}`;
  const baseTrace: TraceLine[] = [
    { at: NOW, line: 'CloudCmd cap=hvac cmd=hvac.on st=3 ct=16 cv=1 mode=- zone=- src=cloud ref=5d0c1a2b' },
    {
      at: NOW + 1,
      line: 'monadownlink topic=Mona/Msg/User/... action=1 serviceType=19 msgType=2 topkeys=code,msg contentkeys=code',
    },
  ];
  for (let i = 0; i < 8; i += 1) {
    baseTrace.push({ at: NOW + 2 + i, line: `${downlinkLine} n=${i}` });
  }
  const snap = baseSnapshot({
    cloud: { vehicleFunctions: { type: 'DF', total: 0, on: [], at: NOW } },
    cloudTrace: baseTrace.map((item) => ({ ...item })),
  });
  const on = snap.cloud.vehicleFunctions!.on;
  while (JSON.stringify(snap).length < 8000 + 90) {
    on.push(`FUNCTION_KEY_${String(on.length).padStart(4, '0')}_${'p'.repeat(4)}`);
  }
  snap.cloud.vehicleFunctions!.total = on.length;
  const trimmed = trimSnapshot(snap);
  assert.ok(JSON.stringify(trimmed).length <= 8000, '裁剪后仍须 ≤8000');
  assert.ok(
    trimmed.cloudTrace.some((item) => item.line.startsWith('CloudCmd ')),
    '大字段裁剪不得先丢 CloudCmd 优先行',
  );
  assert.ok(
    trimmed.cloudTrace.some((item) => item.line.startsWith('monadownlink ')),
    '大字段裁剪不得先丢 monadownlink 优先行',
  );
  const remainingDownlinks = trimmed.cloudTrace.filter((item) => /^Downlink /i.test(item.line));
  assert.ok(remainingDownlinks.length < 8, '超长时应先淘汰非优先 Downlink 行');

  // 全是优先行时：仍按最旧优先行淘汰（先丢 CloudCmd，保留更新的 monadownlink）。
  const onlyPriority = baseSnapshot({
    cloud: { vehicleFunctions: { type: 'DF', total: 0, on: [], at: NOW } },
    cloudTrace: [
      { at: NOW, line: `CloudCmd ${'cap=hvac cmd=hvac.on '.repeat(3)}${'q'.repeat(40)}` },
      {
        at: NOW + 1,
        line: 'monadownlink topic=Mona/Msg/User/... action=1 serviceType=19 msgType=2 topkeys=code contentkeys=code',
      },
    ],
  });
  const on2 = onlyPriority.cloud.vehicleFunctions!.on;
  while (JSON.stringify(onlyPriority).length < 8000 + 10) {
    on2.push(`FUNCTION_KEY_${String(on2.length).padStart(4, '0')}_${'r'.repeat(4)}`);
  }
  onlyPriority.cloud.vehicleFunctions!.total = on2.length;
  const trimmedPriority = trimSnapshot(onlyPriority);
  assert.ok(JSON.stringify(trimmedPriority).length <= 8000);
  assert.ok(
    !trimmedPriority.cloudTrace.some((item) => item.line.startsWith('CloudCmd ')),
    '无向下行时必须允许淘汰最旧优先行',
  );
  assert.ok(
    trimmedPriority.cloudTrace.some((item) => item.line.startsWith('monadownlink ')),
    '仅应淘汰最旧的优先行',
  );
});

test('monadownlink 行尾 ×N 在 compact/读回/append/报告保留；脏 × 形态被安全归一或丢弃', () => {
  const baseMona = monaDownlinkLogLine(REDACTOR, {
    topic: 'Mona/Msg/User/25400867',
    msg: {
      action: 1,
      service_type: 19,
      msg_type: 2,
      msg_content: { code: 200, msg: 'ok' },
    },
  });
  let list: TraceLine[] = [];
  for (let i = 0; i < 4; i += 1) {
    list = appendTraceLine(
      list,
      { at: NOW + i, line: baseMona },
      HEALTH_CLOUD_TRACE_MAX_LINES,
      180,
      isCloudTracePriorityLine,
    );
  }
  assert.equal(list.length, 1);
  const merged = list[0].line;
  assert.match(merged, / ×4$/);
  assert.ok(merged.length <= 180);

  // compactDiagLineForSnapshot 保留合法后缀。
  const patched = compactDiagLineForSnapshot(merged, NOW)?.cloudTrace?.line;
  assert.equal(patched, merged);

  // 读路径 sanitizeTraceLine（parse）保留合法后缀。
  const parsed = parseHealthSnapshot(
    JSON.stringify(baseSnapshot({ cloudTrace: [{ at: NOW, line: merged }] })),
  );
  assert.equal(parsed?.cloudTrace[0].line, merged);

  // 继续追加从 ×4 收敛到 ×5，而不是重置成 ×2。
  const nextList = appendTraceLine(
    [{ at: NOW + 10, line: parsed!.cloudTrace[0].line }],
    { at: NOW + 11, line: baseMona },
    HEALTH_CLOUD_TRACE_MAX_LINES,
    180,
    isCloudTracePriorityLine,
  );
  assert.equal(nextList.length, 1);
  assert.match(nextList[0].line, / ×5$/);

  // 报告渲染保留后缀。
  const report = reportOf(baseSnapshot({ cloudTrace: [{ at: NOW, line: merged }] }));
  assert.match(report, /monadownlink .* ×4$/m);

  // 脏 × 形态：非数字 / 0 / 负数 / 超长一律丢弃，空白归一化后合法 ×7 规范保留。
  for (const dirty of [
    `${baseMona} ×abc`,
    `${baseMona} ×0`,
    `${baseMona} ×-2`,
    `${baseMona} ×999999999999999999999999`,
  ]) {
    assert.equal(compactDiagLineForSnapshot(dirty, NOW)?.cloudTrace?.line, baseMona, dirty);
    const dirtyParsed = parseHealthSnapshot(
      JSON.stringify(baseSnapshot({ cloudTrace: [{ at: NOW, line: dirty }] })),
    );
    assert.equal(dirtyParsed?.cloudTrace[0].line, baseMona, dirty);
  }
  assert.equal(
    compactDiagLineForSnapshot(`${baseMona}  ×7`, NOW)?.cloudTrace?.line,
    `${baseMona} ×7`,
  );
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
  assert.equal(sanitizeStatusDropKeys('deadbeef'.repeat(2) + ',ok_key'), 'ok_key');
});

test('sanitizeStatusDropKeys 幂等；仅 keys 有值（无 st/mt）时报告格式正确且受控', () => {
  const once = sanitizeStatusDropKeys('code,uid,msg,code,' + 'deadbeef'.repeat(2) + ',ok_key');
  assert.equal(once, 'code,msg,ok_key');
  assert.equal(sanitizeStatusDropKeys(once), once, '重复净化不得再变化');

  const report = reportOf(
    baseSnapshot({
      cloud: {
        statusDrop: { at: NOW, reason: 'no-instant', keys: 'code,msg' },
      },
    }),
  );
  assert.match(report, /lastdrop=no-instant\(st=-,mt=-,keys=code,msg\)/);
  assert.ok(report.length <= HEALTH_REPORT_MAX_CHARS);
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
