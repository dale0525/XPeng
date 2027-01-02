/**
 * 手机本地事件 JS 桥单测（Issue #78 / T3b）。
 *
 * 纯 TS + fake native bridge：覆盖 6 个 phone 原生方法桥接与缺原生安全降级、
 * 权限状态映射（含 unavailable_no_permission）、事件归一化、过滤、
 * 电量阈值边沿滞回去抖、任务配置推导与按需启停。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { __setScheduleNativeForTest } from '../apps/mobile/src/core/native-schedule.ts';
import {
  BATTERY_HYSTERESIS_PERCENT,
  PHONE_EVENT_TYPES,
  checkPhonePermission,
  createBatteryEdgeDebouncer,
  derivePhoneEventListenerConfig,
  getPairedBluetoothDevices,
  getPairedBluetoothDevicesWithStatus,
  getPhonePermissionStatus,
  hasActivePhoneListeners,
  mapPhonePermissionStatus,
  matchesPhoneBluetoothTargets,
  normalizePhoneEvent,
  normalizePhoneEventListenerConfig,
  phoneEventBridge,
  shouldEmitPhoneEvent,
  startPhoneEventListener,
  stopPhoneEventListener,
  syncPhoneEventListener,
} from '../apps/mobile/src/core/phone-event-bridge.ts';

test('6 个 phone 原生方法桥接与参数/返回值透传', async () => {
  const calls: Array<{ name: string; arg?: unknown }> = [];
  const native = {
    checkPhonePermission: async (permission: string) => {
      calls.push({ name: 'checkPhonePermission', arg: permission });
      return permission === 'bluetooth';
    },
    getPhonePermissionStatus: async (permission: string) => {
      calls.push({ name: 'getPhonePermissionStatus', arg: permission });
      return { granted: false, status: 'location_disabled' };
    },
    getPairedBluetoothDevices: async () => {
      calls.push({ name: 'getPairedBluetoothDevices' });
      return [{ name: 'My Car', address: ' aa:bb ', bonded: true }];
    },
    getPairedBluetoothDevicesWithStatus: async () => {
      calls.push({ name: 'getPairedBluetoothDevicesWithStatus' });
      return { status: 'granted', devices: [{ name: 'My Car', address: 'AA:BB', bonded: true }] };
    },
    startPhoneEventListener: async (config: unknown) => {
      calls.push({ name: 'startPhoneEventListener', arg: config });
      return true;
    },
    stopPhoneEventListener: async () => {
      calls.push({ name: 'stopPhoneEventListener' });
      return true;
    },
  };
  __setScheduleNativeForTest(() => native as never);
  try {
    assert.equal(await checkPhonePermission('bluetooth'), true);
    assert.equal(await checkPhonePermission('location'), false);
    assert.deepEqual(await getPhonePermissionStatus('location'), {
      granted: false,
      status: 'location_disabled',
    });
    assert.deepEqual(await getPairedBluetoothDevices(), [
      { name: 'My Car', address: 'aa:bb', bonded: true },
    ]);
    assert.deepEqual(await getPairedBluetoothDevicesWithStatus(), {
      status: 'granted',
      devices: [{ name: 'My Car', address: 'AA:BB', bonded: true }],
    });
    assert.equal(
      await startPhoneEventListener({
        wifi: true,
        wifiSsids: [' Home '],
        charging: true,
      }),
      true,
    );
    assert.equal(await stopPhoneEventListener(), true);
    assert.equal(await phoneEventBridge.checkPhonePermission('notifications'), false);

    assert.deepEqual(calls.map((item) => item.name), [
      'checkPhonePermission',
      'checkPhonePermission',
      'getPhonePermissionStatus',
      'getPairedBluetoothDevices',
      'getPairedBluetoothDevicesWithStatus',
      'startPhoneEventListener',
      'stopPhoneEventListener',
      'checkPhonePermission',
    ]);
    assert.deepEqual(calls[5]!.arg, {
      wifi: true,
      charging: true,
      wifiSsids: ['Home'],
    });
  } finally {
    __setScheduleNativeForTest(null);
  }
});

test('缺原生模块或原生异常时 6 个方法安全降级', async () => {
  for (const resolver of [() => null, () => ({} as never)]) {
    __setScheduleNativeForTest(resolver);
    try {
      assert.equal(await checkPhonePermission('bluetooth'), false);
      assert.deepEqual(await getPhonePermissionStatus('location'), {
        granted: false,
        status: 'unsupported',
      });
      assert.deepEqual(await getPairedBluetoothDevices(), []);
      assert.deepEqual(await getPairedBluetoothDevicesWithStatus(), {
        status: 'unsupported',
        devices: [],
      });
      assert.equal(await startPhoneEventListener({ wifi: true }), false);
      assert.equal(await stopPhoneEventListener(), false);
    } finally {
      __setScheduleNativeForTest(null);
    }
  }

  const throwing = {
    checkPhonePermission: async () => {
      throw new Error('boom');
    },
    getPhonePermissionStatus: async () => {
      throw new Error('boom');
    },
    getPairedBluetoothDevices: async () => {
      throw new Error('boom');
    },
    getPairedBluetoothDevicesWithStatus: async () => {
      throw new Error('boom');
    },
    startPhoneEventListener: async () => {
      throw new Error('boom');
    },
    stopPhoneEventListener: async () => {
      throw new Error('boom');
    },
  };
  __setScheduleNativeForTest(() => throwing as never);
  try {
    assert.equal(await checkPhonePermission('location'), false);
    assert.deepEqual(await getPhonePermissionStatus('bluetooth'), {
      granted: false,
      status: 'unsupported',
    });
    assert.deepEqual(await getPairedBluetoothDevices(), []);
    assert.deepEqual(await getPairedBluetoothDevicesWithStatus(), {
      status: 'unsupported',
      devices: [],
    });
    assert.equal(await startPhoneEventListener({ charging: true }), false);
    assert.equal(await stopPhoneEventListener(), false);
  } finally {
    __setScheduleNativeForTest(null);
  }
});

test('权限状态映射包含 unavailable_no_permission 与 location_disabled', () => {
  assert.deepEqual(mapPhonePermissionStatus({ granted: true, status: 'granted' }), {
    granted: true,
    status: 'granted',
  });
  assert.deepEqual(
    mapPhonePermissionStatus({ granted: false, status: 'unavailable_no_permission' }),
    { granted: false, status: 'unavailable_no_permission' },
  );
  assert.deepEqual(mapPhonePermissionStatus({ granted: false, status: 'location_disabled' }), {
    granted: false,
    status: 'location_disabled',
  });
  assert.deepEqual(mapPhonePermissionStatus({ granted: false, status: 'weird' }), {
    granted: false,
    status: 'unsupported',
  });
  assert.deepEqual(mapPhonePermissionStatus({ granted: true }), {
    granted: true,
    status: 'granted',
  });
  assert.deepEqual(mapPhonePermissionStatus({ granted: false }), {
    granted: false,
    status: 'unavailable_no_permission',
  });
  assert.deepEqual(mapPhonePermissionStatus('unavailable_no_permission'), {
    granted: false,
    status: 'unavailable_no_permission',
  });
  assert.deepEqual(mapPhonePermissionStatus(false), {
    granted: false,
    status: 'unavailable_no_permission',
  });
  assert.deepEqual(mapPhonePermissionStatus(null), {
    granted: false,
    status: 'unsupported',
  });
});

test('事件结构归一化：白名单类型、payload 清洗与非法输入返回 null', () => {
  assert.deepEqual(
    PHONE_EVENT_TYPES,
    [
      'wifi.connected',
      'wifi.disconnected',
      'bluetooth.connected',
      'bluetooth.disconnected',
      'charging.started',
      'charging.stopped',
      'battery.below',
      'battery.above',
    ],
  );
  const wifi = normalizePhoneEvent(
    {
      eventType: ' wifi.disconnected ',
      occurredAt: 1234,
      payload: {
        ssid: ' "Home" ',
        networkTransport: 'CELLULAR',
        status: 'unavailable_no_permission',
        degraded: true,
        ignored: 'secret',
      },
    },
    9999,
  );
  assert.deepEqual(wifi, {
    schemaVersion: 'eventHistory.v1',
    source: 'phone',
    type: 'wifi.disconnected',
    occurredAt: 1234,
    payload: {
      ssid: 'Home',
      networkTransport: 'cellular',
      status: 'unavailable_no_permission',
      degraded: true,
    },
  });

  const unknownSsid = normalizePhoneEvent({
    type: 'wifi.disconnected',
    payload: { ssid: '<unknown ssid>', networkTransport: 'cellular' },
  }, 100);
  assert.deepEqual(unknownSsid?.payload, { networkTransport: 'cellular' });

  const bluetooth = normalizePhoneEvent({
    type: 'bluetooth.connected',
    payload: { deviceAddress: ' aa:bb ', deviceName: ' My Car ', extra: 1 },
  }, 100);
  assert.deepEqual(bluetooth?.payload, { deviceAddress: 'AA:BB', deviceName: 'My Car' });

  const battery = normalizePhoneEvent({
    type: 'battery.below',
    payload: { thresholdPercent: 120, batteryPercent: 18 },
  }, 100);
  assert.deepEqual(battery?.payload, { direction: 'below', batteryPercent: 18 });
  assert.equal(
    shouldEmitPhoneEvent(
      battery!,
      { battery: true, batteryThresholds: [{ direction: 'below', thresholdPercent: 100 }] },
    ),
    false,
    '越界 thresholdPercent 不得钳位为 100 后误命中阈值',
  );

  const charging = normalizePhoneEvent({ type: 'charging.started', charging: true }, 100);
  assert.equal(charging?.occurredAt, 100);
  assert.deepEqual(charging?.payload, { charging: true });

  assert.equal(normalizePhoneEvent(null), null);
  assert.equal(normalizePhoneEvent([]), null);
  assert.equal(normalizePhoneEvent({ type: 'unknown.event' }), null);
});

test('过滤：Wi-Fi 空/未知 SSID 不误判离开指定 Wi-Fi，蓝牙按目标设备过滤', () => {
  const wifiConfig = { wifi: true, wifiSsids: ['Home'] };
  const wifiEvent = (type: 'wifi.connected' | 'wifi.disconnected', payload: Record<string, unknown>) =>
    normalizePhoneEvent({ type, payload }, 1)!;
  assert.equal(shouldEmitPhoneEvent(wifiEvent('wifi.connected', { ssid: 'Home' }), wifiConfig), true);
  assert.equal(shouldEmitPhoneEvent(wifiEvent('wifi.connected', { ssid: 'Other' }), wifiConfig), false);
  assert.equal(
    shouldEmitPhoneEvent(
      wifiEvent('wifi.disconnected', { ssid: null, networkTransport: 'wifi' }),
      wifiConfig,
    ),
    false,
  );
  assert.equal(
    shouldEmitPhoneEvent(
      wifiEvent('wifi.disconnected', { ssid: '<unknown ssid>', networkTransport: 'cellular' }),
      wifiConfig,
    ),
    false,
  );
  assert.equal(
    shouldEmitPhoneEvent(
      wifiEvent('wifi.disconnected', { previousSsid: 'Home', networkTransport: 'cellular' }),
      wifiConfig,
    ),
    true,
  );
  assert.equal(
    shouldEmitPhoneEvent(
      wifiEvent('wifi.disconnected', { ssid: 'Home', networkTransport: 'cellular' }),
      wifiConfig,
    ),
    true,
  );
  assert.equal(
    shouldEmitPhoneEvent(
      wifiEvent('wifi.connected', { ssid: 'Other' }),
      { wifi: true },
    ),
    true,
  );

  const btConfig = {
    bluetooth: true,
    bluetoothDevices: [{ address: 'aa:bb', name: 'My Car' }],
  };
  const btEvent = (type: 'bluetooth.connected' | 'bluetooth.disconnected', payload: Record<string, unknown>) =>
    normalizePhoneEvent({ type, payload }, 1)!;
  assert.equal(
    shouldEmitPhoneEvent(btEvent('bluetooth.connected', { deviceAddress: 'AA:BB' }), btConfig),
    true,
  );
  assert.equal(
    shouldEmitPhoneEvent(btEvent('bluetooth.disconnected', { deviceName: 'my car' }), btConfig),
    true,
  );
  assert.equal(
    shouldEmitPhoneEvent(btEvent('bluetooth.connected', { deviceAddress: '11:22' }), btConfig),
    false,
  );
  assert.equal(matchesPhoneBluetoothTargets(undefined, '', ''), true);
  assert.equal(matchesPhoneBluetoothTargets([{ name: 'My Car' }], '11:22', 'My Car'), true);
  assert.equal(matchesPhoneBluetoothTargets([{ address: 'AA:BB' }], 'aa:bb', ''), true);

  assert.equal(
    shouldEmitPhoneEvent(
      normalizePhoneEvent({ type: 'charging.started' }, 1)!,
      { charging: true },
    ),
    true,
  );
  assert.equal(
    shouldEmitPhoneEvent(
      normalizePhoneEvent({ type: 'charging.started' }, 1)!,
      { battery: true },
    ),
    false,
  );
  assert.equal(
    shouldEmitPhoneEvent(
      normalizePhoneEvent(
        { type: 'battery.below', payload: { direction: 'below', thresholdPercent: 20 } },
        1,
      )!,
      { battery: true, batteryThresholds: [{ direction: 'below', thresholdPercent: 20 }] },
    ),
    true,
  );
  assert.equal(
    shouldEmitPhoneEvent(
      normalizePhoneEvent(
        { type: 'battery.below', payload: { direction: 'below', thresholdPercent: 30 } },
        1,
      )!,
      { battery: true, batteryThresholds: [{ direction: 'below', thresholdPercent: 20 }] },
    ),
    false,
  );
});

test('电量阈值边沿滞回去抖：粘性初值不误报、抖动不重复连发', () => {
  const debouncer = createBatteryEdgeDebouncer(
    [
      { direction: 'below', thresholdPercent: 20 },
      { direction: 'above', thresholdPercent: 80 },
    ],
    19,
  );
  assert.equal(BATTERY_HYSTERESIS_PERCENT, 2);
  assert.deepEqual(debouncer.observe(18), []);
  assert.deepEqual(debouncer.observe(20), []);
  assert.deepEqual(debouncer.observe(22), []);
  assert.deepEqual(debouncer.observe(19), [
    { direction: 'below', thresholdPercent: 20, batteryPercent: 19 },
  ]);
  assert.deepEqual(debouncer.observe(20), []);
  assert.deepEqual(debouncer.observe(19), []);
  assert.deepEqual(debouncer.observe(20.5), []);
  assert.deepEqual(debouncer.observe(19.5), []);
  assert.deepEqual(debouncer.observe(22), []);
  assert.deepEqual(debouncer.observe(18), [
    { direction: 'below', thresholdPercent: 20, batteryPercent: 18 },
  ]);

  const above = createBatteryEdgeDebouncer([{ direction: 'above', thresholdPercent: 80 }], 85);
  assert.deepEqual(above.observe(82), []);
  assert.deepEqual(above.observe(78), []);
  assert.deepEqual(above.observe(81), [
    { direction: 'above', thresholdPercent: 80, batteryPercent: 81 },
  ]);
  assert.deepEqual(above.observe(80), []);
  assert.deepEqual(above.observe(81), []);
  above.reset();
  assert.deepEqual(above.observe(90), []);
});

test('配置归一化纯函数与严格启动入口的区别', () => {
  assert.deepEqual(
    normalizePhoneEventListenerConfig({
      wifi: false,
      bluetoothDevices: [{ address: ' aa ', name: '  ' }, {}],
      batteryThresholds: [
        { direction: 'below', thresholdPercent: 20 },
        { direction: 'below', thresholdPercent: 20 },
        { direction: 'above', thresholdPercent: 101 },
      ],
    }),
    {
      bluetooth: true,
      battery: true,
      bluetoothDevices: [{ address: 'AA' }],
      batteryThresholds: [{ direction: 'below', thresholdPercent: 20 }],
    },
  );
});

test('任务配置推导仅统计启用任务，无启用手机任务时只 stop 不 start', async () => {
  const tasks = [
    {
      enabled: false,
      triggerExpr: { type: 'phone.wifi', event: 'connected', ssid: 'Disabled' },
    },
    {
      enabled: true,
      triggerExpr: {
        type: 'and',
        windowMinutes: 5,
        children: [
          { type: 'phone.wifi', event: 'connected', ssid: 'Home' },
          { type: 'phone.wifi', event: 'disconnected', ssid: ' Home ' },
          { type: 'not', child: { type: 'phone.charging', event: 'started' } },
        ],
      },
    },
    {
      enabled: true,
      triggerExpr: {
        type: 'or',
        children: [
          { type: 'phone.bluetooth', event: 'connected', deviceAddress: 'aa:bb' },
          {
            type: 'phone.battery',
            direction: 'below',
            thresholdPercent: 20,
          },
        ],
      },
    },
  ];
  assert.deepEqual(derivePhoneEventListenerConfig(tasks), {
    wifi: true,
    bluetooth: true,
    charging: true,
    battery: true,
    wifiSsids: ['Home'],
    bluetoothDevices: [{ address: 'AA:BB' }],
    batteryThresholds: [{ direction: 'below', thresholdPercent: 20 }],
  });
  assert.equal(hasActivePhoneListeners(derivePhoneEventListenerConfig(tasks)), true);
  assert.deepEqual(derivePhoneEventListenerConfig([tasks[0]]), {});
  assert.equal(hasActivePhoneListeners(derivePhoneEventListenerConfig([])), false);

  const anyWifiAndAnyBluetooth = derivePhoneEventListenerConfig([
    {
      enabled: true,
      triggerExpr: {
        type: 'or',
        children: [
          { type: 'phone.wifi', event: 'connected' },
          { type: 'phone.wifi', event: 'disconnected', ssid: 'Home' },
          { type: 'phone.bluetooth', event: 'connected' },
          { type: 'phone.bluetooth', event: 'disconnected', deviceName: 'Car' },
        ],
      },
    },
  ]);
  assert.deepEqual(anyWifiAndAnyBluetooth, { wifi: true, bluetooth: true });

  const calls: Array<{ name: string; arg?: unknown }> = [];
  __setScheduleNativeForTest(
    () =>
      ({
        startPhoneEventListener: async (config: unknown) => {
          calls.push({ name: 'start', arg: config });
          return true;
        },
        stopPhoneEventListener: async () => {
          calls.push({ name: 'stop' });
          return true;
        },
      }) as never,
  );
  try {
    assert.equal(await syncPhoneEventListener([]), true);
    assert.equal(await syncPhoneEventListener([tasks[0]]), true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((item) => item.name), ['stop', 'stop']);

    calls.length = 0;
    assert.equal(await syncPhoneEventListener(tasks), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.name, 'start');
    assert.deepEqual(calls[0]!.arg, {
      wifi: true,
      bluetooth: true,
      charging: true,
      battery: true,
      wifiSsids: ['Home'],
      bluetoothDevices: [{ address: 'AA:BB' }],
      batteryThresholds: [{ direction: 'below', thresholdPercent: 20 }],
    });
  } finally {
    __setScheduleNativeForTest(null);
  }
});

test('startPhoneEventListener 非法配置 fail-closed：不调用原生 start/stop', async () => {
  let starts = 0;
  let stops = 0;
  __setScheduleNativeForTest(
    () =>
      ({
        startPhoneEventListener: async () => {
          starts += 1;
          return true;
        },
        stopPhoneEventListener: async () => {
          stops += 1;
          return true;
        },
      }) as never,
  );
  try {
    const invalid: unknown[] = [
      null,
      [],
      {},
      { wifi: false },
      { wifi: 'yes' },
      { wifi: true, wifiSsids: ['   '] },
      { wifi: true, wifiSsids: ['<unknown ssid>'] },
      { wifi: true, wifiSsids: ['"   "'] },
      { wifi: true, wifiSsids: 'Home' },
      { bluetooth: true, bluetoothDevices: [{}] },
      { bluetooth: true, bluetoothDevices: [{ address: '   ' }] },
      { bluetooth: true, bluetoothDevices: [{ address: 123 }] },
      { battery: true, batteryThresholds: [{ direction: 'sideways', thresholdPercent: 20 }] },
      { battery: true, batteryThresholds: [{ direction: 'below', thresholdPercent: -1 }] },
      { battery: true, batteryThresholds: [{ direction: 'below', thresholdPercent: 101 }] },
      { battery: true, batteryThresholds: [{ direction: 'below', thresholdPercent: Number.NaN }] },
    ];
    for (const item of invalid) {
      assert.equal(
        await startPhoneEventListener(item as never),
        false,
        `非法配置应返回 false: ${JSON.stringify(item)}`,
      );
    }
    assert.equal(starts, 0, '非法配置不得透传原生 start（即便 fake 原生恒 true）');
    assert.equal(stops, 0, '非法配置不得调用 stop 误停现有监听');

    assert.equal(await startPhoneEventListener({ wifi: true, wifiSsids: [' Home '] }), true);
    assert.equal(starts, 1);
    assert.equal(stops, 0);
  } finally {
    __setScheduleNativeForTest(null);
  }
});

test('电量滞回极值钳位与 prime(null) 首个真实读数建基线', () => {
  const below100 = createBatteryEdgeDebouncer([{ direction: 'below', thresholdPercent: 100 }], 99);
  assert.deepEqual(below100.observe(98), []);
  assert.deepEqual(below100.observe(100), []);
  assert.deepEqual(below100.observe(99), [
    { direction: 'below', thresholdPercent: 100, batteryPercent: 99 },
  ]);

  const below99 = createBatteryEdgeDebouncer([{ direction: 'below', thresholdPercent: 99 }], 98);
  assert.deepEqual(below99.observe(100), []);
  assert.equal(below99.observe(98).length, 1);

  const below1 = createBatteryEdgeDebouncer([{ direction: 'below', thresholdPercent: 1 }], 0);
  assert.deepEqual(below1.observe(2), []);
  assert.deepEqual(below1.observe(3), []);
  assert.equal(below1.observe(0).length, 1);

  const below0 = createBatteryEdgeDebouncer([{ direction: 'below', thresholdPercent: 0 }], 0);
  assert.deepEqual(below0.observe(0), []);
  assert.deepEqual(below0.observe(1), []);

  const above0 = createBatteryEdgeDebouncer([{ direction: 'above', thresholdPercent: 0 }], 1);
  assert.deepEqual(above0.observe(0), []);
  assert.equal(above0.observe(1).length, 1);

  const above1 = createBatteryEdgeDebouncer([{ direction: 'above', thresholdPercent: 1 }], 2);
  assert.deepEqual(above1.observe(1), []);
  assert.deepEqual(above1.observe(0), []);
  assert.deepEqual(above1.observe(1), []);
  assert.equal(above1.observe(2).length, 1);

  const nullPrime = createBatteryEdgeDebouncer(
    [{ direction: 'below', thresholdPercent: 20 }],
    null,
  );
  assert.deepEqual(nullPrime.observe(19), []);
  assert.deepEqual(nullPrime.observe(20), []);
  assert.deepEqual(nullPrime.observe(19), []);
  assert.deepEqual(nullPrime.observe(22), []);
  assert.equal(nullPrime.observe(19).length, 1);
});

test('原生静态接缝：NetworkCallback、ACL EXPORTED、粘性电池查询无冗余 flag、协调器锁', () => {
  const source = readFileSync(
    new URL(
      '../apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/schedule/PhoneAutomationHandler.kt',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(source, /registerDefaultNetworkCallback/);
  assert.match(source, /unregisterNetworkCallback/);
  assert.doesNotMatch(source, /CONNECTIVITY_ACTION/);
  assert.match(source, /RECEIVER_EXPORTED/);
  const aclBlock = source.slice(
    source.indexOf('override fun startBluetooth('),
    source.indexOf('override fun stopBluetooth('),
  );
  assert.match(aclBlock, /registerReceiver\(receiver, filter, exported = true\)/);
  const batteryQueryBlock = source.slice(
    source.indexOf('override fun readBattery('),
    source.indexOf('override fun hasBluetoothPermission('),
  );
  assert.match(batteryQueryBlock, /appCtx\.registerReceiver\(null, filter\)/);
  assert.doesNotMatch(batteryQueryBlock, /RECEIVER_/);
  assert.match(source, /private val stateLock = Any\(\)/);
});
