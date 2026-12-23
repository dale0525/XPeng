import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLE_CAPABILITIES,
  LEGACY_HARDWARE_CODES,
  DEBUG_TYPE_CODES,
  PROXIMITY_TYPE_CODES,
  SUMMON_TYPE_CODES,
  bleTier,
  unsupportedReason,
  bleV2Supported,
  isLegacyMonaUnsupported,
  bleFindCarViaBle,
  proximityAutoUnlockSupported,
  straightSummonSupported,
  bleTrunkSupported,
  capabilityOf,
  BLE_KEY_CONFIGS,
  bleKeyConfigOf,
  type BleCapability,
  type BleKeyConfig,
} from '../packages/protocol/src/vehicle-capability.ts';
import { readFileSync } from 'node:fs';

const SIX = ['DF', 'DG', 'EF', 'EA', 'FA', 'HA'] as const;

// ── 1. 6 款逐字段 ──

test('能力表只有这 6 款二代车型', () => {
  assert.deepEqual(Object.keys(BLE_CAPABILITIES).sort(), [...SIX].sort());
});

test('6 款公共字段：bleKeyVersion=2、bleKey/carControl 均 true、bleMtu 均 160', () => {
  for (const code of SIX) {
    const cap = BLE_CAPABILITIES[code];
    assert.ok(cap, `${code} 应在表内`);
    assert.equal(cap.typeCode, code);
    assert.equal(cap.bleKeyVersion, 2, `${code}.bleKeyVersion`);
    assert.equal(cap.isSupportBleKey, true, `${code}.isSupportBleKey`);
    assert.equal(cap.isSupportCarControl, true, `${code}.isSupportCarControl`);
    assert.equal(cap.bleMtu, 160, `${code}.bleMtu`);
  }
});

test('车名与 carTypeCode 逐款对齐官方能力表', () => {
  const expected: Record<string, { name: string; carTypeCode: string }> = {
    DF: { name: 'P5', carTypeCode: 'D55' },
    DG: { name: 'G3i', carTypeCode: 'D22' },
    EF: { name: 'P7i', carTypeCode: 'E28A' },
    EA: { name: 'G9', carTypeCode: 'E38' },
    FA: { name: 'G6', carTypeCode: 'F30' },
    HA: { name: '老款 X9', carTypeCode: 'H93' },
  };
  for (const code of SIX) {
    assert.equal(BLE_CAPABILITIES[code].name, expected[code].name, `${code}.name`);
    assert.equal(BLE_CAPABILITIES[code].carTypeCode, expected[code].carTypeCode, `${code}.carTypeCode`);
  }
});

test('isSupportBleFindCar：DF/DG 为 false，其余 4 款为 true', () => {
  assert.equal(BLE_CAPABILITIES.DF.isSupportBleFindCar, false);
  assert.equal(BLE_CAPABILITIES.DG.isSupportBleFindCar, false);
  for (const code of ['EF', 'EA', 'FA', 'HA'] as const) {
    assert.equal(BLE_CAPABILITIES[code].isSupportBleFindCar, true, `${code}.isSupportBleFindCar`);
  }
});

test('isSupportMqttTrunk：仅 DF 为 false', () => {
  assert.equal(BLE_CAPABILITIES.DF.isSupportMqttTrunk, false);
  for (const code of ['DG', 'EF', 'EA', 'FA', 'HA'] as const) {
    assert.equal(BLE_CAPABILITIES[code].isSupportMqttTrunk, true, `${code}.isSupportMqttTrunk`);
  }
});

