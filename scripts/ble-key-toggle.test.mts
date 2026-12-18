/**
 * 「本车蓝牙数字钥匙」总开关的纯裁决（`effectiveBleEnabled`）。
 *
 * 判据全部集中在 `ble-v2-context.ts`（纯函数，Node 可直接 import）。这里覆盖
 * tier × 存储原始值全组合，并钉住两条硬契约：
 * - `unsupported` 车型恒 false，且根本不看存储；
 * - 只有字面量 `'0'` 是关；未存过/`'1'`/空串/读失败都取缺省「开」（P5 零回归）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  effectiveBleEnabled,
  resolveBleKeyEnabled,
  setBleKeyEnabledFlag,
} from '../packages/protocol/src/ble-v2-context.ts';
import { bleKeyEnabledKey, StorageKey } from '../apps/mobile/src/core/storage-keys.ts';

const SUPPORTED = ['DF', 'DG', 'EF', 'EA', 'FA', 'HA'];
const UNSUPPORTED = ['FE', 'DB', 'DM', '', 'ZZ', '  '];
const STORED: Array<string | null | undefined> = [null, undefined, '', '0', '1'];

test('6 款二代：仅存储值 "0" 关闭，其余（含未存过/空串）取缺省开', () => {
  for (const code of SUPPORTED) {
    for (const stored of STORED) {
      const expected = stored !== '0';
      assert.equal(
        resolveBleKeyEnabled(code, stored),
        expected,
        `${code} stored=${JSON.stringify(stored)} 期望 ${expected}`,
      );
    }
  }
});

test('unsupported 车型恒 false，且与存储值无关', () => {
  for (const code of UNSUPPORTED) {
    for (const stored of STORED) {
      assert.equal(
        resolveBleKeyEnabled(code, stored),
        false,
        `${JSON.stringify(code)} stored=${JSON.stringify(stored)} 必须恒 false`,
      );
    }
  }
});

test('effectiveBleEnabled：模块门读到当前车的存储原始值', () => {
  // 无键（null）→ 开
  setBleKeyEnabledFlag(null);
  assert.equal(effectiveBleEnabled({ vehicleTypeCode: 'DF' }), true);
  // '1' → 开
  setBleKeyEnabledFlag('1');
  assert.equal(effectiveBleEnabled({ vehicleTypeCode: 'DG' }), true);
  // '0' → 关
  setBleKeyEnabledFlag('0');
  assert.equal(effectiveBleEnabled({ vehicleTypeCode: 'DF' }), false);
  assert.equal(effectiveBleEnabled({ vehicleTypeCode: 'FA' }), false);
  // 空串 → 缺省开
  setBleKeyEnabledFlag('');
  assert.equal(effectiveBleEnabled({ vehicleTypeCode: 'EF' }), true);
  // 读失败（归一为 null）→ 缺省开
  setBleKeyEnabledFlag(undefined);
  assert.equal(effectiveBleEnabled({ vehicleTypeCode: 'EA' }), true);
  // unsupported：即使存储写 '1' 也恒 false
  setBleKeyEnabledFlag('1');
  assert.equal(effectiveBleEnabled({ vehicleTypeCode: 'FE' }), false);
  assert.equal(effectiveBleEnabled({ vehicleTypeCode: 'DB' }), false);
  // 复位，避免污染同进程其它用例
  setBleKeyEnabledFlag(null);
});

test('按车分桶的存储键：带 vin 分桶、空 vin 退回基础键', () => {
  assert.equal(StorageKey.bleKeyEnabled, 'ui.bleKeyEnabled');
  assert.equal(bleKeyEnabledKey('LSVAB123456789012'), 'ui.bleKeyEnabled.LSVAB123456789012');
  assert.equal(bleKeyEnabledKey('  LSV  '), 'ui.bleKeyEnabled.LSV');
  assert.equal(bleKeyEnabledKey(''), 'ui.bleKeyEnabled');
  assert.equal(bleKeyEnabledKey(null), 'ui.bleKeyEnabled');
  assert.equal(bleKeyEnabledKey(undefined), 'ui.bleKeyEnabled');
});
