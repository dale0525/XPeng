/**
 * 脱敏诊断日志的隐私红线。这个文件是「可以安全上传到公开 Issue」这件事的唯一保证。
 *
 * 必须逐条守住的红线（全部有断言）：
 * - 不得出现 accessToken / refreshToken / Cookie / sData / MQTT 密码；
 * - 不得出现蓝牙明文 authData / verifyCode / 私钥证书；
 * - 不得出现精确 GPS 经纬度；
 * - 不得出现完整 17 位 VIN、完整车牌、完整手机号、蓝牙 MAC、完整卡片号；
 * - 车牌最多留省份简称，cardNo 最多留尾 4 位。
 *
 * 同时必须保住可观测性：同一次会话里两辆车要能区分（vinHash 不同）、同一辆车要能
 * 关联（vinHash 稳定）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blePrepareLogLine,
  cloudAckLogLine,
  cloudCommandLogLine,
  cloudDiffLogLine,
  cloudRejectLogLine,
  createRedactor,
  createSessionSalt,
  DIAGNOSTIC_PRIVACY_NOTE,
  diagnosticFileHeader,
  DOWNLINK_REASON_MAX_CHARS,
  downlinkLogLine,
  downlinkReasonOf,
  downlinkReasonText,
  fieldShape,
  fieldShapes,
  remoteCapabilitiesLogLine,
  shortHash,
  statusSchemaLogLine,
  switchVehicleLogLine,
  vehicleFunctionsLogLine,
  vehicleListLogLine,
} from '../packages/protocol/src/diagnostic-log.ts';
import {
  diagBleCapability,
  diagBleCommand,
  diagBleFallback,
  redactor as diagRedactor,
  setDiagDetail,
  setDiagSink,
} from '../apps/mobile/src/core/diag.ts';

/** 孤立代理：高位后不跟低位，或低位前没有高位（UTF-16 单元匹配，不加 u 标志）。 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** 用收集器把 `diagLog` 的落盘输出抓下来（生产出口是原生 xpLog，Node 里没有）。 */
function captureDiag(fn: () => void): string[] {
  const lines: string[] = [];
  setDiagSink((tag, line) => {
    assert.equal(tag, 'diag');
    lines.push(line);
  });
  try {
    fn();
  } finally {
    setDiagSink(null);
  }
  return lines;
}

const VIN_A = 'LDC61A2A1NG123456';
const VIN_B = 'LDC61A2A1NG654321';
const UID = 1234567890;
const MOBILE = '13812345678';
const PLATE = '粤B12345';
const MAC = 'AA:BB:CC:DD:EE:FF';
const CARD_NO = '6222020200112345678';
const ACCESS_TOKEN = 'at_' + 'e3b0c44298fc1c14';
const REFRESH_TOKEN = 'rt_' + '9f86d081884c7d65';
const COOKIE = 'acw_tc=' + '1a2b3c4d5e6f7a8b';
const SDATA = 'sData_' + 'cHVibGljLXNlY3JldC1ib2JieQ==';
const MQTT_PASSWORD = 'pw_' + 'eXBlbmdkYXRhaA==';
const AUTH_DATA = 'AUTH_' + 'B2fHh4YWJsZS1hdXRoLWRhdGE=';
const VERIFY_CODE = 'a1b2c3d4';
const LAT = 22.543096;
const LON = 114.057865;

/** 一轮「用户把日志发给别人」的真实内容。 */
function allLines(redactor = createRedactor('session-salt-0001')): string[] {
  return [
    vehicleListLogLine(redactor, [
      {
        vin: VIN_A,
        plateNo: PLATE,
        vehicleTypeCode: 'D55',
        relationType: 1,
        ownerInfo: { uid: UID, mobile: MOBILE, nickName: '车主' },
        permissions: { remoteControl: { isPermanent: true, expireTime: null } },
        function: { findCar: true, remoteAc: true, sentinel: false },
      },
      {
        vin: VIN_B,
        plateNo: '',
        vehicleTypeCode: 'DF',
        relationType: 2,
        ownerInfo: null,
        permissions: { remoteControl: { isPermanent: false, expireTime: 0 } },
        function: {},
      },
    ]),
    switchVehicleLogLine(redactor, VIN_A, VIN_B, 'topbar'),
    downlinkLogLine(redactor, {
      topic: `Xmart/Msg/User/${UID}/${VIN_A}`,
      serviceType: 19,
      msgType: 2,
      msgVin: VIN_B,
      currentVin: VIN_A,
      accepted: false,
      matchedCurrent: false,
      hasVin: true,
    }),
    blePrepareLogLine(redactor, {
      phase: 'prepare',
      vin: VIN_A,
      mac: MAC,
      cardNo: CARD_NO,
      authDataCount: 300,
      verifyShape: { code: 'string(32)', index: 'number' },
      result: 'ready',
    }),
    // 兜底擦除必须能处理「顺手拼了原文」的文本。
    redactor.text(
      `accessToken=${ACCESS_TOKEN} refreshToken=${REFRESH_TOKEN} ` +
      `cookie=${COOKIE} sData=${SDATA} password=${MQTT_PASSWORD} ` +
      `authData=${AUTH_DATA} verifyCode=${VERIFY_CODE} ` +
      `vin=${VIN_A} plate=${PLATE} mobile=${MOBILE} mac=${MAC} ` +
      `lat=${LAT} lon=${LON} cardNo=${CARD_NO}`,
    ),
  ];
}

const FORBIDDEN_RAW_VALUES = [
  VIN_A,
  VIN_B,
  MOBILE,
  PLATE,
  MAC,
  CARD_NO,
  ACCESS_TOKEN,
  REFRESH_TOKEN,
  COOKIE,
  SDATA,
  MQTT_PASSWORD,
  AUTH_DATA,
  VERIFY_CODE,
  String(LAT),
  String(LON),
  String(UID),
];

test('no log line ever contains a raw identifier, token, key or coordinate', () => {
  for (const line of allLines()) {
    for (const raw of FORBIDDEN_RAW_VALUES) {
      assert.ok(!line.includes(raw), `日志行泄漏了原文「${raw}」：${line}`);
    }
  }
});


test('session salt is random per process, stable inside a session and never logged', () => {
  const one = createSessionSalt(1_700_000_000_000, () => 0.123456);
  const two = createSessionSalt(1_700_000_000_000, () => 0.654321);
  assert.notEqual(one, two, '两次启动必须换盐');
  assert.ok(/^[0-9a-f]{24}$/.test(one), `盐要是 hex：${one}`);
  assert.ok(!allLines().join('\n').includes(one), '盐绝不能被写进日志');
});

test('short hash is 8 hex chars, session-scoped and irreversible-looking', () => {
  const redactor = createRedactor('salt-a');
  const hashed = redactor.hash(VIN_A);
  assert.ok(/^[0-9a-f]{8}$/.test(hashed), hashed);
  assert.equal(redactor.hash(VIN_A), hashed, '同一会话内必须稳定');
  assert.notEqual(redactor.hash(VIN_A), redactor.hash(VIN_B), '两辆车必须能区分');
  assert.notEqual(createRedactor('salt-b').hash(VIN_A), hashed, '换盐后对不上，无法跨会话反查');
  assert.equal(shortHash('salt-a', VIN_A.toLowerCase()), hashed);
  assert.equal(redactor.hash(''), '-');
  assert.equal(redactor.hash(null), '-');
});

test('vehicle list line keeps the counts and field shapes but no field values', () => {
  const redactor = createRedactor('salt-a');
  const line = vehicleListLogLine(redactor, [
    {
      vin: VIN_A,
      plateNo: PLATE,
      vehicleTypeCode: 'DF',
      relationType: 1,
      ownerInfo: { uid: UID },
      permissions: { remoteControl: { isPermanent: true } },
      function: { sentinel: true, findCar: false },
    },
  ]);
  assert.match(line, /myVehicles count=1/);
  assert.match(line, new RegExp(`vin=${redactor.hash(VIN_A)}`));
  assert.match(line, /type=DF/);
  assert.match(line, /relation=1/);
  assert.match(line, /hasOwnerInfo=true/);
  assert.match(line, /remoteControl=true/);
  assert.match(line, /functions=sentinel/, '只列开启的 function 键');
  assert.match(line, /fields=.*vehicleTypeCode:string\(2\)/);
  assert.match(line, /ownerInfo:object\(1\)/, '只记类型与字段数，不记内容');
  assert.ok(!line.includes(VIN_A));
});