test('polling V1/V2/V3：DF/DG 为 T/F/F，其余 4 款为 F/T/F', () => {
  const expectPolling = (cap: BleCapability, v1: boolean, v2: boolean, v3: boolean) => {
    assert.equal(cap.isSupportPollingV1, v1, `${cap.typeCode}.V1`);
    assert.equal(cap.isSupportPollingV2, v2, `${cap.typeCode}.V2`);
    assert.equal(cap.isSupportPollingV3, v3, `${cap.typeCode}.V3`);
  };
  expectPolling(BLE_CAPABILITIES.DF, true, false, false);
  expectPolling(BLE_CAPABILITIES.DG, true, false, false);
  for (const code of ['EF', 'EA', 'FA', 'HA'] as const) {
    expectPolling(BLE_CAPABILITIES[code], false, true, false);
  }
});

// ── 2. bleTier ──

test('bleTier：DF 为 verified，其余 5 款为 theoretical', () => {
  assert.equal(bleTier('DF'), 'verified');
  for (const code of ['DG', 'EF', 'EA', 'FA', 'HA'] as const) {
    assert.equal(bleTier(code), 'theoretical', `${code}`);
  }
});

test('bleTier：三代车型、老款 P7、老 G3、老款 M03 一律 unsupported', () => {
  for (const code of [
    'EE', 'FC', 'FE', 'FF', 'EH', 'FJ', 'GA', 'GB', 'HE', 'HR', 'DP', 'DS', // 三代
    'ED', // 老款 P7（bleKeyVersion=1）
    'DB', 'DC', 'DE', // 老 G3
    'DM', // 老款 M03
  ]) {
    assert.equal(bleTier(code), 'unsupported', `${code}`);
  }
});

test('bleTier：表外未收录（ZZ/空串）为 unsupported', () => {
  assert.equal(bleTier('ZZ'), 'unsupported');
  assert.equal(bleTier(''), 'unsupported');
});

// ── 3. unsupportedReason ──

test('unsupportedReason：老硬件（bleKeyVersion=0）→ legacy-hardware', () => {
  for (const code of ['DB', 'DC', 'DE', 'DM']) {
    assert.equal(unsupportedReason(code), 'legacy-hardware', `${code}`);
  }
  // 常量本身也只含这 4 个。
  assert.deepEqual([...LEGACY_HARDWARE_CODES].sort(), ['DB', 'DC', 'DE', 'DM']);
});

test('unsupportedReason：在册的另一代车型 → other-generation', () => {
  for (const code of ['EE', 'ED', 'DS']) {
    assert.equal(unsupportedReason(code), 'other-generation', `${code}`);
  }
});

test('unsupportedReason：表外未收录 → unlisted', () => {
  assert.equal(unsupportedReason('ZZ'), 'unlisted');
  assert.equal(unsupportedReason(''), 'unlisted');
});

test('unsupportedReason：受支持车型 → null', () => {
  assert.equal(unsupportedReason('DF'), null);
  assert.equal(unsupportedReason('DG'), null);
  for (const code of SIX) assert.equal(unsupportedReason(code), null, `${code}`);
});

// ── 4. 5 条派生函数逐条断言 ──

test('bleV2Supported：6 款 true，其它 false', () => {
  for (const code of SIX) assert.equal(bleV2Supported(code), true, `${code}`);
  assert.equal(bleV2Supported('DB'), false);
  assert.equal(bleV2Supported('EE'), false);
  assert.equal(bleV2Supported(''), false);
});

test('isLegacyMonaUnsupported：仅 DM 为 true，其余车型/空值一律 false', () => {
  assert.equal(isLegacyMonaUnsupported('DM'), true);
  assert.equal(isLegacyMonaUnsupported(' DM '), true);
  assert.equal(isLegacyMonaUnsupported('D01'), false);
  for (const code of ['DP', 'D01A', 'P5', 'P7', 'G6', 'G9', 'X9', 'DF', 'DB', '']) {
    assert.equal(isLegacyMonaUnsupported(code), false, `${code} 不应命中老款 M03 止损提示`);
  }
  assert.equal(isLegacyMonaUnsupported(undefined), false);
  assert.equal(isLegacyMonaUnsupported(null), false);
});

