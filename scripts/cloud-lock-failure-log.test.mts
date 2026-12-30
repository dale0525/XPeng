/**
 * 自动闭锁云端回退失败诊断日志：脱敏返回码/拒因/错误分类 + 接线契约。
 *
 * 覆盖：
 * - 服务端拒绝（车辆返回 code：原因）保留 code 与脱敏短拒因；
 * - 超时 / offline / switched / transport 等错误分类；
 * - 拒因只保留白名单可信短语/安全短码，其余敏感形态统一 redacted；
 * - Basic/Bearer、转义 token、键值凭据、裸坐标、控制字符一律拒绝泄漏；
 * - 未知原始 error 与完整 echo 绝不落日志；
 * - App.tsx 的云端闭锁回调确实调用日志函数且仍返回 r.ok（行为/重试不变）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cloudLockFailureLogLine,
  createRedactor,
} from '../packages/protocol/src/diagnostic-log.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const redactor = createRedactor('cloud-lock-test-salt');

const VIN = 'LDC61A2A1NG654321';
const ACCESS_TOKEN = 'at_' + 'e3b0c44298fc1c14';
const MOBILE = '13812345678';

test('rejected result keeps safe numeric code and short reason', () => {
  const line = cloudLockFailureLogLine(redactor, {
    error: '车辆返回 40101：车辆已启动',
    echo: { code: 40101, msg: '车辆已启动', secretField: '不打印' },
  });
  assert.equal(line, 'cloudlockfail kind=rejected code=40101 reason=车辆已启动');
  assert.ok(!line.includes('不打印'), line);
});

test('reason is redacted and raw echo body never leaks', () => {
  const longReason =
    `token=${ACCESS_TOKEN} vin=${VIN} mobile=${MOBILE} ` +
    'Authorization: Bearer ' + ACCESS_TOKEN + ' ' +
    '敏感信息'.repeat(60);
  const line = cloudLockFailureLogLine(redactor, {
    error: `车辆返回 500：${longReason}`,
    echo: { code: 500, msg: longReason, vin: VIN, token: ACCESS_TOKEN, body: 'full raw body' },
  });
  assert.equal(line, 'cloudlockfail kind=rejected code=500 reason=redacted');
  for (const raw of [VIN, ACCESS_TOKEN, MOBILE, 'Bearer ' + ACCESS_TOKEN, 'full raw body', 'Authorization']) {
    assert.ok(!line.includes(raw), `日志泄漏原文「${raw}」：${line}`);
  }
  assert.ok(Array.from(line).length <= 110, `日志未截断：${line}`);

  const unknown = cloudLockFailureLogLine(redactor, {
    error: `boom token=${ACCESS_TOKEN} vin=${VIN}`,
  });
  assert.equal(unknown, 'cloudlockfail kind=error');
  assert.ok(!unknown.includes(ACCESS_TOKEN) && !unknown.includes(VIN));
});

test('reason is redacted when echo is absent and error tail is unsafe', () => {
  const line = cloudLockFailureLogLine(redactor, {
    error: `车辆返回 403：token=${ACCESS_TOKEN} 拒绝`,
  });
  assert.equal(line, 'cloudlockfail kind=rejected code=403 reason=redacted');
  assert.ok(!line.includes(ACCESS_TOKEN), line);
});

test('sensitive rejection reason shapes are replaced with stable redacted', () => {
  const unsafeReasons = [
    'Basic ' + 'abc123',
    'Bearer ' + 'abc.def.sig',
    '\\"token\\":\\"abc123\\"',
    '{"access_token":"abc123"}',
    'access_token=abc123',
    'refresh_token: abc123',
    'Authorization: Basic ' + 'abc123',
    '31.2304,121.4737',
    'lat=31.2304 lon=121.4737',
    '31.2304 121.4737',
    '车辆已启动\r\n注入',
    '车辆已启动\x00注入',
    '车辆已启动\x1b[31m',
    '车辆已启动\u0085下一行',
    '车主张三请回电',
    '敏感信息'.repeat(30),
  ];
  for (const raw of unsafeReasons) {
    const line = cloudLockFailureLogLine(redactor, {
      error: '车辆返回 500：x',
      echo: { code: 500, msg: raw },
    });
    assert.equal(line, 'cloudlockfail kind=rejected code=500 reason=redacted', `未拦截拒因：${JSON.stringify(raw)} -> ${line}`);
    for (const piece of ['Basic', 'Bearer', 'abc123', '31.2304', '121.4737', '张三', '注入', '\x1b', '\u0085']) {
      assert.ok(!line.includes(piece), `日志泄漏「${piece}」：${line}`);
    }
  }
});

test('bare synthetic underscore token and arbitrary underscore codes are redacted', () => {
  for (const raw of [ACCESS_TOKEN, 'ACCESS_TOKEN', 'ARBITRARY_UNDERSCORE_CODE']) {
    const line = cloudLockFailureLogLine(redactor, {
      error: '车辆返回 500：x',
      echo: { code: 500, msg: raw },
    });
    assert.equal(line, 'cloudlockfail kind=rejected code=500 reason=redacted', `下划线串泄漏：${raw}`);
    assert.ok(!line.includes(raw), `日志泄漏原文「${raw}」：${line}`);
    const tail = cloudLockFailureLogLine(redactor, { error: `车辆返回 500：${raw}` });
    assert.equal(tail, 'cloudlockfail kind=rejected code=500 reason=redacted');
  }
});

test('trusted short phrases, safe codes and numeric codes are preserved', () => {
  const safeReasons = ['车门未关', '超时', '限流', '车辆已启动', 'RATE_LIMITED', 'DOOR_OPEN', 'timeout'];
  for (const reason of safeReasons) {
    assert.equal(
      cloudLockFailureLogLine(redactor, {
        error: `车辆返回 403：${reason}`,
        echo: { code: 403, msg: reason },
      }),
      `cloudlockfail kind=rejected code=403 reason=${reason}`,
    );
  }
  assert.equal(
    cloudLockFailureLogLine(redactor, { error: '车辆返回 40101：车门未关' }),
    'cloudlockfail kind=rejected code=40101 reason=车门未关',
  );
  assert.equal(
    cloudLockFailureLogLine(redactor, { error: '车辆返回 503：请求过于频繁' }),
    'cloudlockfail kind=rejected code=503 reason=请求过于频繁',
  );
});

test('error classifications stay short and safe', () => {
  assert.equal(
    cloudLockFailureLogLine(redactor, { error: '车辆未回执（超时）' }),
    'cloudlockfail kind=timeout',
  );
  assert.equal(
    cloudLockFailureLogLine(redactor, { error: '连接未就绪' }),
    'cloudlockfail kind=offline',
  );
  assert.equal(
    cloudLockFailureLogLine(redactor, { error: '车辆已切换' }),
    'cloudlockfail kind=switched',
  );
  assert.equal(
    cloudLockFailureLogLine(redactor, { error: 'mqtt publish failed: socket closed' }),
    'cloudlockfail kind=transport',
  );
  assert.equal(
    cloudLockFailureLogLine(redactor, { error: 'HTTP 503 upstream unavailable' }),
    'cloudlockfail kind=transport http=503',
  );
});

test('App cloud lock callback logs sanitized failure and still returns r.ok', () => {
  const app = readFileSync(join(ROOT, 'apps/mobile/App.tsx'), 'utf8');
  const start = app.indexOf('bleLink.setCloudLockFallback(');
  assert.ok(start > 0, '找不到云端闭锁回调');
  const returnAt = app.indexOf('return r.ok;', start);
  assert.ok(returnAt > start, '找不到云端闭锁回调返回');
  const block = app.slice(start, returnAt + 'return r.ok;'.length);
  assert.match(block, /if \(!r\.ok\) diagLog\(cloudLockFailureLogLine\(redactor, r\)\);/);
  assert.match(block, /return r\.ok;/);
});