test('switch line records from/to hashes and the trigger source', () => {
  const redactor = createRedactor('salt-a');
  for (const source of ['init', 'topbar', 'settings', 'widget'] as const) {
    const line = switchVehicleLogLine(redactor, VIN_A, VIN_B, source);
    assert.equal(
      line,
      `switchVehicle from=${redactor.hash(VIN_A)} -> to=${redactor.hash(VIN_B)} source=${source}`,
    );
    assert.ok(!line.includes(VIN_A) && !line.includes(VIN_B));
  }
  assert.match(switchVehicleLogLine(redactor, null, VIN_B, 'init'), /from=- ->/);
});

test('downlink line reports hasVin / vinHash / matchedCurrent and the drop mark', () => {
  const redactor = createRedactor('salt-a');
  const foreign = downlinkLogLine(redactor, {
    topic: `Xmart/Msg/User/${UID}/${VIN_A}`,
    serviceType: 19,
    msgType: 2,
    msgVin: VIN_B,
    currentVin: VIN_A,
    accepted: false,
    matchedCurrent: false,
    hasVin: true,
  });
  assert.match(foreign, /serviceType=19/);
  assert.match(foreign, /msgType=2/);
  assert.match(foreign, /hasVin=true/);
  assert.match(foreign, new RegExp(`vin=${redactor.hash(VIN_B)}`));
  assert.match(foreign, /matchedCurrent=false/);
  assert.match(foreign, /dropped=foreign-vin/);
  assert.ok(!foreign.includes(String(UID)), 'topic 里的 uid 必须被哈希');
  assert.ok(!foreign.includes(VIN_A) && !foreign.includes(VIN_B));

  const legacy = downlinkLogLine(redactor, {
    topic: 'Xp/Msg/Push/dev',
    serviceType: 19,
    msgType: 2,
    msgVin: undefined,
    currentVin: VIN_A,
    accepted: true,
    matchedCurrent: false,
    hasVin: false,
  });
  assert.match(legacy, /hasVin=false/);
  assert.match(legacy, /vin=- /);
  assert.ok(!legacy.includes('dropped='), '没有 vin 的报文不算异车，不能被打上丢弃标记');
});

test('下行回执原因：msg → desc → error_message 回退，脱敏并折叠成 ≤40 字的单行', () => {
  const redactor = createRedactor('salt-a');
  // 三个候选字段按 msg → desc → error_message 取第一个非空；空串/纯空白按缺失处理。
  assert.equal(downlinkReasonText(redactor, { msg: '温度条件不满足' }), '温度条件不满足');
  assert.equal(downlinkReasonText(redactor, { desc: '车辆已启动' }), '车辆已启动');
  assert.equal(downlinkReasonText(redactor, { error_message: '服务不可用' }), '服务不可用');
  assert.equal(
    downlinkReasonText(redactor, { msg: '   ', desc: '车辆已启动' }),
    '车辆已启动',
  );
  assert.equal(downlinkReasonText(redactor, { msg: '优先', desc: '其次' }), '优先');
  assert.equal(downlinkReasonText(redactor, { code: 200 }), undefined);
  assert.equal(downlinkReasonText(redactor, null), undefined);
  assert.equal(downlinkReasonText(redactor, { msg: '   ' }), undefined);
  assert.equal(downlinkReasonOf({ msg: 42 }), undefined);

  // 多行/超长原因折成一行并截到 40 字（末尾是省略号，总长含省略号）。
  const folded = downlinkReasonText(redactor, {
    msg: `前置条件不满足\n请先结束充电：${'原因'.repeat(30)}`,
  });
  assert.ok(folded !== undefined);
  assert.ok(!folded!.includes('\n'), '原因必须是单行');
  assert.equal(folded!.length, DOWNLINK_REASON_MAX_CHARS);
  assert.match(folded!, /…$/);

  // 原因里混入标识原文时先脱敏：整车 VIN 与完整手机号一个字都不许留下。
  const redacted = downlinkReasonText(redactor, { msg: `vin=${VIN_A} mobile=${MOBILE}` });
  assert.ok(redacted !== undefined);
  assert.ok(!redacted!.includes(VIN_A), 'VIN 原文泄漏');
  assert.ok(!redacted!.includes(MOBILE), '手机号原文泄漏');
});

test('原因按码点截断：emoji/代理对不被切断，UTF-8 回读等于原串', () => {
  const redactor = createRedactor('salt-a');
  // 未触及上限：原样返回。
  const short = downlinkReasonText(redactor, { msg: '😀'.repeat(30) });
  assert.equal(short, '😀'.repeat(30));
  assert.equal(Buffer.from(short!, 'utf8').toString('utf8'), short);

  // 超过上限：截到 40 个码点（含末尾省略号），不得切出孤立代理。
  const long = downlinkReasonText(redactor, { msg: '😀'.repeat(50) });
  assert.ok(long !== undefined);
  assert.equal(Array.from(long!).length, DOWNLINK_REASON_MAX_CHARS);
  assert.match(long!, /…$/);
  assert.ok(!LONE_SURROGATE.test(long!), `截断切出了孤立代理：${JSON.stringify(long)}`);
  // UTF-8 往返一致：孤立代理在编码时会被替换，往返即暴露。
  assert.equal(Buffer.from(long!, 'utf8').toString('utf8'), long);
});

test('ble line keeps only hashes, card tail and counts', () => {
  const redactor = createRedactor('salt-a');
  const line = blePrepareLogLine(redactor, {
    phase: 'prepare',
    vin: VIN_A,
    mac: MAC,
    cardNo: CARD_NO,
    authDataCount: 300,
    verifyShape: { code: 'string(32)', index: 'number' },
    result: 'ready',
  });
  assert.match(line, /phase=prepare/);
  assert.match(line, new RegExp(`vin=${redactor.hash(VIN_A)}`));
  assert.match(line, new RegExp(`mac=${redactor.hash(MAC)}`));
  assert.match(line, /cardNoTail=\*\*\*\*5678/, '卡片号只留尾 4 位');
  assert.match(line, /authDataCount=300/);
  assert.match(line, /verifyShape=code:string\(32\),index:number/);
  for (const raw of [VIN_A, MAC, CARD_NO]) assert.ok(!line.includes(raw));
});

test('card tail refuses to leak short card numbers whole', () => {
  const redactor = createRedactor('salt-a');
  assert.equal(redactor.cardNoTail('1234'), '****');
  assert.equal(redactor.cardNoTail('12345'), '****2345');
  assert.equal(redactor.cardNoTail(''), '-');
});

test('plate keeps at most the province abbreviation', () => {
  const redactor = createRedactor('salt-a');
  assert.equal(redactor.plateNo(PLATE), '粤**');
  assert.equal(redactor.plateNo('苏E88888'), '苏**');
  assert.equal(redactor.plateNo('AB12345'), '**');
  assert.equal(redactor.plateNo(''), '-');
});

test('mobile numbers are removed entirely', () => {
  const redactor = createRedactor('salt-a');
  assert.equal(redactor.mobile(MOBILE), '1**********');
  assert.equal(redactor.mobile(''), '-');
  const scrubbed = redactor.text(`call ${MOBILE}`);
  assert.ok(!scrubbed.includes(MOBILE));
  assert.match(scrubbed, /phone:\*\*\*/);
});