test('bleFindCarViaBle：DF/DG=false，EF/EA/FA/HA=true，表外 false', () => {
  assert.equal(bleFindCarViaBle('DF'), false);
  assert.equal(bleFindCarViaBle('DG'), false);
  for (const code of ['EF', 'EA', 'FA', 'HA'] as const) {
    assert.equal(bleFindCarViaBle(code), true, `${code}`);
  }
  assert.equal(bleFindCarViaBle('DB'), false);
});

test('proximityAutoUnlockSupported：DF/DG=true，EF/EA/FA/HA=false', () => {
  assert.equal(proximityAutoUnlockSupported('DF'), true);
  assert.equal(proximityAutoUnlockSupported('DG'), true);
  for (const code of ['EF', 'EA', 'FA', 'HA'] as const) {
    assert.equal(proximityAutoUnlockSupported(code), false, `${code}`);
  }
  assert.equal(proximityAutoUnlockSupported('DB'), false);
});

test('straightSummonSupported：仅 DF=true，其余全 false', () => {
  assert.equal(straightSummonSupported('DF'), true);
  for (const code of ['DG', 'EF', 'EA', 'FA', 'HA'] as const) {
    assert.equal(straightSummonSupported(code), false, `${code}`);
  }
  assert.equal(straightSummonSupported('DB'), false);
});

test('bleTrunkSupported：6 款全 true，DB=false', () => {
  for (const code of SIX) assert.equal(bleTrunkSupported(code), true, `${code}`);
  assert.equal(bleTrunkSupported('DB'), false);
});

// ── 4b. 语义解耦反证：安全门禁必须读显式白名单，不得读无关能力位 ──

const SOURCE = readFileSync(
  new URL('../packages/protocol/src/vehicle-capability.ts', import.meta.url),
  'utf8',
);

function functionBody(name: string): string {
  const start = SOURCE.indexOf(`export function ${name}(`);
  assert.notEqual(start, -1, `源码里找不到函数 ${name}`);
  const brace = SOURCE.indexOf('{', start);
  const end = SOURCE.indexOf('\n}', brace);
  return SOURCE.slice(brace, end + 2);
}

test('白名单常量即唯一真源：PROXIMITY=[DF,DG]、SUMMON=[DF]，均在册', () => {
  assert.deepEqual([...PROXIMITY_TYPE_CODES].sort(), ['DF', 'DG']);
  assert.deepEqual([...SUMMON_TYPE_CODES].sort(), ['DF']);
  const listed = new Set(Object.keys(BLE_CAPABILITIES));
  for (const code of [...PROXIMITY_TYPE_CODES, ...SUMMON_TYPE_CODES]) {
    assert.ok(listed.has(code), `${code} 应在 BLE_CAPABILITIES 内`);
    assert.equal(bleV2Supported(code), true, `${code} 应受支持`);
  }
});

test('耦合反证：两个安全函数的开放集与“6 款全部”的差集恰为预期', () => {
  const all = [...SIX];
  const proxOff = all.filter((c) => !PROXIMITY_TYPE_CODES.includes(c));
  const summonOff = all.filter((c) => !SUMMON_TYPE_CODES.includes(c));
  assert.deepEqual(proxOff.sort(), ['EA', 'EF', 'FA', 'HA']);
  assert.deepEqual(summonOff.sort(), ['DG', 'EA', 'EF', 'FA', 'HA']);
  // 函数返回值必须与白名单一致（逐步比对，值不漂移）。
  for (const code of all) {
    assert.equal(proximityAutoUnlockSupported(code), PROXIMITY_TYPE_CODES.includes(code), `prox ${code}`);
    assert.equal(straightSummonSupported(code), SUMMON_TYPE_CODES.includes(code), `summon ${code}`);
  }
});

