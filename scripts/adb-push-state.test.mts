/**
 * 「车机应用安装（ADB）」纯状态机单测。
 *
 * 只依赖 `apps/mobile/src/core/adb-push-state.ts`（零 react-native），用 `node --test` 直接跑。
 * 覆盖 R1–R3 复审反例：ABI 无结论禁装、放弃清空、A/B 任务串位、分享代际、连接代际、
 * 取消/终态进度隔离、畸形主机与 IPv4 映射 IPv6、桥接错误码。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adbPushReducer,
  shouldReopenForResult,
  initialAdbPushState,
  parseHostPort,
  translateAdbError,
  isAbiBlocked,
  canStartInstall,
  filterInstalledApps,
  formatHistoryDisplay,
  applyShare,
  acceptPick,
  type AdbPushAction,
  type AdbShareState,
  type ShareCursor,
  type AdbPushState,
  type AdbApkInfo,
  type AbiCompatResult,
  type InstalledAppItem,
} from '../apps/mobile/src/core/adb-push-state.ts';

// ─────────────────────────── parseHostPort ───────────────────────────

test('parseHostPort: IPv4 无端口使用默认 5050', () => {
  assert.deepEqual(parseHostPort('192.168.1.5'), { ok: true, host: '192.168.1.5', port: 5050 });
});

test('parseHostPort: IPv4 带端口', () => {
  assert.deepEqual(parseHostPort('192.168.1.5:5555'), { ok: true, host: '192.168.1.5', port: 5555 });
});

test('parseHostPort: Tailscale CGNAT 地址', () => {
  assert.deepEqual(parseHostPort('100.101.102.103'), { ok: true, host: '100.101.102.103', port: 5050 });
});

test('parseHostPort: 带方括号 IPv6 + 端口', () => {
  assert.deepEqual(parseHostPort('[::1]:5050'), { ok: true, host: '::1', port: 5050 });
});

test('parseHostPort: 裸 IPv6 无法区分端口，按仅主机处理', () => {
  assert.deepEqual(parseHostPort('fe80::1'), { ok: true, host: 'fe80::1', port: 5050 });
});

test('parseHostPort: IPv4 映射 IPv6（::ffff:192.0.2.1）通过', () => {
  assert.equal(parseHostPort('::ffff:192.0.2.1').ok, true);
  assert.deepEqual(parseHostPort('[::ffff:192.0.2.1]:5050'), { ok: true, host: '::ffff:192.0.2.1', port: 5050 });
});

test('parseHostPort: 主机名可用、去空白', () => {
  assert.deepEqual(parseHostPort('mycar.local:5050'), { ok: true, host: 'mycar.local', port: 5050 });
  assert.deepEqual(parseHostPort('  192.168.1.5:5050  '), { ok: true, host: '192.168.1.5', port: 5050 });
});

test('parseHostPort: 端口边界 0 / 65536 / 非数字均非法', () => {
  for (const port of ['0', '65536', 'abc', '']) {
    assert.equal(parseHostPort(`192.168.1.5:${port}`).ok, false, `端口 ${port} 应判非法`);
  }
});

test('parseHostPort: 空串与纯空白非法', () => {
  assert.equal(parseHostPort('').ok, false);
  assert.equal(parseHostPort('   ').ok, false);
});

test('parseHostPort: 缺主机或缺端口非法', () => {
  assert.equal(parseHostPort(':5050').ok, false);
  assert.equal(parseHostPort('192.168.1.5:').ok, false);
});

test('parseHostPort: 畸形主机一律拒绝（含括号仅允许 IPv6）', () => {
  for (const bad of ['999.1.2.3', '1.2.3', '192.168.1.256', '[bad]', '[1.2.3.4]', '[bad host]', ':::', 'a..b', 'bad host', '.bad', 'bad.']) {
    assert.equal(parseHostPort(bad).ok, false, `主机 ${bad} 应判非法`);
  }
});

test('parseHostPort: 带端口的非法 IPv4 报错回显完整输入', () => {
  const parsed = parseHostPort('999.1.2.3:5050');
  assert.equal(parsed.ok, false);
  if (!parsed.ok) {
    assert.ok(parsed.error.includes('999.1.2.3:5050'), `应保留完整输入，实际：${parsed.error}`);
  }
});

// ─────────────────────────── Reducer helpers ───────────────────────────

function connectedState(): AdbPushState {
  let s = initialAdbPushState();
  s = adbPushReducer(s, { type: 'connect/start', connectId: 1, host: '192.168.1.5', port: 5050 });
  s = adbPushReducer(s, {
    type: 'connect/connected', connectId: 1,
    device: { model: 'D55', manufacturer: 'XPENG', androidRelease: '11', sdkInt: 30, abis: ['arm64-v8a'] },
  });
  return s;
}

const APK: AdbApkInfo = {
  selectionId: 'sel-A',
  source: 'local',
  packageName: 'com.example.a',
  label: '应用A',
  versionName: '1.0.0',
  sizeBytes: 12_000_000,
  filePath: '/cache/adb_push/a.apk',
  parts: [{ path: '/cache/adb_push/a.apk', splitName: 'base', sizeBytes: 12_000_000 }],
  abiScan: { abis: ['arm64-v8a'], isPureJava: false, complete: true },
};

const APK_B: AdbApkInfo = {
  ...APK,
  selectionId: 'sel-B',
  packageName: 'com.example.b',
  label: '应用B',
  filePath: '/cache/adb_push/b.apk',
  parts: [{ path: '/cache/adb_push/b.apk', splitName: 'base', sizeBytes: 9_000_000 }],
};

const ABI_COMPATIBLE: AbiCompatResult = {
  status: 'compatible',
  matchedAbis: ['arm64-v8a'],
  apkAbis: ['arm64-v8a'],
  deviceAbis: ['arm64-v8a'],
  reason: '架构兼容',
};

const ABI_INCOMPATIBLE: AbiCompatResult = {
  status: 'incompatible',
  matchedAbis: [],
  apkAbis: ['x86_64'],
  deviceAbis: ['arm64-v8a'],
  reason: '架构不兼容',
};

/** 连上并选好包 + 完成兼容预检，返回可推装状态。 */
function readyToInstall(apk: AdbApkInfo = APK): AdbPushState {
  let s = connectedState();
  s = adbPushReducer(s, { type: 'apk/selected', apk });
  s = adbPushReducer(s, { type: 'abi/set', abi: ABI_COMPATIBLE, token: s.abiToken });
  return s;
}

