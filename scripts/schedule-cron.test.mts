import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CRON_PRESETS,
  SCHEDULE_CRON_ERROR_CODES,
  describeCronExpression,
  getNextCronOccurrences,
  nextCronTriggerAt,
  parseCronExpression,
} from '../apps/mobile/src/ui/schedule/schedule-cron.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const vectors = JSON.parse(
  readFileSync(join(ROOT, 'packages/protocol/src/schedule-cron-vectors.json'), 'utf8'),
) as {
  validVectors: Array<{
    id: string;
    expr: string;
    timeZone: string;
    afterMillis: number;
    expectedNextMillis: number;
    expectedNext3Millis?: number[];
  }>;
  invalidVectors: Array<{
    id: string;
    expr: string;
    expectedError: string;
    timeZone?: string;
    afterMillis?: number;
  }>;
};

test('Cron 共享向量：全部 validVectors 解析、下一次触发与最近 3 次完全一致', () => {
  assert.equal(vectors.validVectors.length, 20);
  for (const vector of vectors.validVectors) {
    const parsed = parseCronExpression(vector.expr);
    assert.equal(parsed.ok, true, `${vector.id} 应解析成功`);
    const next = nextCronTriggerAt(vector.expr, vector.afterMillis, vector.timeZone);
    assert.equal(next, vector.expectedNextMillis, `${vector.id} expectedNextMillis 不一致`);
    if (vector.expectedNext3Millis) {
      const next3 = getNextCronOccurrences(vector.expr, vector.afterMillis, 3, vector.timeZone);
      assert.deepEqual(next3, vector.expectedNext3Millis, `${vector.id} expectedNext3Millis 不一致`);
    }
  }
});

test('Cron 共享向量：全部 invalidVectors 返回统一错误码，6 个错误码全覆盖', () => {
  assert.equal(vectors.invalidVectors.length, 35);
  const seen = new Set<string>();
  for (const vector of vectors.invalidVectors) {
    const parsed = parseCronExpression(vector.expr);
    assert.equal(parsed.ok, false, `${vector.id} 应解析失败`);
    if (!parsed.ok) {
      assert.equal(parsed.code, vector.expectedError, `${vector.id} 错误码不一致`);
      assert.ok(parsed.message.length > 0, `${vector.id} 必须有中文错误提示`);
      seen.add(parsed.code);
    }
    if (vector.timeZone && typeof vector.afterMillis === 'number') {
      assert.equal(
        nextCronTriggerAt(vector.expr, vector.afterMillis, vector.timeZone),
        null,
        `${vector.id} 无触发时刻应返回 null`,
      );
    }
  }
  assert.deepEqual([...seen].sort(), [...SCHEDULE_CRON_ERROR_CODES].sort());
});

test('Cron 中文描述：常见模式输出简洁准确人话', () => {
  assert.equal(describeCronExpression('0 7 * * 1-5'), '工作日 07:00');
  assert.equal(describeCronExpression('30 22 * * *'), '每天 22:30');
  assert.equal(describeCronExpression('*/15 * * * *'), '每 15 分钟');
  assert.equal(describeCronExpression('0 8 1 * *'), '每月 1 日 08:00');
  assert.equal(describeCronExpression('0 9 * * 1'), '每周一 09:00');
  assert.equal(describeCronExpression('0 23 * * 0,6'), '周末 23:00');
  const union = describeCronExpression('0 12 13 * 5');
  assert.match(union, /13 日/);
  assert.match(union, /周五/);
  assert.match(union, /12:00/);
  assert.match(describeCronExpression('not-a-cron'), /无效/);
});

test('Cron 快捷示例：全部合法且可预览最近 3 次触发', () => {
  const required = [
    '0 7 * * 1-5',
    '30 22 * * *',
    '0 23 * * 0,6',
    '*/15 * * * *',
    '0 8 1 * *',
    '0 9 * * 1',
  ];
  const exprs = CRON_PRESETS.map((preset) => preset.expr);
  for (const expr of required) assert.ok(exprs.includes(expr), `缺少快捷示例 ${expr}`);
  const after = 1772753400000;
  for (const preset of CRON_PRESETS) {
    assert.equal(parseCronExpression(preset.expr).ok, true, `${preset.id} 必须合法`);
    const next3 = getNextCronOccurrences(preset.expr, after, 3, 'Asia/Shanghai');
    assert.equal(next3.length, 3, `${preset.id} 应预览 3 次`);
    assert.ok(next3[0]! > after);
    assert.ok(next3[1]! > next3[0]!);
    assert.ok(next3[2]! > next3[1]!);
    assert.ok(describeCronExpression(preset.expr).length > 0);
  }
});