test('the fallback scrubber redacts every sensitive key shape', () => {
  const redactor = createRedactor('salt-a');
  const cases = [
    `accessToken=${ACCESS_TOKEN}`,
    `"refreshToken":"${REFRESH_TOKEN}"`,
    `Cookie: ${COOKIE}`,
    `sData=${SDATA}`,
    `password='${MQTT_PASSWORD}'`,
    `authData=${AUTH_DATA}`,
    `verifyCode=${VERIFY_CODE}`,
    `Authorization=Bearer ${ACCESS_TOKEN}`,
  ];
  for (const input of cases) {
    const out = redactor.text(input);
    for (const raw of [ACCESS_TOKEN, REFRESH_TOKEN, COOKIE, SDATA, MQTT_PASSWORD, AUTH_DATA, VERIFY_CODE]) {
      assert.ok(!out.includes(raw), `${input} → ${out} 仍含原文`);
    }
  }
});

test('the fallback scrubber rewrites full VIN / MAC / plate / coordinates', () => {
  const redactor = createRedactor('salt-a');
  const out = redactor.text(
    `vin=${VIN_A} plate=${PLATE} mac=${MAC} lat=${LAT} lon=${LON}`,
  );
  assert.ok(!out.includes(VIN_A) && !out.includes(MAC) && !out.includes(PLATE));
  assert.ok(!out.includes(String(LAT)) && !out.includes(String(LON)));
  assert.match(out, /vin:[0-9a-f]{8}/);
  assert.match(out, /mac:[0-9a-f]{8}/);
  assert.match(out, /粤\*\*/);
  assert.match(out, /lat=\*\*\*/);
});

test('multi-segment Cookie / Set-Cookie is erased to end of line, not at the first semicolon', () => {
  const redactor = createRedactor('salt-a');
  const segments = ['acw_tc=1a2b3c4d5e6f7a8b', '_uab_collina=1728000000000123456789', 'x = y'];
  for (const header of ['Cookie:', 'cookie:', 'Set-Cookie:', 'set-cookie=']) {
    const out = redactor.text(`${header} ${segments.join('; ')}`);
    for (const segment of segments) assert.ok(!out.includes(segment), `${header} 只擦到了第一段：${out}`);
    assert.ok(!out.includes(segments[0].split('=')[1]), `首段值仍在：${out}`);
    assert.match(out, /=\*\*\*/);
  }
  // 同一行里 Cookie 之前的内容必须保留，否则会把排查需要的上下文一并抹掉。
  const kept = redactor.text(`request id=42 Cookie: ${segments[0]}; ${segments[1]}`);
  assert.match(kept, /request id=42/);

  assert.ok(!kept.includes(segments[1]));
});

test('bare JWTs and Bearer tokens are erased even without the Authorization label', () => {
  const redactor = createRedactor('salt-a');
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjEyMzQ1Njc4OTB9.c2lnbmF0dXJlLXZhbHVl';
  const out = redactor.text(`header token ${jwt} and Authorization: Bearer ${ACCESS_TOKEN}`);
  assert.ok(!out.includes(jwt), out);
  assert.ok(!out.includes(ACCESS_TOKEN), out);
  assert.match(out, /jwt:\*\*\*/);
  // `Authorization: Bearer x` 同时命中 Bearer 与 authorization 两条规则，最终只剩 ***。
  assert.match(out, /\*\*\*/);
});

test('lowercase VINs and dash-separated MACs are redacted to stable session hashes', () => {
  const redactor = createRedactor('salt-a');
  const lowerVin = VIN_A.toLowerCase();
  const dashMac = MAC.replace(/:/g, '-');
  const out = redactor.text(`vin=${lowerVin} mac=${dashMac}`);
  assert.ok(!out.includes(lowerVin), out);
  assert.ok(!out.includes(dashMac), out);
  // 同一辆车 / 同一根 MAC 在同一次会话里必须映射成同一个短哈希，大小写与分隔符都不影响。
  assert.match(out, new RegExp(`vin:${redactor.hash(VIN_A)}`));
  assert.match(out, /mac:[0-9a-f]{8}/);
  assert.equal(
    redactor.text(`mac=${dashMac}`),
    redactor.text(`mac=${MAC}`),
    '连字符与冒号两种写法必须归一到同一个哈希',
  );
});

test('BLE tx/rx frames keep only the direction and byte count', () => {
  const redactor = createRedactor('salt-a');
  const frame = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const out = redactor.text(`tx 16B ${frame} rx 17B ${frame}00`);
  assert.ok(!out.includes(frame), out);
  assert.match(out, /tx 16B \[redacted\]/);
  assert.match(out, /rx 17B \[redacted\]/);
});

test('plates are limited to a province abbreviation, with spaces and lowercase tolerated', () => {
  const redactor = createRedactor('salt-a');
  for (const plate of ['粤B12345', '粤b12345', '沪 AD88888', '苏 e88888']) {
    const out = redactor.text(`plate=${plate} done`);
    assert.ok(!out.includes(plate), `${plate} 未被擦除：${out}`);
  }
  const out = redactor.text('车 粤B12345 已解锁');
  assert.match(out, /车 粤\*\* 已解锁/);
  assert.ok(!out.includes('B12345'));
  // 不是车牌的中文句子不该被当成车牌吃掉。
  assert.equal(redactor.text('已行驶 12345 公里'), '已行驶 12345 公里');
});

test('the fallback scrubber also erases the identity keys multi-car logs tend to include', () => {
  const redactor = createRedactor('salt-a');
  const cases: Array<[string, string]> = [
    ['uid', String(UID)],
    ['xp-uid', String(UID)],
    ['userId', String(UID)],
    ['mobile', MOBILE],
    ['phone', MOBILE],
    ['plateNo', PLATE],
    ['keyMac', MAC],
    ['bleMac', MAC],
    ['xpSign', 'xp-sign-value-0102030405'],
    ['signature', 'sig-abcdef0123456789'],
    ['ticket', 'ticket-abcdef012345'],
    ['camera_live_url', 'rtmp://live.xiaopeng.com/live/abcdef?token=deadbeef'],
  ];
  for (const [key, value] of cases) {
    const out = redactor.text(`${key}=${value}`);
    assert.ok(!out.includes(value), `${key} 的值仍原文：${out}`);
    assert.match(out, new RegExp(`${key.replace(/[-_]/g, '[-_]')}=\\*\\*\\*`, 'i'));
  }
});

test('field shape records names and types only', () => {
  assert.equal(fieldShape('secret-value'), 'string(12)');
  assert.equal(fieldShape(123), 'number');
  assert.equal(fieldShape(true), 'boolean');
  assert.equal(fieldShape(null), 'null');
  assert.equal(fieldShape(undefined), 'undefined');
  assert.equal(fieldShape({ a: 1, b: 2 }), 'object(2)');
  assert.equal(fieldShape([1, 2, 3]), 'array(3)');
  assert.equal(fieldShapes({ vin: VIN_A, n: 1 }), 'n:number,vin:string(17)');
  assert.equal(fieldShapes(null), '-');
});

test('the fallback scrubber leaves field-shape summaries readable', () => {
  const redactor = createRedactor('salt-a');
  // `fields=` 是「字段名:形状」列表，它回答的是「服务端下发了哪些顶层字段」。
  // 把它当「键=值」擦掉，排查面就消失了，而形状声明本身不含任何原文。
  const shapes =
    'fields=function:object(0),ownerInfo:object(2),permissions:object(1),' +
    'plateNo:string(7),relationType:number,uid:number,vin:string(17)';
  assert.equal(redactor.text(shapes), shapes);
  // 但同一个键带上真实值时仍必须擦。
  assert.ok(!redactor.text('plateNo=粤B12345').includes('B12345'));
  assert.ok(!redactor.text(`uid=${UID}`).includes(String(UID)));
  // 整行 myVehicles 诊断行经过双保险后，仍然看得出字段清单与两辆车。
  const line = redactor.text(
    vehicleListLogLine(redactor, [
      { vin: VIN_A, plateNo: PLATE, vehicleTypeCode: 'DF', relationType: 1, ownerInfo: { uid: UID } },
    ]),
  );
  assert.match(line, /myVehicles count=1/);
  assert.match(line, /plateNo:string\(7\)/);
  assert.match(line, new RegExp(`vin=${redactor.hash(VIN_A)}`));
  assert.ok(!line.includes(VIN_A) && !line.includes(PLATE) && !line.includes(String(UID)));
});