// ─────────────────────────── 扫描 / 历史 / 连接 ───────────────────────────

test('scan: 结果按 host:port 去重且补最新 latency', () => {
  let s = initialAdbPushState();
  s = adbPushReducer(s, { type: 'scan/start' });
  assert.equal(s.scanning, true);
  s = adbPushReducer(s, { type: 'scan/hit', device: { host: '10.0.0.2', port: 5050, latencyMs: 30 } });
  s = adbPushReducer(s, { type: 'scan/hit', device: { host: '10.0.0.2', port: 5050, latencyMs: 12 } });
  s = adbPushReducer(s, {
    type: 'scan/result',
    devices: [
      { host: '10.0.0.2', port: 5050, latencyMs: 5 },
      { host: '10.0.0.3', port: 5555 },
      { host: '10.0.0.3', port: 5555 },
    ],
  });
  assert.equal(s.scanning, false);
  assert.equal(s.scanResults.length, 2);
  assert.equal(s.scanResults.find((d) => d.host === '10.0.0.2')?.latencyMs, 12);
});

test('history: 选择历史车机写入 target 与 manualInput', () => {
  let s = initialAdbPushState();
  s = adbPushReducer(s, {
    type: 'history/set',
    entries: [{ host: '10.0.0.9', port: 5050, alias: '车库', lastModel: 'D55', lastAbis: ['arm64-v8a'], lastConnectedAtMs: 1 }],
  });
  s = adbPushReducer(s, { type: 'history/select', host: '10.0.0.9', port: 5050 });
  assert.equal(s.manualInput, '10.0.0.9:5050');
  assert.deepEqual(s.target, { host: '10.0.0.9', port: 5050 });
  assert.equal(s.phase, 'disconnected');
});

test('connect: waiting_auth → connected', () => {
  let s = initialAdbPushState();
  s = adbPushReducer(s, { type: 'connect/start', connectId: 1, host: '192.168.1.5', port: 5050 });
  s = adbPushReducer(s, { type: 'connect/waiting_auth', connectId: 1 });
  assert.equal(s.phase, 'waiting_auth');
  s = adbPushReducer(s, { type: 'connect/connected', connectId: 1, device: { model: 'D55', abis: ['arm64-v8a'] } });
  assert.equal(s.phase, 'connected');
  assert.equal(s.connection.device?.model, 'D55');
});

test('connect: 旧 connectId 的迟到 error 不污染新连接', () => {
  let s = initialAdbPushState();
  s = adbPushReducer(s, { type: 'connect/start', host: '192.168.1.5', port: 5050, connectId: 5 });
  s = adbPushReducer(s, { type: 'connect/connected', device: { model: 'D55', abis: ['arm64-v8a'] }, connectId: 5 });
  assert.equal(s.phase, 'connected');
  // 旧代际（connectId=4）迟到的 CANCELLED 不得变成 error
  const after = adbPushReducer(s, { type: 'connect/error', errorCode: 'CANCELLED', connectId: 4 });
  assert.equal(after.phase, 'connected');
  assert.equal(after.connection.status, 'connected');
});

// ─────────────────────────── 分享代际 ───────────────────────────

test('share: B ready 后迟到 A ready 不覆盖 B', () => {
  let s = initialAdbPushState();
  const apkShareB: AdbApkInfo = { ...APK_B, selectionId: 'share:B', source: 'share' };
  const apkShareA: AdbApkInfo = { ...APK, selectionId: 'share:A', source: 'share' };
  s = adbPushReducer(s, { type: 'share/copying', shareId: 'B', shareSeq: 2 });
  s = adbPushReducer(s, { type: 'share/ready', shareId: 'B', shareSeq: 2, apk: apkShareB });
  assert.equal(s.apk?.selectionId, 'share:B');
  const after = adbPushReducer(s, { type: 'share/ready', shareId: 'A', shareSeq: 1, apk: apkShareA });
  assert.equal(after.apk?.selectionId, 'share:B', '旧 A ready 必须被拒绝');
});

