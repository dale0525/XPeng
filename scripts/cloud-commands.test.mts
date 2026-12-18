/**
 * 云端指令定义（`commands.ts`）的载荷契约。
 *
 * id 规范（W4/W5/W6 共用，不得漂移）：
 * - 除霜：`hvac.defrostFront.on|off`、`hvac.defrostRear.on|off`（生成器 `defrostCommand`）；
 * - 后视镜：`mirror.heatOn`、`mirror.heatOff`；
 * - 方向盘：`steering.heatOn`、`steering.heatOff`；
 * - 座椅：`seat.<driver|passenger|leftRear|rightRear>.<heat|vent>`（生成器 `seatCommand`，档位动态）；
 * - 尾门：`trunk.open` / `trunk.close`（真实云端载荷）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMANDS,
  defrostCommand,
  seatCommand,
  type CommandDef,
} from '../packages/protocol/src/commands.ts';

const byId = new Map(COMMANDS.map((c) => [c.id, c]));
const get = (id: string): CommandDef => {
  const def = byId.get(id);
  assert.ok(def, `COMMANDS 缺少 ${id}`);
  return def;
};

test('既有指令 id 与默认载荷保持不变（除 trunk 占位改造）', () => {
  const expected: Record<string, { serviceType: number; msgContent: Record<string, unknown>; confirmField?: string }> = {
    'shade.open': { serviceType: 12, msgContent: { cmd_type: 4, cmd_value: 1 }, confirmField: 'instant.window.sky_sun_shade_position' },
    'shade.close': { serviceType: 12, msgContent: { cmd_type: 4, cmd_value: 0 }, confirmField: 'instant.window.sky_sun_shade_position' },
    'window.down': { serviceType: 12, msgContent: { cmd_type: 1, cmd_value: 2 }, confirmField: 'instant.window.front_left_window_position' },
    'window.up': { serviceType: 12, msgContent: { cmd_type: 1, cmd_value: 1 }, confirmField: 'instant.window.front_left_window_position' },
    'door.unlock': { serviceType: 9, msgContent: { cmd_type: 0 }, confirmField: 'instant.door.driver_door_lock_st' },
    'door.lock': { serviceType: 9, msgContent: { cmd_type: 1 }, confirmField: 'instant.door.driver_door_lock_st' },
    'temp.park': { serviceType: 9, msgContent: { cmd_type: 3 } },
    'hvac.on': { serviceType: 3, msgContent: { cmd_type: 1, cmd_value: 1 }, confirmField: 'instant.hvac.hvac_on' },
    'hvac.off': { serviceType: 3, msgContent: { cmd_type: 1, cmd_value: 0 }, confirmField: 'instant.hvac.hvac_on' },
    'hvac.quickCool': { serviceType: 3, msgContent: { cmd_type: 6, cmd_value: 1 }, confirmField: 'instant.hvac.hvac_quick_cool_mode' },
    'hvac.quickWarm': { serviceType: 3, msgContent: { cmd_type: 8, cmd_value: 1 }, confirmField: 'instant.hvac.hvac_quick_warm_mode' },
    'hvac.highTemp': { serviceType: 3, msgContent: { cmd_type: 9, cmd_value: 1 }, confirmField: 'instant.hvac.hvac_high_temp_mode' },
    'light.flash': { serviceType: 5, msgContent: { cmd_type: 1, cmd_value: 1 }, confirmField: 'dipped_headlight_status' },
    'light.horn': { serviceType: 6, msgContent: { cmd_type: 1, cmd_value: 1 } },
    'sentinel.on': { serviceType: 8, msgContent: { action: 2, settings: [{ code: 'SENTINEL_MODE_VIDEO', value: 1 }] }, confirmField: 'instant.ext.soldier_camera_status' },
    'sentinel.off': { serviceType: 8, msgContent: { action: 2, settings: [{ code: 'SENTINEL_MODE_VIDEO', value: 0 }] }, confirmField: 'instant.ext.soldier_camera_status' },
  };
  for (const [id, want] of Object.entries(expected)) {
    const def = get(id);
    assert.equal(def.serviceType, want.serviceType, `${id}.serviceType`);
    assert.deepEqual(def.msgContent, want.msgContent, `${id}.msgContent`);
    assert.equal(def.confirmField, want.confirmField, `${id}.confirmField`);
  }
});

test('尾门改为真实云端载荷：st=9 ct=2 cv=1/3，确认字段 trunk_ajar_st', () => {
  const open = get('trunk.open');
  assert.equal(open.serviceType, 9);
  assert.deepEqual(open.msgContent, { cmd_type: 2, cmd_value: 1 });
  assert.equal(open.confirmField, 'instant.door.trunk_ajar_st');
  const close = get('trunk.close');
  assert.equal(close.serviceType, 9);
  assert.deepEqual(close.msgContent, { cmd_type: 2, cmd_value: 3 });
  assert.equal(close.confirmField, 'instant.door.trunk_ajar_st');
});

test('前/后除霜：on/off 静态条目 id 固定，载荷 st=3 ct=4/14 cv=1/0', () => {
  const cases: [string, number, number][] = [
    ['hvac.defrostFront.on', 4, 1],
    ['hvac.defrostFront.off', 4, 0],
    ['hvac.defrostRear.on', 14, 1],
    ['hvac.defrostRear.off', 14, 0],
  ];
  for (const [id, cmdType, cmdValue] of cases) {
    const def = get(id);
    assert.equal(def.serviceType, 3, `${id}.serviceType`);
    assert.deepEqual(def.msgContent, { cmd_type: cmdType, cmd_value: cmdValue }, `${id}.msgContent`);
    assert.equal(def.confirmField, 'instant.hvac.hvac_defrost', `${id}.confirmField`);
    assert.equal(def.group, 'hvac');
  }
  // 生成器与静态条目完全一致。
  for (const which of ['front', 'rear'] as const) {
    for (const on of [true, false]) {
      const generated = defrostCommand(which, on);
      const id = `hvac.defrost${which === 'front' ? 'Front' : 'Rear'}.${on ? 'on' : 'off'}`;
      assert.equal(generated.id, id);
      assert.deepEqual(generated, get(id));
    }
  }
});

test('后视镜加热：st=3 ct=15 cv=1/0，无 confirmField', () => {
  const on = get('mirror.heatOn');
  assert.equal(on.serviceType, 3);
  assert.deepEqual(on.msgContent, { cmd_type: 15, cmd_value: 1 });
  assert.equal(on.confirmField, undefined);
  const off = get('mirror.heatOff');
  assert.equal(off.serviceType, 3);
  assert.deepEqual(off.msgContent, { cmd_type: 15, cmd_value: 0 });
  assert.equal(off.confirmField, undefined);
});

test('方向盘加热：st=31 ct=1 cv=1/0，无 confirmField', () => {
  const on = get('steering.heatOn');
  assert.equal(on.serviceType, 31);
  assert.deepEqual(on.msgContent, { cmd_type: 1, cmd_value: 1 });
  assert.equal(on.confirmField, undefined);
  const off = get('steering.heatOff');
  assert.equal(off.serviceType, 31);
  assert.deepEqual(off.msgContent, { cmd_type: 1, cmd_value: 0 });
  assert.equal(off.confirmField, undefined);
});

test('座椅生成器：st=30，加热 cmd_value=1、通风=2，携带 mode 与座区 cmd_type', () => {
  const zones = [
    ['driver', 'driver'],
    ['passenger', 'passenger'],
    ['leftRear', 'left_rear'],
    ['rightRear', 'right_rear'],
  ] as const;
  for (const [zone, field] of zones) {
    for (const kind of ['heat', 'vent'] as const) {
      for (const mode of [0, 1, 2, 3] as const) {
        const def = seatCommand(zone, kind, mode, 7);
        assert.equal(def.id, `seat.${zone}.${kind}`);
        assert.equal(def.group, 'hvac');
        assert.equal(def.serviceType, 30);
        assert.deepEqual(def.msgContent, {
          cmd_type: 7,
          cmd_value: kind === 'heat' ? 1 : 2,
          mode,
        });
        assert.equal(
          def.confirmField,
          `instant.seat.${field}_seat_${kind === 'heat' ? 'heat' : 'ventilation'}`,
        );
        assert.ok(def.label.length > 0);
      }
    }
  }
});

test('座椅生成器：座区 cmd_type 可由 FC 的 2 覆盖', () => {
  const def = seatCommand('passenger', 'heat', 2, 2);
  assert.deepEqual(def.msgContent, { cmd_type: 2, cmd_value: 1, mode: 2 });
  assert.equal(def.id, 'seat.passenger.heat');
});

test('COMMANDS 中无 serviceType=0 的 BLE-only 占位条目', () => {
  assert.ok(COMMANDS.every((c) => c.serviceType !== 0), '仍有 serviceType=0 的占位命令');
});
