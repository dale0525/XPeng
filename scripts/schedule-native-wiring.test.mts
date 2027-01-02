/**
 * Issue #63 定时任务原生接线静态契约单测。
 *
 * 纯静态读取源码/Manifest/资源，守住：权限红线、Headless shortService 声明与 90s 超时、
 * 模块注册、MainActivity 深链接入、index.js Headless 入口注册、native.ts 未改动与
 * native-schedule.ts 不深导 ai-contracts。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  __setScheduleNativeForTest,
  nativeScheduleBridge,
  secureRandomBytes,
  syncAlarms,
} from '../apps/mobile/src/core/native-schedule.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'apps/mobile');
const ANDROID_MAIN = join(APP, 'android/app/src/main');
const MANIFEST = join(ANDROID_MAIN, 'AndroidManifest.xml');
const read = (path: string): string => readFileSync(path, 'utf8');

function manifestPermissionNames(manifest: string): Set<string> {
  const names = new Set<string>();
  for (const match of manifest.matchAll(/<uses-permission\b[^>]*android:name="([^"]+)"/g)) {
    names.add(match[1]!);
  }
  return names;
}

function componentBlock(manifest: string, tag: 'receiver' | 'service', name: string): string {
  const re = new RegExp(`<${tag}\\b[^>]*android:name="${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>`);
  const match = manifest.match(re);
  assert.ok(match, `Manifest 缺少 ${tag} ${name}`);
  const start = match.index ?? 0;
  if (match[0].endsWith('/>')) return match[0];
  const close = manifest.indexOf(`</${tag}>`, start + match[0].length);
  assert.ok(close >= 0, `Manifest 缺少 ${tag} ${name} 闭合标签`);
  return manifest.slice(start, close + tag.length + 3);
}

function importsOf(source: string): string[] {
  return [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
}

test('Manifest 权限红线：必含定时所需权限且不含禁用权限', () => {
  const manifest = read(MANIFEST);
  const permissions = manifestPermissionNames(manifest);
  assert.ok(permissions.has('android.permission.RECEIVE_BOOT_COMPLETED'));
  assert.ok(permissions.has('android.permission.SCHEDULE_EXACT_ALARM'));
  for (const forbidden of [
    'android.permission.USE_EXACT_ALARM',
    'android.permission.ACCESS_BACKGROUND_LOCATION',
    'android.permission.FOREGROUND_SERVICE_SPECIAL_USE',
  ]) {
    assert.ok(!permissions.has(forbidden), `Manifest 不得声明 ${forbidden}`);
  }
});

test('Manifest 注册定时组件与深链白名单/shortcuts 元数据', () => {
  const manifest = read(MANIFEST);

  const boot = componentBlock(manifest, 'receiver', '.schedule.ScheduleBootReceiver');
  assert.match(boot, /android:exported="false"/);
  assert.match(boot, /android\.intent\.action\.BOOT_COMPLETED/);

  const alarm = componentBlock(manifest, 'receiver', '.schedule.ScheduleAlarmReceiver');
  assert.match(alarm, /android:exported="false"/);

  const service = componentBlock(manifest, 'service', '.schedule.ScheduleHeadlessService');
  assert.match(service, /android:foregroundServiceType="shortService"/);
  assert.match(service, /android:exported="false"/);

  assert.match(manifest, /android:scheme="xpeng"\s+android:host="schedule"\s+android:path="\/trigger"/);
  assert.match(manifest, /android:name="android\.app\.shortcuts"\s+android:resource="@xml\/shortcuts"/);
  assert.ok(existsSync(join(ANDROID_MAIN, 'res/xml/shortcuts.xml')));
  const shortcuts = read(join(ANDROID_MAIN, 'res/xml/shortcuts.xml'));
  assert.match(shortcuts, /<shortcuts\b/);
  assert.match(shortcuts, /com\.logiconsole\.xpcarinfo\.MainActivity/);
});

test('ScheduleHeadlessService 含 90s 超时常量与 onTimeout 收摊逻辑', () => {
  const source = read(
    join(ANDROID_MAIN, 'java/com/logiconsole/xpcarinfo/schedule/ScheduleHeadlessService.kt'),
  );
  assert.match(source, /const val TIMEOUT_MS = 90_000L/);
  assert.match(source, /const val TASK_KEY = "XpengScheduleTask"/);
  assert.match(source, /override fun onTimeout\(startId: Int\)/);
  assert.match(source, /stopSelf\(startId\)/);
  assert.match(source, /startForeground\(/);
  assert.match(source, /FOREGROUND_SERVICE_TYPE_SHORT_SERVICE/);
  assert.match(source, /recordStatus\(/);
  // 无效入参不启动任务且不申请自定义 WakeLock。
  assert.match(source, /if \(intent == null \|\| taskId.isEmpty\(\)\)/);
  assert.doesNotMatch(source, /newWakeLock/);
});

test('ScheduleAlarmScheduler 用唯一 data URI 避免 taskId hashCode 碰撞', () => {
  const source = read(
    join(ANDROID_MAIN, 'java/com/logiconsole/xpcarinfo/schedule/ScheduleAlarmScheduler.kt'),
  );
  assert.match(source, /xpeng-internal:\/\/alarm/);
  const triggerStart = source.indexOf('private fun triggerPendingIntent');
  const triggerBody = source.slice(triggerStart, triggerStart + 600);
  assert.match(triggerBody, /data = alarmUri\(entry\.taskId\)/);
  const cancelStart = source.indexOf('fun cancel(');
  const cancelBody = source.slice(cancelStart, cancelStart + 500);
  assert.match(cancelBody, /data = alarmUri\(taskId\)/);
});

test('XpengNetPackage 注册 XpengScheduleModule', () => {
  const source = read(
    join(ANDROID_MAIN, 'java/com/logiconsole/xpcarinfo/bridge/XpengNetPackage.kt'),
  );
  assert.match(source, /import com\.logiconsole\.xpcarinfo\.schedule\.XpengScheduleModule/);
  assert.match(source, /XpengScheduleModule\(ctx\)/);
});

test('XpengScheduleModule 暴露约定方法与 SecureRandom CSPRNG', () => {
  const source = read(
    join(ANDROID_MAIN, 'java/com/logiconsole/xpcarinfo/schedule/XpengScheduleModule.kt'),
  );
  for (const method of [
    'syncAlarms',
    'upsertAlarm',
    'cancelAlarm',
    'getReliabilityStatus',
    'openExactAlarmSettings',
    'openBatterySettings',
    'openNotificationSettings',
    'notify',
    'consumePendingDeepLink',
    'generateSecureToken',
    'randomBytesHex',
  ]) {
    assert.match(source, new RegExp(`fun ${method}\\(`), `XpengScheduleModule 缺少 ${method}`);
  }
  const crypto = read(
    join(ANDROID_MAIN, 'java/com/logiconsole/xpcarinfo/schedule/ScheduleCrypto.kt'),
  );
  assert.match(crypto, /java\.security\.SecureRandom/);
  assert.match(crypto, /MessageDigest\.isEqual/);
  assert.doesNotMatch(crypto, /Math\.random/);
});

test('MainActivity 在 onCreate/onNewIntent 接入 ScheduleDeepLinkInbox.handleIntent', () => {
  const source = read(join(ANDROID_MAIN, 'java/com/logiconsole/xpcarinfo/MainActivity.kt'));
  assert.match(source, /import com\.logiconsole\.xpcarinfo\.schedule\.ScheduleDeepLinkInbox/);
  const onCreateStart = source.indexOf('override fun onCreate');
  const onNewIntentStart = source.indexOf('override fun onNewIntent');
  assert.ok(onCreateStart >= 0 && onNewIntentStart > onCreateStart);
  const onCreateBody = source.slice(onCreateStart, onNewIntentStart);
  const onNewIntentBody = source.slice(onNewIntentStart);
  assert.match(onCreateBody, /ScheduleDeepLinkInbox\.handleIntent\(this, intent\)/);
  assert.match(onNewIntentBody, /ScheduleDeepLinkInbox\.handleIntent\(this, intent\)/);
  // onNewIntent 必须先入队再 super.onNewIntent，避免 RN Linking 先读到 null。
  const inboxIndex = onNewIntentBody.indexOf('ScheduleDeepLinkInbox.handleIntent(this, intent)');
  const superIndex = onNewIntentBody.indexOf('super.onNewIntent(intent)');
  assert.ok(inboxIndex >= 0 && superIndex >= 0 && inboxIndex < superIndex);
  // 不得破坏现有 AdbShareInbox 接线。
  assert.match(onCreateBody, /AdbShareInbox\.handleIntent\(this, intent\)/);
  assert.match(onNewIntentBody, /AdbShareInbox\.handleIntent\(this, intent\)/);
});

test('备份与设备迁移规则均排除 xpeng_schedule.xml', () => {
  const backup = read(join(ANDROID_MAIN, 'res/xml/backup_rules.xml'));
  assert.match(backup, /<exclude domain="sharedpref" path="xpeng_schedule\.xml" \/>/);

  const extraction = read(join(ANDROID_MAIN, 'res/xml/data_extraction_rules.xml'));
  const cloudStart = extraction.indexOf('<cloud-backup>');
  const cloudEnd = extraction.indexOf('</cloud-backup>');
  const transferStart = extraction.indexOf('<device-transfer>');
  const transferEnd = extraction.indexOf('</device-transfer>');
  assert.ok(cloudStart >= 0 && cloudEnd > cloudStart);
  assert.ok(transferStart > cloudEnd && transferEnd > transferStart);
  const excludePattern = /<exclude domain="sharedpref" path="xpeng_schedule\.xml" \/>/;
  assert.match(extraction.slice(cloudStart, cloudEnd), excludePattern);
  assert.match(extraction.slice(transferStart, transferEnd), excludePattern);
});

test('index.js 注册定时任务 Headless 入口且先于 App 加载', () => {
  const index = read(join(APP, 'index.js'));
  assert.match(index, /require\('\.\/src\/core\/schedule-task'\);/);
  const scheduleIndex = index.indexOf("require('./src/core/schedule-task')");
  const appIndex = index.indexOf("require('./App')");
  assert.ok(scheduleIndex >= 0 && appIndex >= 0 && scheduleIndex < appIndex);
  const task = read(join(APP, 'src/core/schedule-task.ts'));
  assert.match(task, /AppRegistry\.registerHeadlessTask\('XpengScheduleTask'/);
  assert.match(task, /from '\.\/schedule-task-registry\.ts'/);
  assert.match(task, /runScheduleTask\(payload\)/);
});

test('native.ts 未被修改，native-schedule.ts 不深导 ai-contracts', () => {
  const changed = execFileSync(
    'git',
    ['status', '--porcelain', '--', 'apps/mobile/src/core/native.ts'],
    { cwd: ROOT, encoding: 'utf8' },
  ).trim();
  assert.equal(changed, '', 'native.ts 不允许被修改');

  const nativeSchedule = read(join(APP, 'src/core/native-schedule.ts'));
  const imports = importsOf(nativeSchedule);
  assert.ok(!imports.some((spec) => spec.includes('ai-contracts')), 'native-schedule 不得深导 ai-contracts');
  assert.ok(!imports.includes('./native') && !imports.includes('./native.ts'));
  assert.match(nativeSchedule, /NativeScheduleBridge/);
  assert.match(nativeSchedule, /scheduleAlarm/);
  assert.match(nativeSchedule, /cancelAllAlarms/);
  assert.match(nativeSchedule, /secureRandomBytes/);
  assert.match(nativeSchedule, /E_NO_CSPRNG/);
  assert.doesNotMatch(nativeSchedule, /Math\.random/);
});

test('native-schedule 运行时：syncAlarms([]) 不短路并透传全量清理', async () => {
  let calledWith: unknown = null;
  __setScheduleNativeForTest(() => ({
    syncAlarms: async (alarms: Array<Record<string, unknown>>) => {
      calledWith = alarms;
      return { scheduled: 0, exact: 0, inexact: 0, failed: 0, removed: 2, degraded: false };
    },
  } as never));
  try {
    const result = await syncAlarms([]);
    assert.deepEqual(calledWith, []);
    assert.equal(result.removed, 2);
  } finally {
    __setScheduleNativeForTest(null);
  }
});

test('native-schedule 运行时：scheduleAlarm 走单条 upsert 而非全量 syncAlarms', async () => {
  const calls: string[] = [];
  let upserted: Record<string, unknown> | null = null;
  __setScheduleNativeForTest(() => ({
    upsertAlarm: async (alarm: Record<string, unknown>) => {
      calls.push('upsert');
      upserted = alarm;
      return { scheduled: 1, exact: 1, inexact: 0, failed: 0, removed: 0, degraded: false };
    },
    syncAlarms: async () => {
      calls.push('sync');
      return null;
    },
  } as never));
  try {
    await nativeScheduleBridge.scheduleAlarm({
      taskId: 'task-1',
      triggerAt: 1_800_000_000_000,
      slot: '2027-01-02T07:30',
      title: 'title',
    });
    assert.deepEqual(calls, ['upsert']);
    assert.equal(upserted!.taskId, 'task-1');
    assert.equal(upserted!.enabled, true);
  } finally {
    __setScheduleNativeForTest(null);
  }
});

test('native-schedule 运行时：无原生且无 crypto.getRandomValues 时 fail-closed 抛 E_NO_CSPRNG', () => {
  __setScheduleNativeForTest(() => null);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    assert.throws(
      () => secureRandomBytes(16),
      (error: unknown) =>
        error instanceof Error && (error as { code?: string }).code === 'E_NO_CSPRNG',
    );
  } finally {
    if (descriptor) {
      Object.defineProperty(globalThis, 'crypto', descriptor);
    } else {
      delete (globalThis as { crypto?: unknown }).crypto;
    }
    __setScheduleNativeForTest(null);
  }
});

test('T1 静态接线守卫：升级恢复/轮询接收器/手机原生模块/转发方法', () => {
  const manifest = read(MANIFEST);
  const boot = componentBlock(manifest, 'receiver', '.schedule.ScheduleBootReceiver');
  assert.match(boot, /android\.intent\.action\.MY_PACKAGE_REPLACED/);
  const polling = componentBlock(manifest, 'receiver', '.schedule.PollingAlarmReceiver');
  assert.match(polling, /android:exported="false"/);
  const permissions = manifestPermissionNames(manifest);
  assert.ok(!permissions.has('android.permission.ACCESS_BACKGROUND_LOCATION'));
  assert.ok(!permissions.has('android.permission.USE_EXACT_ALARM'));

  const pkg = read(
    join(ANDROID_MAIN, 'java/com/logiconsole/xpcarinfo/bridge/XpengNetPackage.kt'),
  );
  assert.match(pkg, /import com\.logiconsole\.xpcarinfo\.schedule\.XpengPhoneEventModule/);
  assert.match(pkg, /XpengPhoneEventModule\(ctx\)/);

  const nativeSchedule = read(join(APP, 'src/core/native-schedule.ts'));
  assert.match(nativeSchedule, /XpengPhoneEvent/);
  assert.match(nativeSchedule, /resolvePhoneEventNative/);

  const module = read(
    join(ANDROID_MAIN, 'java/com/logiconsole/xpcarinfo/schedule/XpengScheduleModule.kt'),
  );
  assert.match(module, /fun reportBleEvent\(/);
  assert.match(module, /BleAutomationHandler\.handle\(/);
  assert.match(module, /fun schedulePoll\(/);
  assert.match(module, /fun cancelPoll\(/);
  assert.match(module, /fun getPollStatus\(/);
  assert.match(module, /PollingAutomationHandler\.schedulePoll\(/);
  assert.match(module, /PollingAutomationHandler\.cancelPoll\(/);
  assert.match(module, /PollingAutomationHandler\.getPollStatus\(/);

  const pollingReceiver = read(
    join(ANDROID_MAIN, 'java/com/logiconsole/xpcarinfo/schedule/PollingAlarmReceiver.kt'),
  );
  assert.match(pollingReceiver, /PollingAutomationHandler\.onPoll\(/);
});

test('native-schedule 运行时：原生 SecureRandom 字节透传', () => {
  __setScheduleNativeForTest(() => ({
    randomBytesHex: (byteLength: number) => 'ab'.repeat(byteLength),
  } as never));
  try {
    const bytes = secureRandomBytes(4);
    assert.deepEqual([...bytes], [0xab, 0xab, 0xab, 0xab]);
  } finally {
    __setScheduleNativeForTest(null);
  }
});