test('share: copying → error', () => {
  let s = initialAdbPushState();
  s = adbPushReducer(s, { type: 'share/copying', shareId: 's2', shareSeq: 1 });
  s = adbPushReducer(s, { type: 'share/error', shareId: 's2', shareSeq: 1, errorCode: 'SHARE_NOT_APK' });
  assert.equal(s.share.status, 'error');
  assert.equal(s.apk, null);
});

test('share: 同一分享重复 ready 幂等，不改变当前包', () => {
  let s = initialAdbPushState();
  const a: AdbApkInfo = { ...APK_B, selectionId: 'share:dup', source: 'share' };
  s = adbPushReducer(s, { type: 'share/copying', shareId: 'dup', shareSeq: 1 });
  s = adbPushReducer(s, { type: 'share/ready', shareId: 'dup', shareSeq: 1, apk: a });
  s = adbPushReducer(s, { type: 'abi/set', abi: ABI_COMPATIBLE, token: s.abiToken });
  const again = adbPushReducer(s, { type: 'share/ready', shareId: 'dup', shareSeq: 1, apk: a });
  assert.strictEqual(again, s);
  assert.equal(again.abi, ABI_COMPATIBLE);
  assert.equal(again.apk?.selectionId, 'share:dup');
  assert.equal(again.share.shareId, 'dup');
});

function shareFlow() {
  let state = connectedState();
  const cursor: ShareCursor = { latestAcceptedShare: null, abandonedSeq: 0 };
  const calls: string[] = [];
  const dispatch = (action: AdbPushAction) => { state = adbPushReducer(state, action); };
  function send(shareSeq: number, status: AdbShareState['status']) {
    const shareId = String.fromCharCode(64 + shareSeq);
    const apk: AdbApkInfo | null = status === 'ready'
      ? { ...APK, selectionId: 'share:' + shareId, source: 'share' } : null;
    applyShare(cursor, { shareId, shareSeq, status, apk }, state, {
      open: () => calls.push('open'),
      ack: (id, seq) => calls.push('ack:' + id + seq),
      release: (id) => calls.push('release:' + id),
      dispatch,
    });
  }
  return { send, dispatch, calls, cursor, get state() { return state; } };
}

test('share: 关闭 copying 后迟到 ready 只确认并释放一次', () => {
  const f = shareFlow();
  f.send(1, 'copying');
  f.cursor.abandonedSeq = 1;
  f.dispatch({ type: 'selection/abandon' });
  f.send(1, 'ready');
  f.send(1, 'ready');
  assert.equal(f.state.apk, null);
  assert.deepEqual(f.calls, ['open', 'ack:A1', 'release:share:A']);
});

test('share: B copying 期间拒绝 A 的全部迟到事件', () => {
  const f = shareFlow();
  f.send(2, 'copying');
  const b = f.state;
  for (const status of ['copying', 'ready', 'error'] as const) f.send(1, status);
  assert.strictEqual(f.state, b);
  assert.equal(b.share.status, 'copying');
  assert.deepEqual(f.calls, ['open']);
  assert.strictEqual(adbPushReducer(b, { type: 'share/ready', shareId: 'A', shareSeq: 1, apk: APK }), b);
});

test('share: 同批 A ready → B copying → B ready，重复终态不释放或清空预检', () => {
  const f = shareFlow();
  f.send(1, 'ready');
  f.send(2, 'copying');
  f.send(2, 'ready');
  assert.equal(f.state.apk?.selectionId, 'share:B');
  assert.equal(canStartInstall(f.state), false);
  f.dispatch({ type: 'abi/set', token: f.state.abiToken, abi: ABI_COMPATIBLE });
  const b = f.state;
  f.send(2, 'ready');
  f.send(2, 'copying');
  f.send(2, 'error');
  assert.strictEqual(f.state, b);
  assert.equal(canStartInstall(b), true);
  assert.deepEqual(f.calls, ['ack:A1', 'open', 'open', 'release:share:A', 'ack:B2']);
});

function installingWithPending() {
  const f = shareFlow();
  f.send(1, 'ready');
  f.dispatch({ type: 'abi/set', abi: ABI_COMPATIBLE });
  f.dispatch({ type: 'push/start', jobId: 'A' });
  f.send(2, 'copying');
  assert.equal(f.state.apk?.selectionId, 'share:A');
  assert.equal(f.state.pendingShare?.status, 'copying');
  assert.strictEqual(adbPushReducer(f.state, { type: 'share/error', shareSeq: 1, shareId: 'A', errorCode: 'OLD' }), f.state);
  return f;
}

