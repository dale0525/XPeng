import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connectPreparedBle } from '../apps/mobile/src/core/ble-connect.ts';

test('production BLE connection uses the forward connect bridge, not the background one', async () => {
  const calls: string[] = [];
  const bridge = {
    async permissionStatus() {
      calls.push('permissions');
      return { supported: true, granted: true, bluetoothEnabled: true };
    },
    async connect(mac: string) {
      calls.push(`forward:${mac}`);
    },
  };

  await connectPreparedBle(bridge, 'aa:bb:cc:dd:ee:ff');
  // 后台连接（connectDiagnostic / autoConnect=true）实测 45 秒拿不到连接回调，
  // 生产路径必须是前向连接。
  assert.deepEqual(calls, ['permissions', 'forward:AA:BB:CC:DD:EE:FF']);
});

test('权限检查期间取消：绝不发起迟到原生建连；建连返回后取消立即报错', async () => {
  let resolveStatus!: (v: { supported: boolean; granted: boolean; bluetoothEnabled: boolean; missing: string[] }) => void;
  const connectCalls: string[] = [];
  const bridge = {
    async permissionStatus() {
      return new Promise<{ supported: boolean; granted: boolean; bluetoothEnabled: boolean; missing: string[] }>((resolve) => {
        resolveStatus = resolve;
      });
    },
    async connect(mac: string) { connectCalls.push(mac); },
  };
  const controller = new AbortController();
  const pending = connectPreparedBle(bridge, 'aa:bb:cc:dd:ee:ff', { signal: controller.signal, generation: 7 });
  controller.abort();
  resolveStatus({ supported: true, granted: true, bluetoothEnabled: true, missing: [] });
  await assert.rejects(pending, /cancelled/);
  assert.deepEqual(connectCalls, [], '取消后不得继续调用原生 connect');

  const postController = new AbortController();
  const postCalls: string[] = [];
  const postBridge = {
    async permissionStatus() { return { supported: true, granted: true, bluetoothEnabled: true, missing: [] }; },
    async connect(mac: string) {
      postCalls.push(mac);
      postController.abort();
    },
  };
  await assert.rejects(
    connectPreparedBle(postBridge, 'aa:bb:cc:dd:ee:ff', { signal: postController.signal, generation: 8 }),
    /cancelled/,
  );
  assert.deepEqual(postCalls, ['AA:BB:CC:DD:EE:FF']);
});

test('NativeBleTransport delegates its connect method to connectPreparedBle', () => {
  const source = readFileSync(new URL('../apps/mobile/src/core/ble.ts', import.meta.url), 'utf8');
  assert.match(source, /import \{[^}]*connectPreparedBle[^}]*\} from '\.\/ble-connect';/);
  assert.match(source, /await connectPreparedBle\(bridge, mac\);/);
  assert.doesNotMatch(source, /connectDiagnostic/);
});