test('diagnostic file header carries counts, type codes and the privacy note', () => {
  const header = diagnosticFileHeader({
    vehicleCount: 2,
    typeCodes: ['DF', 'D55', 'DF'],
  });
  assert.match(header, /# vehicles: 2/);
  assert.match(header, /# typeCodes: D55,DF/, '车型代码去重并排序');
  assert.match(header, new RegExp(`# privacy: ${DIAGNOSTIC_PRIVACY_NOTE}`));
  assert.ok(!header.includes(VIN_A) && !header.includes(PLATE));
  // 导出时刻 / App 版本只由原生侧输出，JS 段重复输出会让文件头出现两组同名行。
  assert.ok(!header.includes('# exported:'), header);
  assert.ok(!header.includes('# app:'), header);
  assert.match(diagnosticFileHeader({}), /# vehicles: unknown/);
});
// ---- W4：4 个明细行出口的格式 + 明细闸门 + 材料段负向脱敏 -----------------------------

test('cap / fallback / ctl lines keep fixed grep-friendly fields with - placeholders', () => {
  setDiagDetail(true);

  const cap = captureDiag(() => diagBleCapability({
    typeCode: 'DG', bleKeyVersion: 2, bleMtu: 160,
    isSupportBleFindCar: false, isSupportMqttTrunk: true, tier: 'theoretical',
  }));
  assert.deepEqual(cap, [
    'cap typeCode=DG bleKeyVersion=2 mtu=160 findCar=false mqttTrunk=true tier=theoretical',
  ]);

  const fb = captureDiag(() => diagBleFallback({ reason: 'handshake', elapsedMs: 2400 }));
  assert.deepEqual(fb, ['fallback reason=handshake elapsedMs=2400']);

  // 缺失字段一律 `-` 占位，绝不输出 undefined。
  const ctlMissing = captureDiag(() => diagBleCommand({ commandCode: 3, ackCode: 200 }));
  assert.deepEqual(ctlMissing, ['ctl cmd=3 ack=200 msgId=- controlId=- controlState=-']);
  assert.ok(!ctlMissing[0].includes('undefined'), ctlMissing[0]);

  const ctlFull = captureDiag(() => diagBleCommand({
    commandCode: 10, ackCode: 200, msgId: '0x92', controlId: 5, controlState: 1,
  }));
  assert.deepEqual(ctlFull, ['ctl cmd=10 ack=200 msgId=0x92 controlId=5 controlState=1']);
});

test('detail gate suppresses fallback/ctl but the cap line is exempt and always logs', () => {
  setDiagDetail(false);
  try {
    assert.deepEqual(captureDiag(() => diagBleFallback({ reason: 'ack', elapsedMs: 10 })), []);
    assert.deepEqual(captureDiag(() => diagBleCommand({ commandCode: 9, ackCode: 500 })), []);
    // cap 不受明细闸门限制：切车时必写一条。
    const cap = captureDiag(() => diagBleCapability({
      typeCode: 'DF', bleKeyVersion: 2, bleMtu: 160,
      isSupportBleFindCar: false, isSupportMqttTrunk: false, tier: 'verified',
    }));
    assert.deepEqual(cap, [
      'cap typeCode=DF bleKeyVersion=2 mtu=160 findCar=false mqttTrunk=false tier=verified',
    ]);
  } finally {
    setDiagDetail(true);
  }
});

test('diag redactor erases material / key fragments (XPBKTH / ki / authData / verifyCode)', () => {
  const xpbkth = 'XPBKTH' + 'QUJDREVGR0hJSktMTU5PUA==';
  const ki = '0123456789abcdef0123456789abcdef';
  const authData = 'AUTH_0123456789abcdef';
  const verifyCode = 'a1b2c3d4';
  const out = diagRedactor.text(
    `material=${xpbkth} ki=${ki} authData=${authData} verifyCode=${verifyCode}`,
  );
  for (const raw of [xpbkth, ki, authData, verifyCode]) {
    assert.ok(!out.includes(raw), `脱敏后仍含原文「${raw}」：${out}`);
  }
  assert.match(out, /XPBKTH:\*\*\*/);
  assert.match(out, /ki=\*\*\*/);
});

// ---- P0-4：真实 Base64 材料与 JSON 引号 ki/ed/sn 必须被抹（防部分泄漏） --------------

test('diag redactor erases real Base64 XPBKTH material and JSON-quoted ki/ed/sn', () => {
  // 真实落盘形态：authDataList 里是 Base64("XPBKTH" + 20B)，前缀为真实 base64 前缀（测试内动态计算）。
  const payload = Buffer.from(Array.from({ length: 20 }, (_, i) => (i + 1) & 0xff));
  const prefix = Buffer.from('XPBKTH', 'utf8').toString('base64');
  const b64 = Buffer.concat([Buffer.from('XPBKTH', 'utf8'), payload]).toString('base64');
  assert.ok(b64.startsWith(prefix), `样本应以真实 Base64 前缀开始：${b64}`);
  const out = diagRedactor.text(`material=${b64} tail=ok`);
  assert.ok(!out.includes(b64), `Base64 材料仍原文：${out}`);
  assert.match(out, /XPBKTH:\*\*\*/);
  assert.ok(out.includes('tail=ok'));
  // 防部分泄漏：输出里搜不到该样本的任何 12 字符子串。
  for (let i = 0; i + 12 <= b64.length; i += 1) {
    const piece = b64.slice(i, i + 12);
    assert.ok(!out.includes(piece), `输出残留了样本子串「${piece}」：${out}`);
  }

  // JSON 引号形态：{"ki":"…"} 与 ed='…'（单引号）。
  const ki = '00112233445566778899aabbccddeeff';
  const ed = 'aabbccddeeff00112233445566778899';
  const sn = '0123456789abcdef0123456789abcdef';
  const json = diagRedactor.text(`payload={"ki":"${ki}","ed":"${ed}","sn":"${sn}"}`);
  for (const raw of [ki, ed, sn]) {
    assert.ok(!json.includes(raw), `JSON 引号材料仍原文「${raw}」：${json}`);
  }
  assert.match(json, /ki=\*\*\*/);
  assert.match(json, /ed=\*\*\*/);
  assert.match(json, /sn=\*\*\*/);

  // hex 落盘前缀 5850424b5448 起头的长 hex 串整段抹掉。
  const hexMaterial = '5850424b5448' + '00112233445566778899aabb';
  const hexOut = diagRedactor.text(`raw=${hexMaterial} tail=ok`);
  assert.ok(!hexOut.includes(hexMaterial), `hex 材料仍原文：${hexOut}`);
  assert.match(hexOut, /XPBKTH:\*\*\*/);
});

test('material positive lines survive untouched (gatt uuid / auth stage)', () => {
  // 反向证据：gatt 元数据与 auth 阶段行不得被误擦，否则排障证据被一起抹掉。
  const gatt = 'gatt services=0000ed28-abab-406d-832d-7ad799b479f7/2801 props=WRITE mtu=247 cccd=indicate';
  assert.equal(diagRedactor.text(gatt), gatt);
  const auth = 'auth stage=hmac ok=true raw=0x1 authState=1 failedReason=0';
  assert.equal(diagRedactor.text(auth), auth);
});

// ---- Issue #11 W3：JSON 引号坐标脱敏、新增敏感键、云控行与体检快照行 -----------------

test('coordinates in JSON-quoted forms are masked for both keys and values', () => {
  const redactor = createRedactor('salt-a');
  const cases: Array<[string, string[]]> = [
    ['{"latitude":31.23,"longitude":113.12}', ['31.23', '113.12']],
    ['"lat": 22.5', ['22.5']],
    ['{"lng": -2.5, "lon": 114}', ['-2.5', '114']],
    ['{"lat":"22.543096","longitude":"114.057865"}', ['22.543096', '114.057865']],
    ['latitude=31.2304 longitude=-113.1234', ['31.2304', '-113.1234']],
  ];
  for (const [input, values] of cases) {
    const out = redactor.text(input);
    for (const value of values) {
      assert.ok(!out.includes(value), `${input} → ${out} 仍含坐标「${value}」`);
    }
    assert.match(out, /\*\*\*/);
  }
  const json = redactor.text('{"latitude":31.23,"longitude":113.12}');
  assert.match(json, /latitude=\*\*\*/);
  assert.match(json, /longitude=\*\*\*/);
});

test('newly added sensitive keys are redacted in key=value and JSON quoted forms', () => {
  const redactor = createRedactor('salt-a');
  const pairs: Array<[string, string]> = [
    ['nickName', '车主小明'],
    ['userName', '张三'],
    ['clientId', 'client-9f8e7d6c'],
    ['deviceId', 'device-11223344'],
    ['mac', 'AA:BB:CC:DD:EE:FF'],
    ['authDataList', 'AUTH_LIST_BASE64_VALUE'],
  ];
  for (const [key, value] of pairs) {
    for (const input of [`${key}=${value}`, `{"${key}":"${value}"}`]) {
      const out = redactor.text(input);
      assert.ok(!out.includes(value), `${input} → ${out} 仍含原文`);
      assert.match(out, /\*\*\*|[0-9a-f]{8}/);
    }
  }
  assert.ok(!redactor.text('nickname=小明').includes('小明'));
  assert.ok(!redactor.text('{"username":"李四"}').includes('李四'));
});

test('cloudcmd line carries structured command metadata and hashes msgId', () => {
  const redactor = createRedactor('salt-a');
  const line = cloudCommandLogLine(redactor, {
    capability: 'defrostFront',
    commandId: 'hvac.defrostFront',
    serviceType: 3,
    cmdType: 4,
    cmdValue: 1,
    mode: 2,
    zone: 0,
    source: 'cloud',
    msgId: '0xabc123',
  });
  assert.match(
    line,
    /^cloudcmd cap=defrostFront cmd=hvac\.defrostFront st=3 ct=4 cv=1 mode=2 zone=0 src=cloud ref=[0-9a-f]{8}$/,
  );
  assert.ok(!line.includes('0xabc123'));
  const minimal = cloudCommandLogLine(redactor, {
    capability: 'trunk',
    commandId: 'trunk.open',
    serviceType: 9,
    source: 'ble',
  });
  assert.equal(minimal, 'cloudcmd cap=trunk cmd=trunk.open st=9 ct=- cv=- mode=- zone=- src=ble ref=-');
});

test('cloudack line reports code, ok flag and elapsed time with - placeholders', () => {
  const redactor = createRedactor('salt-a');
  const line = cloudAckLogLine(redactor, {
    capability: 'seat',
    commandId: 'seat.driver.heat',
    msgId: 'm-1',
    code: 200,
    ok: true,
    elapsedMs: 1234,
  });
  assert.match(
    line,
    /^cloudack cap=seat cmd=seat\.driver\.heat ref=[0-9a-f]{8} code=200 ok=1 elapsedMs=1234$/,
  );
  const failed = cloudAckLogLine(redactor, {
    capability: 'seat',
    commandId: 'seat.driver.heat',
    ok: false,
    elapsedMs: 50,
  });
  assert.equal(
    failed,
    'cloudack cap=seat cmd=seat.driver.heat ref=- code=- ok=0 elapsedMs=50',
  );
});

test('cloudreject line redacts and truncates the reason to 80 chars', () => {
  const redactor = createRedactor('salt-a');
  const long = '车端拒绝：' + '前置条件不满足'.repeat(20);
  const line = cloudRejectLogLine(redactor, {
    capability: 'seat',
    commandId: 'seat.driver.heat',
    code: 500,
    message: long,
  });
  assert.match(line, /^cloudreject cap=seat cmd=seat\.driver\.heat code=500 reason=/);
  const reason = line.slice(line.indexOf('reason=') + 'reason='.length);
  assert.ok(reason.length <= 80, `reason 超长：${reason.length}`);
  const leaked = cloudRejectLogLine(redactor, {
    capability: 'seat',
    commandId: 'seat.driver.heat',
    code: 500,
    message: `token=${ACCESS_TOKEN} mobile=${MOBILE} lat=${LAT}`,
  });
  assert.ok(!leaked.includes(ACCESS_TOKEN));
  assert.ok(!leaked.includes(MOBILE));
  assert.ok(!leaked.includes(String(LAT)));
  assert.match(leaked, /reason=token=\*\*\* mobile=\*\*\* lat=\*\*\*/);
  assert.match(
    cloudRejectLogLine(redactor, { capability: 'x', commandId: 'y', code: 1, message: '   ' }),
    /reason=-$/,
  );
});

test('clouddiff line allows whitelisted observable fields and drops sensitive ones', () => {
  const redactor = createRedactor('salt-a');
  const ok = cloudDiffLogLine(redactor, {
    capability: 'seat',
    commandId: 'seat.driver.heat',
    field: 'instant.seat.driver_seat_heat',
    expect: 2,
    read: 1,
    elapsedSec: 30,
  });
  assert.equal(
    ok,
    'clouddiff cap=seat cmd=seat.driver.heat field=instant.seat.driver_seat_heat expect=2 read=1 elapsedSec=30',
  );
  const hvac = cloudDiffLogLine(redactor, {
    capability: 'hvac',
    commandId: 'hvac.defrostFront',
    field: 'instant.hvac.hvac_defrost',
    expect: 1,
    read: 0,
    elapsedSec: 55,
  });
  assert.match(hvac, /field=instant\.hvac\.hvac_defrost expect=1 read=0 elapsedSec=55$/);
  for (const field of [
    'interval.drive.latitude',
    'instant.hvac.hvac_inner_temp',
    'ownerInfo.nickName',
    'instant.hvac.token',
    'evil field',
  ]) {
    const line = cloudDiffLogLine(redactor, {
      capability: 'seat',
      commandId: 'seat.driver.heat',
      field,
      expect: 2,
      read: 1,
      elapsedSec: 30,
    });
    assert.equal(line, 'clouddiff cap=seat cmd=seat.driver.heat field=redacted', `${field} → ${line}`);
  }
});

test('vehiclefunctions line sorts keys, hashes vin and masks sensitive keys', () => {
  const redactor = createRedactor('salt-a');
  const line = vehicleFunctionsLogLine(redactor, {
    vin: VIN_A,
    typeCode: 'DF',
    functions: { remoteAc: true, findCar: false, WHEEL_HEAT: true },
  });
  assert.ok(
    line.startsWith(`vehiclefunctions vin=${redactor.hash(VIN_A)} type=DF total=3 :: `),
    line,
  );
  assert.ok(line.endsWith('WHEEL_HEAT=1 findCar=0 remoteAc=1'), line);
  assert.ok(!line.includes(VIN_A));
  const empty = vehicleFunctionsLogLine(redactor, { vin: VIN_A, typeCode: 'DF' });
  assert.equal(empty, `vehiclefunctions vin=${redactor.hash(VIN_A)} type=DF total=0 ::`);
  assert.equal(
    vehicleFunctionsLogLine(redactor, { vin: VIN_A, typeCode: 'DF', functions: {} }),
    `vehiclefunctions vin=${redactor.hash(VIN_A)} type=DF total=0 ::`,
  );
  const sensitive = vehicleFunctionsLogLine(redactor, {
    vin: VIN_A,
    typeCode: 'DF',
    functions: { token: true, findCar: true } as unknown as Record<string, boolean>,
  });
  assert.ok(sensitive.endsWith('findCar=1 token=***'), sensitive);
});

test('statusschema line writes only types except whitelisted capability paths', () => {
  const redactor = createRedactor('salt-a');
  const status = {
    instant: {
      hvac: {
        hvac_temp: 25.5,
        hvac_on: true,
        hvac_inner_temp: 41.2,
        steering_wheel_heat: 1,
      },
      seat: { driver_seat_heat: 2, driver_seat_ventilation: 0 },
      door: { trunk_ajar_st: 1 },
      charge: { charge_status: 3 },
      vin: 'RAW_VIN_SHOULD_NOT_APPEAR',
    },
    interval: {
      charge: { charge_remain_time: 120 },
      drive: { latitude: 22.543096, longitude: 114.057865, angle: 180, mileage: 12345.6 },
    },
    ownerInfo: { nickName: '车主小明', mobile: '13812345678' },
  };
  const line = statusSchemaLogLine(redactor, { vin: VIN_A, status });
  assert.ok(
    line.startsWith(`statusschema vin=${redactor.hash(VIN_A)} fields=16 :: `),
    line,
  );
  assert.ok(line.includes('instant.hvac.hvac_temp=25.5'));
  assert.ok(line.includes('instant.hvac.hvac_on=true'));
  assert.ok(line.includes('instant.hvac.hvac_inner_temp=number'), 'inner_temp 只写类型');
  assert.ok(line.includes('instant.seat.driver_seat_heat=2'));
  assert.ok(line.includes('instant.seat.driver_seat_ventilation=0'));
  assert.ok(line.includes('instant.door.trunk_ajar_st=1'));
  assert.ok(line.includes('instant.charge.charge_status=3'));
  assert.ok(line.includes('interval.charge.charge_remain_time=120'));
  assert.ok(line.includes('interval.drive.latitude=number'));
  assert.ok(line.includes('interval.drive.longitude=number'));
  assert.ok(line.includes('interval.drive.angle=number'));
  assert.ok(line.includes('interval.drive.mileage=number'));
  assert.ok(line.includes('instant.vin=string'), '敏感路径只写类型');
  assert.ok(!line.includes('RAW_VIN_SHOULD_NOT_APPEAR'));
  assert.ok(!line.includes('41.2'));
  assert.ok(!line.includes('22.543096'));
  assert.ok(!line.includes('114.057865'));
  assert.ok(!line.includes('12345.6'));
  assert.ok(!line.includes('车主小明'));
  assert.ok(!line.includes('13812345678'));
});

test('snapshot lines never leak raw VIN, plate, mobile, name, token or coordinates', () => {
  const redactor = createRedactor('salt-a');
  const secrets = [VIN_A, PLATE, MOBILE, '车主小明', ACCESS_TOKEN, String(LAT), String(LON), '13800001111'];
  const status = {
    instant: {
      hvac: { hvac_temp: 23.5, hvac_inner_temp: LAT },
      seat: { driver_seat_heat: 1 },
    },
    interval: { drive: { latitude: LAT, longitude: LON } },
    ownerInfo: { nickName: '车主小明', mobile: MOBILE, plateNo: PLATE, token: ACCESS_TOKEN, vin: VIN_A },
  };
  const schema = statusSchemaLogLine(redactor, { vin: VIN_A, status });
  const functions = vehicleFunctionsLogLine(redactor, {
    vin: VIN_A,
    typeCode: 'DF',
    functions: { findCar: true, token: true } as unknown as Record<string, boolean>,
  });
  const remote = remoteCapabilitiesLogLine(redactor, {
    vin: VIN_A,
    result: 'ok',
    keys: ['WHEEL_HEAT', 'bad key', 'lower', 'FRONT_MIRROR_HEAT'],
  });
  for (const line of [schema, functions, remote]) {
    for (const secret of secrets) {
      assert.ok(!line.includes(secret), `泄漏「${secret}」：${line}`);
    }
  }
  assert.match(remote, new RegExp(`^remotecap vin=${redactor.hash(VIN_A)} `));
  assert.match(remote, /result=ok count=2 keys=FRONT_MIRROR_HEAT,WHEEL_HEAT$/);
  const error = remoteCapabilitiesLogLine(redactor, { vin: VIN_A, result: 'error', code: 502 });
  assert.equal(error, `remotecap vin=${redactor.hash(VIN_A)} result=error code=502`);
  const errorNoCode = remoteCapabilitiesLogLine(redactor, { vin: VIN_A, result: 'error' });
  assert.equal(errorNoCode, `remotecap vin=${redactor.hash(VIN_A)} result=error code=-`);
  // C1：提供 shape 时在 code= 后追加（仅键名+类型，不含值）。
  const errorShape = remoteCapabilitiesLogLine(redactor, {
    vin: VIN_A,
    result: 'error',
    code: 502,
    shape: 'capabilities:array(1),vin:string(17)',
  });
  assert.equal(
    errorShape,
    `remotecap vin=${redactor.hash(VIN_A)} result=error code=502 shape=capabilities:array(1),vin:string(17)`,
  );
  const errorShapeDash = remoteCapabilitiesLogLine(redactor, {
    vin: VIN_A,
    result: 'error',
    shape: '-',
  });
  assert.equal(errorShapeDash, `remotecap vin=${redactor.hash(VIN_A)} result=error code=- shape=-`);
});

test('already-hashed vin/mac shapes and vin=- / mac=- pass through text() unchanged', () => {
  const redactor = createRedactor('salt-a');
  const stable = [
    'vin:abcd1234',
    'vin=abcd1234',
    'vin=-',
    'vin=***',
    'mac:abcd1234',
    'mac=abcd1234',
    'mac=-',
    'mac=***',
    '{"vin":"abcd1234"}',
    '{"mac":"abcd1234"}',
  ];
  for (const input of stable) {
    assert.equal(redactor.text(input), input, `${input} 被二次处理`);
  }
  // 真实 VIN / MAC 首次进 text() 仍然脱敏，且再跑一遍保持稳定（幂等）。
  const first = redactor.text(`vin=${VIN_A} mac=${MAC}`);
  assert.match(first, /vin:[0-9a-f]{8}/);
  assert.match(first, /mac:[0-9a-f]{8}/);
  assert.equal(redactor.text(first), first, '已哈希输出再处理必须幂等');
  assert.ok(!first.includes(VIN_A) && !first.includes(MAC));
});

test('XPBKTH 材料脱敏幂等：反复 redactor.text 后仍为规范单形态 XPBKTH:***，长度不增长', () => {
  const b64Prefix = Buffer.from('XPBKTH', 'utf8').toString('base64');
  const inputs = [
    'material=XPBKTH' + 'A'.repeat(64),
    `material=${b64Prefix}${'A'.repeat(64)}`,
    'raw=5850424b5448' + '00112233445566778899aabb',
    // 历史脏数据里可能已经出现的形态：规范化后不得再增长。
    'already=XPBKTH:***',
    'legacy=XPBKTH:***:***:***',
    'mix=XPBKTH:*** ' + b64Prefix + 'BBBB ki=0011223344556677',
  ];
  for (const raw of inputs) {
    const first = diagRedactor.text(raw);
    assert.match(first, /XPBKTH:\*\*/, `首次应产出规范形态：${first}`);
    // 关键：规范形态本身不含任何 `:***:***` 叠加。
    assert.ok(!/XPBKTH:\*\*(?::\*\*)+/.test(first), `首次输出出现叠加形态：${first}`);
    let prev = first;
    for (let i = 0; i < 5; i += 1) {
      const next = diagRedactor.text(prev);
      assert.equal(next, prev, `第 ${i + 2} 轮 redactor 改变了已脱敏文本：${next}`);
      assert.ok(next.length <= prev.length, `出现膨胀：${prev.length} -> ${next.length}`);
      prev = next;
    }
  }
});

test('BYOK 相关敏感键（apiKey/openaiKey/baseUrl/endpoint）与 sk-* 密钥形状一律擦除', () => {
  const redactor = createRedactor('salt-byok');
  const secret = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0';
  const cases: Array<[string, string]> = [
    ['apiKey', secret],
    ['api_key', secret],
    ['openaiKey', 'sk-or-v1-' + '0123456789abcdef0123456789abcdef'],
    ['baseUrl', 'https://api.deepseek.com/v1'],
    ['base_url', 'https://api.openai.com/v1'],
    ['endpoint', 'https://ark.cn-beijing.volces.com/api/v3'],
  ];
  for (const [key, value] of cases) {
    for (const input of [`${key}=${value}`, `{"${key}":"${value}"}`]) {
      const out = redactor.text(input);
      assert.ok(!out.includes(value), `${input} → ${out} 仍含原文`);
      assert.match(out, /\*\*\*/);
    }
  }
  // 裸 sk-* 密钥（无键名）也必须擦。
  const bare = redactor.text(`failed to call upstream using ${secret} now`);
  assert.ok(!bare.includes(secret), '裸 sk-* 密钥未被擦除');
  assert.match(bare, /sk:\*\*\*/);
  // 短横线普通文本不能被误擦。
  const normal = 'task-list endpointing openness';
  assert.equal(redactor.text(normal), normal);
});

test('Issue #48：Wi-Fi SSID / 地点名键值与裸坐标数组一律擦除，正常数字数组不误伤', () => {
  const redactor = createRedactor('salt-issue48');
  const cases: Array<[string, string]> = [
    ['ssid', 'HomeNet-Secret-5G'],
    ['wifiSsid', 'Office-WiFi-2.4G'],
    ['wifi_ssid', 'Cafe-Guest'],
    ['wifiName', 'MyPhoneHotspot'],
    ['wifi_name', 'Studio-5G'],
    ['placeName', '车主家-详细地址'],
    ['place_name', '公司地址'],
    ['locationName', '学校门口'],
    ['location_name', '父母家'],
  ];
  for (const [key, value] of cases) {
    for (const input of [
      `diag: ${key}=${value} tail=ok`,
      `diag: {"${key}":"${value}"} tail=ok`,
      `diag: ${key.toUpperCase()}=${value} tail=ok`,
    ]) {
      const out = redactor.text(input);
      assert.ok(!out.includes(value), `${input} → ${out} 仍含原文`);
      assert.ok(out.includes('***'), `${input} → ${out} 未擦成 ***`);
      assert.ok(out.includes('tail=ok'), `尾部字段被误伤：${out}`);
    }
  }

  // 裸 [lng, lat] 坐标数组（含空格 / JSON 引号 / 反序 lat,lng 形状）整段擦除。
  for (const raw of [
    '[114.057865, 22.543096]',
    '[114.057865,22.543096]',
    '["114.057865","22.543096"]',
    '[22.543096, 114.057865]',
    'coords=[-113.12, 31.23]',
  ]) {
    const out = redactor.text(`diag: ${raw} tail=ok`);
    assert.ok(!out.includes('114.057865'), out);
    assert.ok(!out.includes('22.543096'), out);
    assert.ok(!out.includes('113.12'), out);
    assert.ok(!out.includes('31.23'), out);
    assert.ok(out.includes('[***,***]'), out);
    assert.ok(out.includes('tail=ok'), out);
  }

  // 正常非敏感数字数组与既有诊断字段不得误伤。
  for (const normal of [
    'values=[1, 2, 3]',
    'values=[1,2]',
    'values=[1.5, 2.5]',
    'body=[36.5, 98.6] tail=ok',
    'fields=capabilities:array(1),vin:string(5)',
    'cloudcap type=DF src=frontSeatHeat:function,steeringHeat:function seatHeat=1',
    'statusschema vin=3f9a1c02 fields=2 ::instant.seat.driver_seat_heat=2 interval.charge.voltage=number',
  ]) {
    assert.equal(redactor.text(normal), normal, `正常文本被误伤：${normal}`);
  }
});

test('Issue #48 复审：多词 SSID/地点名、转义引号、单引号/二次编码与 matchedPlace.name 均擦除', () => {
  const redactor = createRedactor('salt-issue48-review');

  // 非引号多词值：完整擦除多词后缀，同时保留后续 tail=ok。
  for (const input of [
    'diag: ssid=My Secret Home',
    'diag: ssid=My Secret Home tail=ok',
    'diag: placeName=我家 详细地址 tail=ok',
  ]) {
    const out = redactor.text(input);
    assert.ok(!out.includes('Secret Home'), `${input} → ${out}`);
    assert.ok(!out.includes('我家 详细地址'), `${input} → ${out}`);
    assert.ok(out.includes('***'), `${input} → ${out}`);
    if (input.includes('tail=ok')) assert.ok(out.includes('tail=ok'), `${input} → ${out}`);
  }

  // JSON 字符串值含转义双引号：不得在 \" 处提前截断泄露后缀，并保留后续字段。
  const escaped = redactor.text('diag: {"ssid":"My \\"Secret\\" Home","state":"ok"} tail=ok');
  assert.ok(!escaped.includes('Secret'), escaped);
  assert.ok(!escaped.includes('Home'), escaped);
  assert.ok(escaped.includes('"state":"ok"'), escaped);
  assert.ok(escaped.includes('tail=ok'), escaped);

  // 单引号键值。
  const single = redactor.text("diag: {'ssid': 'My Secret Home'} tail=ok");
  assert.ok(!single.includes('My Secret Home'), single);
  assert.ok(single.includes('ssid=***'), single);
  assert.ok(single.includes('tail=ok'), single);

  // 二次编码 JSON：\\"ssid\\":\\"My Secret Home\\"。
  const encoded = redactor.text('diag: {\\"ssid\\":\\"My Secret Home\\",\\"state\\":\\"ok\\"} tail=ok');
  assert.ok(!encoded.includes('Secret'), encoded);
  assert.ok(!encoded.includes('Home'), encoded);
  assert.ok(encoded.includes('state'), encoded);
  assert.ok(encoded.includes('tail=ok'), encoded);

  // matchedPlace 对象内的 name 字段（含引号对象与非引号对象/dotted 形态）必须擦除。
  const placeJson = redactor.text(
    'diag: {"matchedPlace":{"name":"车主家-详细地址","distanceM":12},"state":"ok"} tail=ok',
  );
  assert.ok(!placeJson.includes('车主家-详细地址'), placeJson);
  assert.ok(placeJson.includes('"distanceM":12'), placeJson);
  assert.ok(placeJson.includes('"state":"ok"'), placeJson);
  assert.ok(placeJson.includes('tail=ok'), placeJson);

  const placePlain = redactor.text('diag: matchedPlace={name: 车主家-详细地址, distanceM: 12} tail=ok');
  assert.ok(!placePlain.includes('车主家-详细地址'), placePlain);
  assert.ok(placePlain.includes('distanceM'), placePlain);

  const placeDotted = redactor.text('diag: matchedPlace.name=车主家-详细地址 tail=ok');
  assert.ok(!placeDotted.includes('车主家-详细地址'), placeDotted);
  assert.ok(placeDotted.includes('tail=ok'), placeDotted);

  // 普通无关的 "name" 字段不得被误伤。
  assert.equal(
    redactor.text('diag: {"name":"普通名字"} tail=ok'),
    'diag: {"name":"普通名字"} tail=ok',
  );
});

test('Issue #48 复审：裸坐标数组支持混合精度/科学计数法且不误伤低精度遥测数组', () => {
  const redactor = createRedactor('salt-issue48-review');
  for (const raw of [
    '[114, 22.543096]',
    '[-1.14057865e2, 22.543096]',
    '[114.057865, 22]',
    '["114", "22.543096"]',
  ]) {
    const out = redactor.text(`diag: ${raw} tail=ok`);
    assert.ok(!out.includes('114'), out);
    assert.ok(!out.includes('22.543096'), out);
    assert.ok(!out.includes('-1.14057865e2'), out);
    assert.ok(out.includes('[***,***]'), out);
    assert.ok(out.includes('tail=ok'), out);
  }
  assert.equal(
    redactor.text('diag: temps=[21.25, 22.75] tail=ok'),
    'diag: temps=[21.25, 22.75] tail=ok',
  );
  assert.equal(
    redactor.text('diag: body=[36.5, 98.6] tail=ok'),
    'diag: body=[36.5, 98.6] tail=ok',
  );
  // 明确位置键名可让低精度合法坐标也被擦除。
  assert.equal(
    redactor.text('diag: coords=[-113.12, 31.23] tail=ok'),
    'diag: coords=[***,***] tail=ok',
  );
});

test('Issue #48 终审残余：JSON 换行空白、词内撇号、形状精确放行与未闭合 matchedPlace', () => {
  const redactor = createRedactor('salt-issue48-final');

  // `:` / `=` 后带换行/制表符/空格的 JSON 值也必须完整脱敏。
  const ssidNewline = redactor.text('diag: {"ssid":\n  "MyWifi","state":"ok"} tail=ok');
  assert.ok(!ssidNewline.includes('MyWifi'), ssidNewline);
  assert.ok(ssidNewline.includes('"state":"ok"'), ssidNewline);
  assert.ok(ssidNewline.includes('tail=ok'), ssidNewline);
  const tokenNewline = redactor.text('diag: {"token":\r\n\t"abc"} tail=ok');
  assert.ok(!tokenNewline.includes('abc'), tokenNewline);
  assert.ok(tokenNewline.includes('tail=ok'), tokenNewline);
  const eqNewline = redactor.text('diag: ssid=\n  "MyWifi" tail=ok');
  assert.ok(!eqNewline.includes('MyWifi'), eqNewline);
  assert.ok(eqNewline.includes('tail=ok'), eqNewline);

  // 非引号值中的 ASCII 撇号是词内字符，不得提前截断泄露后缀。
  const apostrophe = redactor.text("diag: ssid=Bob's Home tail=ok");
  assert.ok(!apostrophe.includes('Bob'), apostrophe);
  assert.ok(!apostrophe.includes('Home'), apostrophe);
  assert.ok(apostrophe.includes('ssid=***'), apostrophe);
  assert.ok(apostrophe.includes('tail=ok'), apostrophe);

  // 形状声明必须整值精确匹配：`number Secret Home` 不是形状，必须整体擦除。
  const shapeLookalike = redactor.text('diag: ssid=number Secret Home');
  assert.ok(!shapeLookalike.includes('Secret'), shapeLookalike);
  assert.ok(!shapeLookalike.includes('Home'), shapeLookalike);
  assert.ok(shapeLookalike.includes('ssid=***'), shapeLookalike);
  assert.equal(redactor.text('diag: uid:number'), 'diag: uid:number');
  assert.equal(redactor.text('diag: keyId:string(32))'), 'diag: keyId:string(32))');

  // 未闭合/截断的 matchedPlace 对象：保守继续擦除内部 name，不能漏出原文。
  const unclosed = redactor.text('diag: {"matchedPlace":{"name":"Home"');
  assert.ok(!unclosed.includes('Home'), unclosed);
  assert.ok(unclosed.includes('name=***'), unclosed);
  const longUnclosed = redactor.text(`diag: {"matchedPlace":{"name":"Home"${'x'.repeat(20000)}`);
  assert.ok(!longUnclosed.includes('Home'), longUnclosed);
});

test('Issue #48 终审残余：3 位小数裸坐标与 coordinates 键均擦除，temps/body 不误伤', () => {
  const redactor = createRedactor('salt-issue48-final');
  for (const raw of [
    '[114.058, 22.543]',
    '[114.058, 22]',
    'coordinates: [114.058, 22.543]',
    'coordinates=[114.05, 22.54]',
  ]) {
    const out = redactor.text(`diag: ${raw} tail=ok`);
    assert.ok(!out.includes('114'), out);
    assert.ok(!out.includes('22.543'), out);
    assert.ok(out.includes('[***,***]'), out);
    assert.ok(out.includes('tail=ok'), out);
  }
  assert.equal(
    redactor.text('diag: temps=[21.25, 22.75] tail=ok'),
    'diag: temps=[21.25, 22.75] tail=ok',
  );
  assert.equal(
    redactor.text('diag: body=[36.5, 98.6] tail=ok'),
    'diag: body=[36.5, 98.6] tail=ok',
  );
});

test('Issue #48 第 3 轮微修：无引号 & 仅以后续 key 赋值为界，词内撇号不扩大 matchedPlace 范围', () => {
  const redactor = createRedactor('salt-issue48-round3');

  const ampersandValue = redactor.text('diag: ssid=Bob & Carol tail=ok');
  assert.ok(!ampersandValue.includes('Bob'), ampersandValue);
  assert.ok(!ampersandValue.includes('Carol'), ampersandValue);
  assert.ok(ampersandValue.includes('tail=ok'), ampersandValue);

  const queryBare = redactor.text('diag: ssid=A&B_5G&token=xyz');
  assert.ok(!queryBare.includes('A'), queryBare);
  assert.ok(!queryBare.includes('B_5G'), queryBare);
  assert.ok(!queryBare.includes('xyz'), queryBare);
  assert.ok(queryBare.includes('&token=***'), queryBare);

  const queryNormal = redactor.text('diag: ssid=MyWifi&status=ok');
  assert.ok(!queryNormal.includes('MyWifi'), queryNormal);
  assert.ok(queryNormal.includes('status=ok'), queryNormal);
  assert.ok(queryNormal.includes('ssid=***'), queryNormal);

  const placeApostrophe = redactor.text(
    "diag: matchedPlace={name: Bob's Home, distanceM: 25} name=normal",
  );
  assert.ok(!placeApostrophe.includes("Bob's Home"), placeApostrophe);
  assert.ok(!placeApostrophe.includes('Bob'), placeApostrophe);
  assert.ok(placeApostrophe.includes('distanceM: 25'), placeApostrophe);
  assert.ok(placeApostrophe.includes('name=normal'), placeApostrophe);
});

test('Issue #57 BLE Vault：新增敏感键与 ble_materials 路径 0 泄漏，保留脱敏统计', () => {
  const redactor = createRedactor('salt-issue57-vault');
  const authData = 'AUTH_LEAK_' + 'B2fHh4YWJsZS1hdXRoLWRhdGE=';
  const digest = 'deadbeef'.repeat(8);
  const verifyCode = 'verify_' + 'B2fHh4YWJsZS1hdXRoLWRhdGE=';
  const payloadJson = JSON.stringify({ authDataList: [authData], verifyCode });
  const bleVault = 'vault_secret_' + 'B2fHh4YWJsZS1hdXRoLWRhdGE=';
  const vaultHash = 'ab12cd34'.repeat(8);
  const line = `diag: {"authDataList":["${authData}"],"consumedDigests":["${digest}"],"verifyCode":"${verifyCode}","payloadJson":${JSON.stringify(payloadJson)},"bleVault":"${bleVault}"} path=/data/user/0/com.logiconsole.xpcarinfo/files/ble_materials/${vaultHash}.bin action=hydrate ok=1 remaining=37`;
  const out = redactor.text(line);
  for (const secret of [authData, digest, verifyCode, payloadJson, bleVault, vaultHash]) {
    assert.ok(!out.includes(secret), `leaked ${secret.slice(0, 12)}: ${out}`);
  }
  assert.ok(out.includes('ble_materials/<redacted>.bin'), out);
  assert.ok(out.includes('action=hydrate'), out);
  assert.ok(out.includes('ok=1'), out);
  assert.ok(out.includes('remaining=37'), out);

  // App 侧 diag redactor 的路径预擦与 protocol 口径一致（相对/绝对路径都擦）。
  const diagOut = diagRedactor.text(
    `blevault path=ble_materials/${vaultHash}.bin abs=/files/ble_materials/${vaultHash}.bin`,
  );
  assert.ok(!diagOut.includes(vaultHash), diagOut);
  assert.equal(
    diagOut.split('ble_materials/<redacted>.bin').length - 1,
    2,
    diagOut,
  );

  // P2-2：与 LogScrubber.kt 同步，含 `_` / `-` 的新旧文件名形态也必须完全脱敏。
  const legacyName = `${vaultHash}_2-a.bin`;
  const newName = `${vaultHash}-b_3.bin`;
  const legacyLine = `path=/files/ble_materials/${legacyName} abs=ble_materials/${newName}`;
  const protocolOut = redactor.text(legacyLine);
  const appOut = diagRedactor.text(legacyLine);
  for (const out of [protocolOut, appOut]) {
    assert.ok(!out.includes(vaultHash), out);
    assert.ok(!out.includes('_2-a'), out);
    assert.ok(!out.includes('-b_3'), out);
    assert.equal(out.split('ble_materials/<redacted>.bin').length - 1, 2, out);
  }
});