test('静态反证：安全函数体内不得出现 isSupportBleFindCar / isSupportMqttTrunk', () => {
  // 若有人把这两个函数改回「读能力位巧合推导」，这两条断言必失败。
  assert.equal(/isSupportBleFindCar/.test(functionBody('proximityAutoUnlockSupported')), false,
    'proximityAutoUnlockSupported 不得读 isSupportBleFindCar');
  assert.equal(/isSupportMqttTrunk/.test(functionBody('straightSummonSupported')), false,
    'straightSummonSupported 不得读 isSupportMqttTrunk');
  assert.equal(/isSupportBleFindCar/.test(functionBody('straightSummonSupported')), false);
  assert.equal(/isSupportMqttTrunk/.test(functionBody('proximityAutoUnlockSupported')), false);
  // 函数确实读的是白名单常量。
  assert.equal(/PROXIMITY_TYPE_CODES/.test(functionBody('proximityAutoUnlockSupported')), true);
  assert.equal(/SUMMON_TYPE_CODES/.test(functionBody('straightSummonSupported')), true);
  // 尾门不支持 mqttTrunk 巧合：应走 bleV2Supported。
  assert.equal(/bleV2Supported/.test(functionBody('bleTrunkSupported')), true);
  assert.equal(/isSupportMqttTrunk/.test(functionBody('bleTrunkSupported')), false);
});

test('capabilityOf：在册返回对象，表外返回 undefined，带空格会 trim', () => {
  assert.equal(capabilityOf('DF')?.typeCode, 'DF');
  assert.equal(capabilityOf('ZZ'), undefined);
  assert.equal(capabilityOf(' DF ')?.typeCode, 'DF');
});

// ── 5. 脏入参不抛异常 + 大小写口径 ──
//
// 口径选择：**只 trim，不转大写**（大小写敏感）。
// 官方能力表的键一律大写；spec 硬性要求只说「先 trim() 后比较」，未要求大小写归一。
// 对小写 'df' 返回 unsupported（降级为「当前车型暂不受支持，车控走云端」，属安全侧），
// 反而能暴露调用方传了非法大小写，避免以后有人以为 'df' 也算支持。

test('脏入参：空白/undefined 一律按空串处理，不抛异常', () => {
  assert.doesNotThrow(() => bleTier(' ' as string));
  assert.equal(bleTier(' ' as string), 'unsupported');
  assert.equal(bleTier(undefined as unknown as string), 'unsupported');
  assert.equal(bleV2Supported(undefined as unknown as string), false);
  assert.equal(unsupportedReason(undefined as unknown as string), 'unlisted');
  assert.equal(capabilityOf(undefined as unknown as string), undefined);
});

test('前后空格按 trim 后匹配（大写 " DF " → DF → verified）', () => {
  assert.equal(bleTier(' DF '), 'verified');
  assert.equal(unsupportedReason(' DF '), null);
  assert.equal(bleV2Supported(' DF '), true);
});

test('大小写不归一：小写 "df"/" df " 视为未收录（unsupported / unlisted）', () => {
  assert.equal(bleTier('df'), 'unsupported');
  assert.equal(unsupportedReason('df'), 'unlisted');
  assert.equal(capabilityOf('df'), undefined);
  // 任务单里 " df " 是小写带空格，trim 后仍是小写 'df'，同样落未收录。
  assert.equal(bleTier(' df '), 'unsupported');
  assert.equal(unsupportedReason(' df '), 'unlisted');
});

// ── 6. 调试接缝 5 态常量 ──

test('DEBUG_TYPE_CODES 顺序即 UI 演示顺序', () => {
  assert.deepEqual([...DEBUG_TYPE_CODES], ['DF', 'DG', 'FA', 'FE', 'DB']);
});

// ── 7. 官方 25 款随包蓝牙配置表（BLE_KEY_CONFIGS / bleKeyConfigOf）──

