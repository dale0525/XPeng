/**
 * `status-freshness.ts` 既有行为回归（防闪回状态机不改动其契约）：
 * 查询回执永远采纳、回执后的迟到推送窗口、msg_id 去重、两段回执终结判据。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IPUSH_WINDOW_MS,
  SEEN_PUSH_LIMIT,
  acceptPush,
  statusReplySettles,
} from '../packages/protocol/src/status-freshness.ts';

test('查询回执永远采纳，即使在忽略窗口内', () => {
  assert.equal(acceptPush({ isReply: true, msgId: 'm1', now: 0, ignoreUntil: 0, seen: new Set() }), true);
  assert.equal(acceptPush({ isReply: true, msgId: 'm1', now: 500, ignoreUntil: 1_000, seen: new Set() }), true);
});

test('回执窗口内到达的旧快照推送被丢弃，窗口外恢复采纳', () => {
  const replyAt = 1_000_000;
  const ignoreUntil = replyAt + IPUSH_WINDOW_MS;
  assert.ok(IPUSH_WINDOW_MS > 3_190);
  assert.equal(
    acceptPush({ isReply: false, msgId: 'old', now: replyAt + 3_190, ignoreUntil, seen: new Set() }),
    false,
  );
  assert.equal(
    acceptPush({ isReply: false, msgId: 'new', now: ignoreUntil + 1, ignoreUntil, seen: new Set() }),
    true,
  );
});

test('同一 msg_id 只采纳一次，空 msg_id 不去重，去重集合有上限', () => {
  const seen = new Set<string>();
  assert.equal(acceptPush({ isReply: false, msgId: 'n1', now: 0, ignoreUntil: 0, seen }), true);
  assert.equal(acceptPush({ isReply: false, msgId: 'n1', now: 60_000, ignoreUntil: 0, seen }), false);
  assert.equal(acceptPush({ isReply: false, msgId: '', now: 0, ignoreUntil: 0, seen }), true);
  assert.equal(acceptPush({ isReply: false, msgId: '', now: 1, ignoreUntil: 0, seen }), true);

  const bounded = new Set<string>();
  for (let i = 0; i < SEEN_PUSH_LIMIT; i++) {
    assert.equal(acceptPush({ isReply: false, msgId: `id-${i}`, now: 0, ignoreUntil: 0, seen: bounded }), true);
  }
  assert.ok(bounded.size <= SEEN_PUSH_LIMIT);
  assert.equal(acceptPush({ isReply: false, msgId: 'after', now: 0, ignoreUntil: 0, seen: bounded }), true);
});

test('st=19 只有带 instant 的回执才终结等待', () => {
  assert.equal(statusReplySettles({ ok: true, echo: { msg: '成功', code: 200, digital_vehicle: {} } }), false);
  assert.equal(statusReplySettles({ ok: true, echo: { msg: '成功', code: 200, instant: {}, interval: {} } }), true);
  assert.equal(statusReplySettles({ ok: false, echo: { code: 500 } }), true);
  assert.equal(statusReplySettles({ ok: true, echo: null }), true);
  assert.equal(statusReplySettles({ ok: true, echo: undefined }), true);
});