for (const type of ['push/success', 'push/fallback'] as const) {
  test(type + ' 后换车，已释放的包不可复用', () => {
    let s = adbPushReducer(readyToInstall(), { type: 'push/start', jobId: 'A' });
    s = adbPushReducer(s, { type, jobId: 'A' });
    assert.equal(s.apk, null);
    assert.equal(s.abi, null);
    assert.equal(s.retryJob, null);
    s = adbPushReducer(s, { type: 'connect/cancel', connectId: 2 });
    s = adbPushReducer(s, { type: 'connect/start', connectId: 3, host: 'car', port: 5050 });
    s = adbPushReducer(s, { type: 'connect/connected', connectId: 3, device: { model: 'car', abis: [] } });
    s = adbPushReducer(s, { type: 'abi/set', abi: ABI_COMPATIBLE });
    assert.equal(s.connection.status, 'connected');
    assert.equal(s.apk, null);
    assert.equal(canStartInstall(s), false);
  });

  test(type + ' 后自动接续 B 的复制、成功与错误状态', () => {
    for (const status of ['ready', 'copying', 'error'] as const) {
      const f = installingWithPending();
      f.send(2, status);
      assert.equal(f.state.pendingShare?.status, status);
      assert.equal(f.state.apk?.selectionId, 'share:A');
      const previous = f.state;
      f.dispatch({ type, jobId: 'A' });
      assert.equal(shouldReopenForResult(previous, f.state, false), true);
      assert.equal(f.state.share.shareId, 'B');
      assert.equal(f.state.share.status, status);
      assert.equal(f.state.pendingShare, null);
      if (status === 'copying') f.send(2, 'ready');
      assert.equal(f.state.apk?.selectionId, status === 'error' ? undefined : 'share:B');
      assert.equal(f.state.abi, null);
      assert.equal(f.state.result, null, '旧任务不阻断下一次推装');
      const notice = f.state.lastResultNotice;
      assert.deepEqual(notice, type === 'push/fallback'
        ? { status: 'fallback', title: '已唤起车机安装器', detail: '车机端已打开系统安装器，请在车机屏幕上完成最后的安装确认。' }
        : { status: 'success', title: '安装完成', detail: '应用已成功安装到车机。' });
      assert.equal(adbPushReducer(f.state, { type: 'notice/dismiss' }).lastResultNotice, null);
      if (status !== 'error') {
        assert.ok(f.state.abiToken > previous.abiToken);
        assert.equal(canStartInstall(f.state), false);
        f.dispatch({ type: 'abi/set', token: f.state.abiToken, abi: ABI_COMPATIBLE });
        assert.equal(canStartInstall(f.state), true);
        assert.strictEqual(f.state.lastResultNotice, notice);
        f.dispatch({ type: 'push/start', jobId: 'B' });
        assert.equal(f.state.activeJob?.selectionId, 'share:B');
        assert.equal(f.state.lastResultNotice, null);
      }
      assert.equal(f.calls.filter(x => x === 'ack:B2').length, 1);
      assert.ok(!f.calls.includes('release:share:A'));
    }
  });
}

test('无暂存分享时，隐藏任务的四种终态都请求重开，已可见或错代不重开', () => {
  const busy = adbPushReducer(readyToInstall(), { type: 'push/start', jobId: 'A' });
  assert.equal(shouldReopenForResult(busy, adbPushReducer(busy, { type: 'push/success', jobId: 'B' }), false), false);
  for (const action of [
    { type: 'push/error', jobId: 'A', errorCode: 'INVALID_APK' },
    { type: 'push/cancelled', jobId: 'A' },
    { type: 'push/fallback', jobId: 'A' },
    { type: 'push/success', jobId: 'A' },
  ] as const) {
    const next = adbPushReducer(busy, action);
    assert.equal(shouldReopenForResult(busy, next, false), true);
    assert.equal(shouldReopenForResult(busy, next, true), false);
    assert.equal(shouldReopenForResult(next, next, false), false);
  }
});

test('换选本地、已装应用或取消换包清除旧分享横幅，旧代不能复活', () => {
  const f = shareFlow();
  f.send(1, 'ready');
  for (const action of [
    { type: 'apk/selected', apk: { ...APK_B, source: 'local' } },
    { type: 'apk/selected', apk: { ...APK_B, source: 'apps' } },
    { type: 'abi/change_package' },
  ] as const) {
    const next = adbPushReducer(f.state, action);
    assert.equal(next.share.status, 'idle');
    assert.ok(!next.share.apk);
    assert.strictEqual(adbPushReducer(next, { type: 'share/ready', shareSeq: 1, shareId: 'A', apk: APK }), next);
  }
});

test('失败可重试 A，取消后可切换，C 替换 B 释放旧暂存', () => {
  const f = installingWithPending();
  f.send(2, 'ready');
  f.dispatch({ type: 'push/error', jobId: 'A', errorCode: 'INVALID_APK' });
  assert.equal(f.state.retryJob?.apk.selectionId, 'share:A');
  f.dispatch({ type: 'retry' });
  f.dispatch({ type: 'push/start', jobId: 'retry' });
  assert.equal(f.state.activeJob?.selectionId, 'share:A');
  f.dispatch({ type: 'push/cancelled', jobId: 'retry' });
  assert.equal(f.state.retryJob?.selectionId, 'share:A');
  assert.equal(adbPushReducer(f.state, { type: 'share/switch' }).apk?.selectionId, 'share:B');
  f.send(3, 'copying');
  f.send(3, 'ready');
  assert.deepEqual(f.calls.filter(x => x.startsWith('release')), ['release:share:B']);
  f.dispatch({ type: 'share/switch' });
  assert.equal(f.state.apk?.selectionId, 'share:C');
  assert.equal(f.state.retryJob, null);
});