test('P1-5：复合小时步长不输出 NaN；超过 8 个时间点截断并带「等」', () => {
  const compound = describeCronExpression('0 */2,*/3 * * *');
  assert.doesNotMatch(compound, /NaN/);
  assert.match(compound, /等/);
  assert.match(compound, /00:00/);
  assert.match(compound, /02:00/);

  const weekdaySteps = describeCronExpression('*/15 * * * 1-5');
  assert.doesNotMatch(weekdaySteps, /NaN/);
  assert.match(weekdaySteps, /等/);
  assert.match(weekdaySteps, /00:00/);

  const hourRange = describeCronExpression('0 8-20 * * *');
  assert.doesNotMatch(hourRange, /NaN/);
  assert.match(hourRange, /等/);
  assert.match(hourRange, /08:00/);
  assert.match(hourRange, /15:00/);
  assert.doesNotMatch(hourRange, /16:00/);

  assert.equal(describeCronExpression('0 */2 * * *'), '每 2 小时整点');
});

test('P1-7：23:58 每分钟 Cron 快剪将 formatToParts 从千余次降到个位数', () => {
  const original = Intl.DateTimeFormat.prototype.formatToParts;
  let calls = 0;
  Intl.DateTimeFormat.prototype.formatToParts = function (...args: Parameters<Intl.DateTimeFormat['formatToParts']>) {
    calls += 1;
    return original.apply(this, args);
  };
  try {
    const after = new Date(2026, 0, 5, 23, 58, 0).getTime();
    const expected = new Date(2026, 0, 5, 23, 59, 0).getTime();
    calls = 0;
    assert.equal(nextCronTriggerAt('* * * * *', after), expected);
    assert.ok(calls <= 5, `下一次触发的 formatToParts 次数 ${calls} 应远小于千次`);
    calls = 0;
    assert.equal(nextCronTriggerAt('* * * * *', after, 'Asia/Shanghai'), expected);
    assert.ok(calls <= 5, `显式时区的 formatToParts 次数 ${calls} 应远小于千次`);
    calls = 0;
    const occurrences = getNextCronOccurrences('* * * * *', after, 3);
    assert.deepEqual(occurrences, [
      expected,
      new Date(2026, 0, 6, 0, 0, 0).getTime(),
      new Date(2026, 0, 6, 0, 1, 0).getTime(),
    ]);
    assert.ok(calls <= 15, `最近 3 次的 formatToParts 次数 ${calls} 应远小于千次`);
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = original;
  }
});

test('P1-7：本机时区下 Intl 不可用或抛错时兜底 JS Date 墙钟而非 UTC/null', () => {
  const intlHolder = Intl as unknown as { DateTimeFormat: unknown };
  const originalDateTimeFormat = Intl.DateTimeFormat;
  const after = new Date(2026, 0, 5, 23, 58, 30).getTime();
  const expected = new Date(2026, 0, 5, 23, 59, 0).getTime();
  const expectedNext = new Date(2026, 0, 6, 0, 0, 0).getTime();
  try {
    intlHolder.DateTimeFormat = function IntlUnavailable() {
      throw new Error('Intl unavailable');
    };
    assert.equal(nextCronTriggerAt('* * * * *', after), expected);
    assert.deepEqual(getNextCronOccurrences('* * * * *', after, 2), [expected, expectedNext]);

    intlHolder.DateTimeFormat = undefined;
    assert.equal(nextCronTriggerAt('* * * * *', after), expected);
    assert.deepEqual(getNextCronOccurrences('* * * * *', after, 2), [expected, expectedNext]);
  } finally {
    intlHolder.DateTimeFormat = originalDateTimeFormat;
  }
});
