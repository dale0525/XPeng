/**
 * WP0 契约单测：车型归一 + 实验开关门禁 + 默认关存储语义 + store 记录桩。
 *
 * 锁定：
 * - `toKeyTypeCode` 把车端 carTypeCode（D55/E28A/E38/F30/H93/D22）归一成配置键，
 *   命中配置键原样返回，未命中返回 trim 后原值；
 * - `experimentalRangingVisible` 精确命中 `{EF,EA,FA,HA}`（排除 DF/DG 与全部非二代）；
 * - `experimentalV3Visible` 命中全部 14 款三代（含 DS/GB），其余 false；
 * - `v3ControlSupported` 只对三代且不在 `NO_V3_CONTROL_CODES`（DS/GB）时为 true；
 * - `parseExpEnabled` 默认关语义：只有字面量 `'1'` 为开；
 * - `expRangingKey`/`expV3Key` 按 vin 分桶、空 vin 退基础键；
 * - store 三个记录桩存在且调用为 no-op。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLE_KEY_CONFIGS,
  CAR_TYPE_TO_KEY,
  NO_V3_CONTROL_CODES,
  experimentalRangingVisible,
  experimentalV3Visible,
  toKeyTypeCode,
  v3ControlSupported,
} from '../packages/protocol/src/vehicle-capability.ts';
import {
  StorageKey,
  expRangingKey,
  expV3Key,
  parseExpEnabled,
} from '../apps/mobile/src/core/storage-keys.ts';
import {
  recordRangingSummary,
  recordV3CloudKeySurvey,
  recordV3LinkSurvey,
} from '../apps/mobile/src/core/health-snapshot-store.ts';

const V3_CODES = [
  'DP', 'DS', 'EE', 'EH', 'FC', 'FE', 'FF', 'FH', 'FJ', 'FK', 'GA', 'GB', 'HE', 'HR',
];
const RANGING_CODES = ['EF', 'EA', 'FA', 'HA'];
const CAR_TYPE_CODES: Array<[string, string]> = [
  ['D55', 'DF'],
  ['D22', 'DG'],
  ['E28A', 'EF'],
  ['E38', 'EA'],
  ['F30', 'FA'],
  ['H93', 'HA'],
];
/** 官方随包 25 份 `VehicleAbilityConfig.json` 的 `carTypeCode → 配置键` 转录（D21 由 DB/DC/DE 共用）。 */
const OFFICIAL_CAR_TYPE_PAIRS: Array<[string, string]> = [
  ['D21', 'DB'],
  ['D21', 'DC'],
  ['D21', 'DE'],
  ['D55', 'DF'],
  ['D22', 'DG'],
  ['D01', 'DM'],
  ['D01A', 'DP'],
  ['D03', 'DS'],
  ['E38', 'EA'],
  ['E28', 'ED'],
  ['E38B', 'EE'],
  ['E28A', 'EF'],
  ['E29', 'EH'],
  ['F30', 'FA'],
  ['F57', 'FC'],
  ['F01', 'FE'],
  ['F30B', 'FF'],
  ['F01S', 'FH'],
  ['F57A', 'FJ'],
  ['F30BS', 'FK'],
  ['G01ES', 'GA'],
  ['G02', 'GB'],
  ['H93', 'HA'],
  ['H93AE', 'HE'],
  ['H93AS', 'HR'],
];

test('toKeyTypeCode：全量 carTypeCode 归一成配置键，配置键原样往返', () => {
  for (const [carTypeCode, typeCode] of CAR_TYPE_CODES) {
    assert.equal(toKeyTypeCode(carTypeCode), typeCode, `${carTypeCode} → ${typeCode}`);
    assert.equal(toKeyTypeCode(typeCode), typeCode, `${typeCode} 应原样返回`);
    assert.equal(toKeyTypeCode(`  ${carTypeCode}  `), typeCode, `${carTypeCode} 应 trim 后归一`);
    assert.equal(toKeyTypeCode(` ${typeCode} `), typeCode, `${typeCode} 应 trim 后原样返回`);
  }
  // 指定实测值。
  assert.equal(toKeyTypeCode('D55'), 'DF');
  assert.equal(toKeyTypeCode('E28A'), 'EF');
  assert.equal(toKeyTypeCode('DF'), 'DF');
  assert.equal(toKeyTypeCode('EF'), 'EF');
  // 三代 carTypeCode 同样归一（否则三代开关对 carTypeCode 输入恒隐藏）。
  assert.equal(toKeyTypeCode('F57'), 'FC');
  assert.equal(toKeyTypeCode('F57A'), 'FJ');
  assert.equal(toKeyTypeCode('H93AE'), 'HE');
  assert.equal(toKeyTypeCode('G02'), 'GB');
  assert.equal(toKeyTypeCode('D01A'), 'DP');
  assert.equal(toKeyTypeCode('D03'), 'DS');
  // 未命中（含大小写不符、未知/空值）返回 trim 后原值。
  assert.equal(toKeyTypeCode('ZZ'), 'ZZ');
  assert.equal(toKeyTypeCode('  ZZ  '), 'ZZ');
  assert.equal(toKeyTypeCode('df'), 'df');
  assert.equal(toKeyTypeCode(''), '');
  assert.equal(toKeyTypeCode('   '), '');
  assert.equal(toKeyTypeCode(undefined as unknown as string), '');
});