test('关闭面板后仍 mounted 的迟到选包被释放', () => {
  const ids: Array<string | null> = [];
  assert.equal(acceptPick(1, 2, true, false, APK, id => ids.push(id)), false);
  assert.deepEqual(ids, ['sel-A']);
});

test('连接 2 拒绝旧 closed 和 waiting_auth，同代终态后不可恢复', () => {
  const device = { model: 'car', abis: [] };
  let s = adbPushReducer(connectedState(), { type: 'connect/start', connectId: 2, host: 'car', port: 5050 });
  s = adbPushReducer(s, { type: 'connect/connected', connectId: 2, device });
  assert.equal(s.connection.status, 'connected');
  assert.strictEqual(adbPushReducer(s, { type: 'connect/error', connectId: 1, errorCode: 'NETWORK_LOST' }), s);
  assert.strictEqual(adbPushReducer(s, { type: 'connect/waiting_auth', connectId: 1 }), s);
  for (const end of [
    adbPushReducer(s, { type: 'connect/error', connectId: 2, errorCode: 'NETWORK_LOST' }),
    adbPushReducer(s, { type: 'connect/cancel', connectId: 3 }),
  ]) {
    assert.strictEqual(adbPushReducer(end, { type: 'connect/connected', connectId: 2, device }), end);
    assert.strictEqual(adbPushReducer(end, { type: 'connect/waiting_auth', connectId: 2 }), end);
  }
});

test('重入 B 不覆盖 A，进度 32/80 → 40% → installing → 成功', () => {
  let s = adbPushReducer(readyToInstall(), { type: 'push/start', jobId: 'A' });
  assert.strictEqual(adbPushReducer(s, { type: 'push/start', jobId: 'B' }), s);
  assert.strictEqual(adbPushReducer(s, { type: 'push/error', jobId: 'B', errorCode: 'INSTALL_IN_PROGRESS' }), s);
  assert.strictEqual(adbPushReducer(s, { type: 'push/progress', stage: 'installing' }), s);
  s = adbPushReducer(s, { type: 'push/progress', jobId: 'A', stage: 'pushing', done: 32, total: 80 });
  assert.equal(s.progress?.percent, 40);
  s = adbPushReducer(s, { type: 'push/progress', jobId: 'A', stage: 'installing' });
  assert.equal(s.phase, 'installing');
  assert.equal(s.progress?.stage, 'installing');
  assert.equal(adbPushReducer(s, { type: 'push/success', jobId: 'A' }).result?.kind, 'success');
});

// ─────────────────────────── ABI 无结论禁装（R2 S2） ───────────────────────────

test('abi: connected+share/ready(abi=null) 不可安装', () => {
  let s = connectedState();
  s = adbPushReducer(s, { type: 'share/ready', shareId: 'x', shareSeq: 1, apk: { ...APK, selectionId: 'share:x', source: 'share' } });
  assert.equal(s.abi, null);
  assert.equal(canStartInstall(s), false);
});

test('abi: pending → clear 仍不可安装', () => {
  let s = connectedState();
  s = adbPushReducer(s, { type: 'apk/selected', apk: APK });
  const token = s.abiToken;
  s = adbPushReducer(s, { type: 'abi/pending', token });
  s = adbPushReducer(s, { type: 'abi/clear', token });
  assert.equal(s.abi, null);
  assert.equal(canStartInstall(s), false);
});

test('abi: error 不可安装，retry 后重新预检可放行', () => {
  let s = connectedState();
  s = adbPushReducer(s, { type: 'apk/selected', apk: APK });
  const token = s.abiToken;
  s = adbPushReducer(s, { type: 'abi/error', token });
  assert.equal(s.abiError, true);
  assert.equal(canStartInstall(s), false);
  const retried = adbPushReducer(s, { type: 'abi/retry' });
  assert.equal(retried.abiError, false);
  assert.ok(retried.abiToken > s.abiToken);
  const done = adbPushReducer(retried, { type: 'abi/set', abi: ABI_COMPATIBLE, token: retried.abiToken });
  assert.equal(canStartInstall(done), true);
});

test('abi: 兼容/unknown 放行，不兼容需显式放行', () => {
  let s = readyToInstall();
  assert.equal(canStartInstall(s), true);
  const unknown = adbPushReducer(connectedState(), { type: 'apk/selected', apk: APK });
  const u2 = adbPushReducer(unknown, { type: 'abi/set', abi: { ...ABI_COMPATIBLE, status: 'unknown' }, token: unknown.abiToken });
  assert.equal(canStartInstall(u2), true);
  const inc = adbPushReducer(connectedState(), { type: 'apk/selected', apk: APK });
  const i2 = adbPushReducer(inc, { type: 'abi/set', abi: ABI_INCOMPATIBLE, token: inc.abiToken });
  assert.equal(isAbiBlocked(i2), true);
  assert.equal(canStartInstall(i2), false);
  assert.equal(canStartInstall(adbPushReducer(i2, { type: 'abi/accept_anyway' })), true);
});

