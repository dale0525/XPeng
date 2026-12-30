/**
 * Android 早到 onMtuChanged 修复的原生接线静态契约（动态状态机由 Kotlin JVM 单测覆盖）。
 *
 * 钉住：
 * - 早到 onMtuChanged 不再直接 close("CCCD state missing")；
 * - V2 普通服务发现与 V3 onV3ServicesDiscovered 共用同一 MTU 推进入口；
 * - 有界兜底定时器可取消，关闭/重试/断连清理 MTU 状态；
 * - 新 connectGatt 前开启新代次。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const moduleSrc = readFileSync(
  join(
    ROOT,
    'apps/mobile/android/app/src/main/java/com/logiconsole/xpcarinfo/bridge/XpengBleModule.kt',
  ),
  'utf8',
);

test('V2 and V3 share the post-discovery MTU negotiation path', () => {
  const normalStart = moduleSrc.indexOf('override fun onServicesDiscovered(');
  const mtuStart = moduleSrc.indexOf('override fun onMtuChanged(');
  assert.ok(normalStart > 0 && mtuStart > normalStart);
  const normalBlock = moduleSrc.slice(normalStart, mtuStart);
  assert.match(normalBlock, /beginMtuNegotiation\(g\)/, 'V2 服务发现未走共用 MTU 入口');
  assert.ok(!normalBlock.includes('g.requestMtu(160)'), 'V2 仍在旧路径直接 requestMtu');

  const v3Start = moduleSrc.indexOf('private fun onV3ServicesDiscovered(');
  const v3End = moduleSrc.indexOf('private fun buildV3Result(', v3Start);
  assert.ok(v3Start > 0 && v3End > v3Start);
  const v3Block = moduleSrc.slice(v3Start, v3End);
  assert.match(v3Block, /beginMtuNegotiation\(g\)/, 'V3 服务发现未走共用 MTU 入口');
  assert.ok(!v3Block.includes('g.requestMtu(160)'), 'V3 仍在旧路径直接 requestMtu');
});

test('early onMtuChanged callback never closes for missing CCCD state', () => {
  const mtuStart = moduleSrc.indexOf('override fun onMtuChanged(');
  const descStart = moduleSrc.indexOf('override fun onDescriptorWrite(', mtuStart);
  assert.ok(mtuStart > 0 && descStart > mtuStart);
  const callback = moduleSrc.slice(mtuStart, descStart);
  assert.ok(!callback.includes('close("CCCD state missing")'), 'onMtuChanged 仍会因 CCCD 未就绪关闭');
  assert.match(callback, /mtu early cached/);
  assert.match(callback, /mtu early ignored/);
  assert.match(callback, /mtu duplicate ignored/);
});

test('MTU state and bounded timer are reset on close and new connect attempts', () => {
  const resetStart = moduleSrc.indexOf('fun resetMtuState()');
  assert.ok(resetStart > 0, '缺少 resetMtuState');
  const resetBlock = moduleSrc.slice(resetStart, resetStart + 350);
  assert.match(resetBlock, /clearMtuTimeout\(\)/);
  assert.match(resetBlock, /mtuNegotiator\.invalidate\(\)/);
  assert.match(resetBlock, /negotiatedMtu = -1/);

  const closeStart = moduleSrc.indexOf('fun close(reason: String)');
  const closeEnd = moduleSrc.indexOf('fun retryOnEstablishFailure', closeStart);
  assert.ok(moduleSrc.slice(closeStart, closeEnd).includes('resetMtuState()'), 'close 未清理 MTU 状态');
  const retryStart = moduleSrc.indexOf('fun retryOnEstablishFailure');
  const retryEnd = moduleSrc.indexOf('fun drain()', retryStart);
  assert.ok(moduleSrc.slice(retryStart, retryEnd).includes('resetMtuState()'), '重连重试未清理 MTU 状态');

  const attemptCount = (moduleSrc.match(/link\.beginMtuAttempt\(\)/g) ?? []).length;
  assert.equal(attemptCount, 3, '三类 connectGatt 都应开启新 MTU 代次');
  assert.match(moduleSrc.slice(retryStart, retryEnd), /beginMtuAttempt\(\)/, '重试 connectGatt 也应开启新代次');
  assert.match(moduleSrc, /MTU_REQUEST_TIMEOUT_MS/);
  assert.match(moduleSrc, /onTimeout\(epoch\)/);
  assert.match(moduleSrc, /handler\.removeCallbacks\(it\)/);
});

test('short fallback, security abort and safe release are wired', () => {
  const beginStart = moduleSrc.indexOf('fun beginMtuNegotiation(');
  const armStart = moduleSrc.indexOf('fun armMtuTimeout(', beginStart);
  const beginBlock = moduleSrc.slice(beginStart, armStart);
  assert.match(beginBlock, /BleMtuRequestFlow\.run\(mtuNegotiator\)/);
  assert.match(beginBlock, /if \(outcome\.shortFallback\) armMtuTimeout\(g\)/);
  const securityAt = beginBlock.indexOf('Kind.SECURITY_ABORT');
  const failedAt = beginBlock.indexOf('Kind.FAILED', securityAt);
  assert.ok(securityAt > 0 && failedAt > securityAt);
  const securityBlock = beginBlock.slice(securityAt, failedAt);
  assert.match(securityBlock, /close\(/, '权限异常必须安全关闭');
  assert.ok(!securityBlock.includes('submitCccd('), '权限异常后绝不能再写 CCCD');
  assert.match(moduleSrc, /BleSafeRelease\.release\(/);
  assert.match(moduleSrc, /configureMinUsableMtu\(BleMtuNegotiator\.MIN_VALID_MTU\)/);

  const profileStart = moduleSrc.indexOf('fun connectProfile(');
  const profileEnd = moduleSrc.indexOf('@ReactMethod fun connectV3(', profileStart);
  assert.ok(profileStart > 0 && profileEnd > profileStart, '找不到 connectProfile 区块');
  const profileBlock = moduleSrc.slice(profileStart, profileEnd);
  assert.match(profileBlock, /configureMinUsableMtu\(BleMtuNegotiator\.MIN_VALID_MTU\)/, '非车辆 connectProfile 必须保留 23 下限');
});