test('CAR_TYPE_TO_KEY：23 个 distinct carTypeCode 覆盖官方 25 份配置，归一后 bleKeyVersion 一致', () => {
  // 25 份官方配置共 23 个不同 carTypeCode（DB/DC/DE 共用 D21 合并为一条）。
  const distinctCarTypeCodes = new Set(OFFICIAL_CAR_TYPE_PAIRS.map(([car]) => car));
  assert.equal(OFFICIAL_CAR_TYPE_PAIRS.length, 25);
  assert.equal(distinctCarTypeCodes.size, 23);
  assert.equal(Object.keys(CAR_TYPE_TO_KEY).length, distinctCarTypeCodes.size);
  for (const key of Object.keys(CAR_TYPE_TO_KEY)) {
    assert.ok(distinctCarTypeCodes.has(key), `表内出现未转录的 carTypeCode ${key}`);
  }
  for (const value of Object.values(CAR_TYPE_TO_KEY)) {
    assert.ok(Object.prototype.hasOwnProperty.call(BLE_KEY_CONFIGS, value), `表值 ${value} 不是配置键`);
  }
  for (const [carTypeCode, configKey] of OFFICIAL_CAR_TYPE_PAIRS) {
    const normalized = toKeyTypeCode(carTypeCode);
    assert.ok(
      Object.prototype.hasOwnProperty.call(BLE_KEY_CONFIGS, normalized),
      `${carTypeCode} 未归一为配置键（得到 ${normalized}）`,
    );
    // D21 由 DB/DC/DE 共用（均为 bleKeyVersion 0）；其余逐一精确相等。
    if (carTypeCode !== 'D21') {
      assert.equal(normalized, configKey, `${carTypeCode} 应归一为 ${configKey}`);
    }
    assert.equal(
      BLE_KEY_CONFIGS[normalized].bleKeyVersion,
      BLE_KEY_CONFIGS[configKey].bleKeyVersion,
      `${carTypeCode}（${configKey}）归一后 bleKeyVersion 必须一致`,
    );
  }
  // 三代 14 款的 carTypeCode 均能归一为三代配置键。
  const v3Pairs = OFFICIAL_CAR_TYPE_PAIRS.filter(([, key]) => BLE_KEY_CONFIGS[key].bleKeyVersion === 3);
  assert.equal(v3Pairs.length, 14);
  for (const [carTypeCode] of v3Pairs) {
    assert.equal(experimentalV3Visible(carTypeCode), true, `${carTypeCode} 应显示三代实验开关`);
  }
});

test('experimentalRangingVisible：仅 EF/EA/FA/HA 为 true（含其 carTypeCode 输入）', () => {
  for (const code of RANGING_CODES) {
    assert.equal(experimentalRangingVisible(code), true, `${code} 应可见`);
  }
  for (const [carTypeCode, typeCode] of CAR_TYPE_CODES) {
    assert.equal(
      experimentalRangingVisible(carTypeCode),
      RANGING_CODES.includes(typeCode),
      `${carTypeCode} 应与 ${typeCode} 同源`,
    );
  }
  // 三代 carTypeCode 不得误入测距开关。
  for (const carTypeCode of ['F57', 'F57A', 'G02', 'D03', 'H93AE', 'D01A']) {
    assert.equal(experimentalRangingVisible(carTypeCode), false, `${carTypeCode} 应隐藏测距开关`);
  }
  const hidden = [
    'DF', 'DG', // 二代但已开放自动解闭锁（P5/G3i）
    'DB', 'DC', 'DE', 'DM', // 老 G3 / 老款 M03
    'ED', // 老款 P7
    ...V3_CODES,
    'DJ', 'ZZ', '', '   ',
  ];
  for (const code of hidden) {
    assert.equal(experimentalRangingVisible(code), false, `${JSON.stringify(code)} 应隐藏`);
  }
});

test('experimentalV3Visible：14 款三代为 true（含 DS/GB），其余 false', () => {
  assert.equal(V3_CODES.length, 14);
  for (const code of V3_CODES) {
    assert.equal(BLE_KEY_CONFIGS[code]?.bleKeyVersion, 3, `${code} 应在三代配置内`);
    assert.equal(experimentalV3Visible(code), true, `${code} 应可见`);
  }
  assert.equal(experimentalV3Visible('DS'), true);
  assert.equal(experimentalV3Visible('GB'), true);
  const hidden = [
    'DF', 'DG', 'EF', 'EA', 'FA', 'HA', // 二代
    'DB', 'DC', 'DE', 'DM', // 老 G3 / 老款 M03
    'ED', // 老款 P7
    'DJ', 'ZZ', '', '   ',
  ];
  for (const code of hidden) {
    assert.equal(experimentalV3Visible(code), false, `${JSON.stringify(code)} 应隐藏`);
  }
  // carTypeCode 输入经归一后同源：二代的 carTypeCode 仍隐藏，三代 carTypeCode 可见。
  for (const [carTypeCode, typeCode] of CAR_TYPE_CODES) {
    assert.equal(experimentalV3Visible(carTypeCode), experimentalV3Visible(typeCode), carTypeCode);
  }
  assert.equal(experimentalV3Visible('F57'), true);
  assert.equal(experimentalV3Visible('G02'), true);
  assert.equal(experimentalV3Visible('D55'), false);
});