test('abi: 过期 token 的 pending/set/clear/error 被忽略', () => {
  let s = connectedState();
  s = adbPushReducer(s, { type: 'apk/selected', apk: APK });
  const staleToken = s.abiToken;
  s = adbPushReducer(s, { type: 'apk/selected', apk: APK_B }); // token 前进
  assert.equal(adbPushReducer(s, { type: 'abi/set', abi: ABI_COMPATIBLE, token: staleToken }).abi, null);
  assert.equal(adbPushReducer(s, { type: 'abi/pending', token: staleToken }).abiChecking, false);
  assert.strictEqual(adbPushReducer(s, { type: 'abi/clear', token: staleToken }), s);
  assert.equal(adbPushReducer(s, { type: 'abi/error', token: staleToken }).abiError, false);
});

test('abi: 换车/换包/放弃清空预检结论', () => {
  let s = readyToInstall();
  s = adbPushReducer(s, { type: 'abi/set', abi: ABI_INCOMPATIBLE });
  s = adbPushReducer(s, { type: 'abi/accept_anyway' });
  assert.equal(s.abiOverride, true);
  assert.strictEqual(adbPushReducer(s, { type: 'abi/clear', token: s.abiToken - 1 }), s);
  const switched = adbPushReducer(s, { type: 'connect/start', connectId: 2, host: '10.0.0.5', port: 5050 });
  assert.equal(switched.abiOverride, false);
  assert.equal(switched.abi, null);
  const replaced = adbPushReducer(s, { type: 'apk/selected', apk: APK_B });
  assert.equal(replaced.abiOverride, false);
  assert.equal(adbPushReducer(s, { type: 'selection/abandon' }).abiOverride, false);
  assert.equal(replaced.abi, null);
  assert.ok(replaced.abiToken > s.abiToken);
});

// ─────────────────────────── 放弃关闭清空（R2 S3a） ───────────────────────────

test('abandon: 清 apk/share/abi/result 并递增 token', () => {
  let s = readyToInstall();
  s = adbPushReducer(s, { type: 'push/start', jobId: 'j0' });
  s = adbPushReducer(s, { type: 'push/error', jobId: 'j0', errorCode: 'INVALID_APK' });
  const t = s.abiToken;
  const cleared = adbPushReducer(s, { type: 'selection/abandon' });
  assert.equal(cleared.apk, null);
  assert.equal(cleared.share.status, 'idle');
  assert.equal(cleared.abi, null);
  assert.equal(cleared.result, null);
  assert.ok(cleared.abiToken > t);
});

// ─────────────────────────── 推装 A/B 串位（R2 S3b/S7） ───────────────────────────

test('job: A 失败结果不被 B 分享覆盖，重试只推 A', () => {
  let s = readyToInstall(APK);
  s = adbPushReducer(s, { type: 'push/start', jobId: 'jobA' });
  assert.equal(s.activeJob?.jobId, 'jobA');
  assert.equal(s.activeJob?.apk.selectionId, 'sel-A');
  // 推装期间 B 分享到达：只入 pendingShare，不覆盖 apk
  s = adbPushReducer(s, { type: 'share/copying', shareId: 'B', shareSeq: 2 });
  assert.equal(s.apk?.selectionId, 'sel-A');
  assert.equal(s.pendingShare?.status, 'copying');
  s = adbPushReducer(s, { type: 'share/ready', shareId: 'B', shareSeq: 2, apk: { ...APK_B, selectionId: 'share:B', source: 'share' } });
  assert.equal(s.apk?.selectionId, 'sel-A', 'B ready 不得覆盖正在推的 A');
  assert.equal(s.pendingShare?.status, 'ready');
  // A 失败终态：结果属于 A，apk 仍 A
  s = adbPushReducer(s, { type: 'push/error', jobId: 'jobA', errorCode: 'INSUFFICIENT_STORAGE' });
  assert.equal(s.result?.kind, 'error');
  assert.equal(s.apk?.selectionId, 'sel-A');
  assert.equal(s.retryJob?.apk.selectionId, 'sel-A');
  assert.notEqual(s.retryJob?.apk.selectionId, 'share:B');
});

test('job: 终态后再来 progress 不重新置 busy', () => {
  let s = readyToInstall(APK);
  s = adbPushReducer(s, { type: 'push/start', jobId: 'jobA' });
  s = adbPushReducer(s, { type: 'push/success', jobId: 'jobA' });
  assert.equal(s.busy, false);
  const after = adbPushReducer(s, { type: 'push/progress', jobId: 'jobA', stage: 'pushing', done: 10, total: 100 });
  assert.equal(after.busy, false);
  assert.equal(after.phase, 'success');
});