const EXPECTED_25: Record<string, BleKeyConfig> = {
  DB: { bleKeyVersion: 0, bleMtu: -1, isSupportBleKey: false, isSupportBleFindCar: false, isSupportMqttTrunk: false },
  DC: { bleKeyVersion: 0, bleMtu: -1, isSupportBleKey: false, isSupportBleFindCar: false, isSupportMqttTrunk: false },
  DE: { bleKeyVersion: 0, bleMtu: -1, isSupportBleKey: false, isSupportBleFindCar: false, isSupportMqttTrunk: false },
  DF: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: false, isSupportMqttTrunk: false },
  DG: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: false, isSupportMqttTrunk: true },
  DM: { bleKeyVersion: 0, bleMtu: -1, isSupportBleKey: true, isSupportBleFindCar: false, isSupportMqttTrunk: true },
  DP: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  DS: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  EA: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  ED: { bleKeyVersion: 1, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: false, isSupportMqttTrunk: false },
  EE: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  EF: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  EH: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FA: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FC: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FE: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FF: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FH: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FJ: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  FK: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  GA: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  GB: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  HA: { bleKeyVersion: 2, bleMtu: 160, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  HE: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
  HR: { bleKeyVersion: 3, bleMtu: 200, isSupportBleKey: true, isSupportBleFindCar: true, isSupportMqttTrunk: true },
};

test('BLE_KEY_CONFIGS：25 款官方随包配置逐项对齐附录 A', () => {
  assert.deepEqual(Object.keys(BLE_KEY_CONFIGS).sort(), Object.keys(EXPECTED_25).sort());
  assert.equal(Object.keys(BLE_KEY_CONFIGS).length, 25);
  for (const [code, expected] of Object.entries(EXPECTED_25)) {
    assert.deepEqual(bleKeyConfigOf(code), expected, `${code} 配置不符`);
    assert.deepEqual(BLE_KEY_CONFIGS[code], expected, `${code} 表项不符`);
  }
  // 抽样断言（三代/老款/一代）。
  assert.deepEqual(bleKeyConfigOf('FE'), {
    bleKeyVersion: 3,
    bleMtu: 200,
    isSupportBleKey: true,
    isSupportBleFindCar: true,
    isSupportMqttTrunk: true,
  });
  assert.equal(bleKeyConfigOf('ED')?.bleKeyVersion, 1);
  assert.equal(bleKeyConfigOf('DB')?.bleMtu, -1);
  assert.equal(bleKeyConfigOf('DM')?.isSupportBleKey, true);
  assert.equal(bleKeyConfigOf('DM')?.bleMtu, -1);
});

test('bleKeyConfigOf：DJ / ZZ / 空串 / undefined / 小写 → undefined，带空格 trim', () => {
  assert.equal(bleKeyConfigOf('DJ'), undefined);
  assert.equal(bleKeyConfigOf('ZZ'), undefined);
  assert.equal(bleKeyConfigOf(''), undefined);
  assert.equal(bleKeyConfigOf(undefined as unknown as string), undefined);
  assert.equal(bleKeyConfigOf('df'), undefined);
  assert.equal(bleKeyConfigOf(' DF ')?.bleKeyVersion, 2);
});

test('BLE_KEY_CONFIGS 与 BLE_CAPABILITIES 6 款逐字段一致', () => {
  for (const code of SIX) {
    const cfg = bleKeyConfigOf(code);
    const cap = BLE_CAPABILITIES[code];
    assert.ok(cfg, `${code} 应在配置表内`);
    assert.equal(cfg.bleKeyVersion, cap.bleKeyVersion, `${code}.bleKeyVersion`);
    assert.equal(cfg.bleMtu, cap.bleMtu, `${code}.bleMtu`);
    assert.equal(cfg.isSupportBleKey, cap.isSupportBleKey, `${code}.isSupportBleKey`);
    assert.equal(cfg.isSupportBleFindCar, cap.isSupportBleFindCar, `${code}.isSupportBleFindCar`);
    assert.equal(cfg.isSupportMqttTrunk, cap.isSupportMqttTrunk, `${code}.isSupportMqttTrunk`);
  }
});