test('v3ControlSupported / NO_V3_CONTROL_CODES：DS、GB 仅只读取证，其余三代可车控', () => {
  assert.deepEqual([...NO_V3_CONTROL_CODES].sort(), ['DS', 'GB']);
  for (const code of NO_V3_CONTROL_CODES) {
    assert.equal(BLE_KEY_CONFIGS[code]?.bleKeyVersion, 3, `${code} 必须是三代代号`);
    assert.equal(experimentalV3Visible(code), true, `${code} 仍应显示三代实验开关`);
    assert.equal(v3ControlSupported(code), false, `${code} 不得发车控`);
  }
  for (const code of V3_CODES.filter((c) => !NO_V3_CONTROL_CODES.includes(c))) {
    assert.equal(v3ControlSupported(code), true, `${code} 应允许车控`);
  }
  // 非三代（含二代 / 未收录 / 空串）恒 false。
  for (const code of ['DF', 'DG', 'EF', 'EA', 'FA', 'HA', 'ED', 'DM', 'DB', 'DJ', 'ZZ', '', 'D55', 'E28A']) {
    assert.equal(v3ControlSupported(code), false, `${JSON.stringify(code)} 不得判为三代可车控`);
  }
  // carTypeCode 输入同源：G02(G9L/GB)、D03(L03/DS) 无车控；F57(P7+/FC) 可车控。
  assert.equal(v3ControlSupported('G02'), false);
  assert.equal(v3ControlSupported('D03'), false);
  assert.equal(v3ControlSupported('F57'), true);
  assert.equal(v3ControlSupported('H93AE'), true);
});

test('parseExpEnabled：默认关，只有字面量 "1" 是开', () => {
  assert.equal(parseExpEnabled('1'), true);
  for (const raw of ['0', '', ' ', 'true', 'on', ' 1 ', '1 ', '01', null, undefined]) {
    assert.equal(parseExpEnabled(raw), false, `${JSON.stringify(raw)} 必须为 false`);
  }
});

test('expRangingKey / expV3Key：按 vin 分桶，空 vin 退基础键', () => {
  assert.equal(StorageKey.expRanging, 'ui.expRanging');
  assert.equal(StorageKey.expV3, 'ui.expV3');
  assert.equal(expRangingKey('TESTVIN0000000001'), 'ui.expRanging.TESTVIN0000000001');
  assert.equal(expRangingKey('  LSV  '), 'ui.expRanging.LSV');
  assert.equal(expRangingKey(''), 'ui.expRanging');
  assert.equal(expRangingKey(null), 'ui.expRanging');
  assert.equal(expRangingKey(undefined), 'ui.expRanging');
  assert.equal(expV3Key('TESTVIN0000000001'), 'ui.expV3.TESTVIN0000000001');
  assert.equal(expV3Key('  LSV  '), 'ui.expV3.LSV');
  assert.equal(expV3Key(''), 'ui.expV3');
  assert.equal(expV3Key(null), 'ui.expV3');
  assert.equal(expV3Key(undefined), 'ui.expV3');
  // 两套开关互不串键。
  assert.notEqual(expRangingKey('VIN'), expV3Key('VIN'));
});

test('store 记录桩：三个导出存在且调用为 no-op（WP-D 后续实装）', () => {
  assert.equal(typeof recordRangingSummary, 'function');
  assert.equal(typeof recordV3CloudKeySurvey, 'function');
  assert.equal(typeof recordV3LinkSurvey, 'function');
  assert.doesNotThrow(() => {
    recordRangingSummary('TESTVIN0000000001', {
      at: 1,
      win: 10,
      n: 8,
      miss: 2,
      hist: [0, 0, 1, 2, 3, 2, 0, 0],
      p50: -72,
      p90: -65,
      trend: 1,
      nearHits: 3,
      farHits: 2,
    });
    recordV3CloudKeySurvey('TESTVIN0000000001', {
      at: 1,
      steps: [{ api: 'getKeyInfoList', status: 'ok', code: 0, keyIdLen: 16, keyIdHash: '00000000', count: 3 }],
      keyIdHit: true,
      authDataCount: 3,
    });
    recordV3LinkSurvey('TESTVIN0000000001', {
      at: 1,
      found: true,
      mtu: 247,
      cccd: 'indication',
      services: [{ uuid: '0000ed28-0000-0000-0000-000000000000', chars: [{ uuid: '0000ed28-0001', props: ['WRITE'] }] }],
      phases: [{ stage: 'auth0', status: 'ok', code: 0 }],
      elapsedMs: 1200,
    });
  });
});