test('job: 取消中允许 cleaning 更新且保持 busy', () => {
  let s = readyToInstall(APK);
  s = adbPushReducer(s, { type: 'push/start', jobId: 'jobA' });
  s = adbPushReducer(s, { type: 'push/cancelling', jobId: 'jobA' });
  assert.equal(s.cancelling, true);
  const cleaning = adbPushReducer(s, { type: 'push/progress', jobId: 'jobA', stage: 'cleaning', message: null });
  assert.equal(cleaning.busy, true);
  assert.equal(cleaning.cancelling, true);
  assert.equal(cleaning.progress?.stage, 'cleaning');
  assert.equal(cleaning.phase, 'cleaning');
  assert.equal(cleaning.progress?.message, '正在清理临时文件…');
  assert.strictEqual(adbPushReducer(cleaning, { type: 'push/cancelling', jobId: 'jobA' }), cleaning);
  // 非 cleaning 的迟到进度被忽略
  const pushing = adbPushReducer(cleaning, { type: 'push/progress', jobId: 'jobA', stage: 'pushing', done: 99, total: 100 });
  assert.equal(pushing.progress?.stage, 'cleaning');
  // 终态释放
  const cancelled = adbPushReducer(cleaning, { type: 'push/cancelled', jobId: 'jobA' });
  assert.equal(cancelled.busy, false);
  assert.equal(cancelled.result?.kind, 'cancelled');
});

test('job: 不同 jobId 的进度/终态被忽略', () => {
  let s = readyToInstall(APK);
  s = adbPushReducer(s, { type: 'push/start', jobId: 'jobA' });
  const other = adbPushReducer(s, { type: 'push/progress', jobId: 'jobB', stage: 'installing' });
  assert.equal(other.phase, 'pushing');
  const wrongEnd = adbPushReducer(s, { type: 'push/success', jobId: 'jobB' });
  assert.equal(wrongEnd.busy, true);
});

// ─────────────────────────── 结果/重试 ───────────────────────────

test('result: 成功 / 降级', () => {
  let s = readyToInstall();
  s = adbPushReducer(s, { type: 'push/start', jobId: 'j' });
  assert.equal(adbPushReducer(s, { type: 'push/success', jobId: 'j' }).result?.kind, 'success');
  const fb = adbPushReducer(s, { type: 'push/fallback', jobId: 'j', remotePath: '/x' });
  assert.equal(fb.result?.kind, 'fallback');
  assert.equal(fb.phase, 'fallback_launched');
});

test('retry: 保留有效选择与连接，可再次满足推装门禁', () => {
  let s = readyToInstall();
  s = adbPushReducer(s, { type: 'push/start', jobId: 'j' });
  s = adbPushReducer(s, { type: 'push/error', jobId: 'j', errorCode: 'INSUFFICIENT_STORAGE' });
  s = adbPushReducer(s, { type: 'retry' });
  assert.equal(s.phase, 'connected');
  assert.equal(s.result, null);
  assert.equal(s.apk?.selectionId, 'sel-A');
  assert.equal(canStartInstall(s), true);
});

// ─────────────────────────── 已装应用过滤 ───────────────────────────

test('apps: ready 空列表降级为 permission_denied；过滤', () => {
  const empty = adbPushReducer(initialAdbPushState(), { type: 'apps/ready', items: [] });
  assert.equal(empty.apps.status, 'permission_denied');
  const items: InstalledAppItem[] = [
    { packageName: 'com.foo.nav', label: '高德地图车机版', versionName: '7.1', longVersionCode: 701, sourceDir: '/a', splitSourceDirs: [], totalBytes: 100, isSplit: false },
    { packageName: 'com.bar.video', label: '视频', versionName: '2.0', longVersionCode: 20, sourceDir: '/b', splitSourceDirs: [], totalBytes: 200, isSplit: true },
  ];
  const s = adbPushReducer(initialAdbPushState(), { type: 'apps/ready', items });
  assert.equal(filterInstalledApps(s.apps.items, '高德').length, 1);
  assert.equal(filterInstalledApps(s.apps.items, 'com.bar').length, 1);
  assert.equal(filterInstalledApps(s.apps.items, '导航').length, 0);
});

// ─────────────────────────── translateAdbError ───────────────────────────

test('translateAdbError: 核心错误码中文', () => {
  assert.ok(translateAdbError('CONNECT_REFUSED').includes('拒绝'));
  assert.ok(translateAdbError('INCOMPATIBLE_ABIS').includes('架构'));
  assert.ok(translateAdbError('SHARE_NOT_APK').includes('APK'));
});

test('translateAdbError: 六个桥接错误码均有中文', () => {
  const cases: Array<[string, string]> = [
    ['HISTORY_READ_FAILED', '常用车机'],
    ['E_SCAN_BUSY', '扫描'],
    ['E_PICK_BUSY', '选择'],
    ['E_PICK_FAILED', '选择器'],
    ['E_NO_ACTIVITY', '界面'],
    ['E_INVALIDATED', '重新打开'],
  ];
  for (const [code, kw] of cases) assert.ok(translateAdbError(code).includes(kw), code);
});

test('translateAdbError: 未知错误码兜底带码', () => {
  assert.ok(translateAdbError('WEIRD_CODE').includes('WEIRD_CODE'));
});

test('translateAdbError: 底层安装/权限异常映射为大白话且不把英文原文拼进主文案', () => {
  const cases: Array<[string, string, string[], string[]]> = [
    [
      'UNKNOWN',
      'Failure [INSTALL_FAILED_NO_MATCHING_ABIS: Failed to extract native libraries, res=-113]',
      ['架构', '车机'],
      ['Failure [', 'INSTALL_FAILED_NO_MATCHING_ABIS'],
    ],
    ['UNKNOWN', 'Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]', ['空间', '清理'], ['Failure [']],
    ['UNKNOWN', 'Failure [INSTALL_FAILED_VERSION_DOWNGRADE]', ['版本', '降级'], ['Failure [']],
    ['UNKNOWN', 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]', ['签名'], ['Failure [']],
    ['UNKNOWN', 'Failure [INSTALL_PARSE_FAILED_NO_CERTIFICATES]', ['解析', '损坏'], ['Failure [']],
    ['UNKNOWN', 'Failure [INSTALL_CANCELED_BY_USER]', ['取消'], ['Failure [']],
    ['UNKNOWN', 'Failure [INSTALL_FAILED_ABORTED]', ['取消'], ['Failure [']],
    [
      'SHARE_COPY_FAILED',
      'Permission Denial: opening provider com.android.providers requires permission',
      ['权限', '重新分享'],
      ['Permission Denial'],
    ],
    [
      'UNKNOWN',
      'java.lang.SecurityException: Permission Denial: reading provider',
      ['权限', '重新分享'],
      ['SecurityException', 'Permission Denial'],
    ],
  ];
  for (const [code, detail, includes, excludes] of cases) {
    const message = translateAdbError(code, detail);
    for (const keyword of includes) assert.ok(message.includes(keyword), `${detail} => ${message}`);
    for (const raw of excludes) assert.ok(!message.includes(raw), `${detail} 不得泄露 ${raw}: ${message}`);
  }
  assert.ok(translateAdbError('INSTALL_FAILED_NO_MATCHING_ABIS').includes('架构'));
});

test('translateAdbError: 已知错误码不被跨阶段英文子串覆盖', () => {
  const pm = translateAdbError('PM_RESTRICTED', 'java.lang.SecurityException: Permission Denial: starting Intent');
  assert.equal(pm, '车机系统限制了安装行为（可能禁止来自外部来源的安装）。');
  assert.ok(!pm.includes('没有读取该分享文件的权限'), pm);

  const network = translateAdbError('NETWORK_LOST', 'Software caused connection abort: connection aborted');
  assert.equal(network, '与车机的连接中断：请确认车机仍在线并重试。');
  assert.ok(!network.includes('取消本次安装'), network);

  const unknownStartingIntent = translateAdbError(
    'UNKNOWN',
    'java.lang.SecurityException: Permission Denial: starting Intent { act=android.intent.action.VIEW }',
  );
  assert.ok(!unknownStartingIntent.includes('没有读取该分享文件的权限'), unknownStartingIntent);
});

test('formatHistoryDisplay: 历史行标题副标题去重与别名显示', () => {
  const plain = formatHistoryDisplay({
    host: '192.168.1.5',
    port: 5050,
    alias: null,
    lastModel: 'Pixel 4a',
    lastAbis: ['arm64-v8a'],
  });
  assert.equal(plain.title, '192.168.1.5:5050');
  assert.equal(plain.subtitle, 'Pixel 4a · arm64-v8a');
  assert.ok(!plain.subtitle.includes('192.168.1.5:5050'), '无别名副标题不得重复 IP:端口');

  const noData = formatHistoryDisplay({
    host: '10.0.0.2',
    port: 5555,
    alias: null,
    lastModel: null,
    lastAbis: [],
  });
  assert.equal(noData.title, '10.0.0.2:5555');
  assert.equal(noData.subtitle, '历史设备');

  const aliased = formatHistoryDisplay({
    host: '10.0.0.2',
    port: 5050,
    alias: '  车库  ',
    lastModel: 'Pixel 4a',
    lastAbis: ['arm64-v8a'],
  });
  assert.equal(aliased.title, '车库');
  assert.ok(aliased.subtitle.startsWith('10.0.0.2:5050'));
  assert.ok(aliased.subtitle.includes('Pixel 4a'));
  assert.ok(aliased.subtitle.includes('arm64-v8a'));
});

test('abi: 仍尝试安装一键放行并立即推装，busy 后防重入', () => {
  let s = connectedState();
  s = adbPushReducer(s, { type: 'apk/selected', apk: APK });
  s = adbPushReducer(s, { type: 'abi/set', abi: ABI_INCOMPATIBLE, token: s.abiToken });
  assert.equal(isAbiBlocked(s), true);
  assert.equal(canStartInstall(s), false);
  s = adbPushReducer(s, { type: 'abi/accept_anyway' });
  assert.equal(isAbiBlocked(s), false);
  assert.equal(canStartInstall(s), true);
  s = adbPushReducer(s, { type: 'push/start', jobId: 'override-1' });
  assert.equal(s.busy, true);
  assert.equal(s.activeJob?.jobId, 'override-1');
  assert.equal(s.activeJob?.apk.selectionId, 'sel-A');
  assert.strictEqual(adbPushReducer(s, { type: 'push/start', jobId: 'override-2' }), s);
});
