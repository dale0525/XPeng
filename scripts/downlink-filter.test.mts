/**
 * MQTT 下行 vin 过滤的契约：多车串车的红线。
 *
 * 订阅主题按账号（`Xmart/Msg/User/<uid>`），两辆车的回执与推送走同一批主题。只按
 * `msg_ref` 配对、不看 vin，就会把 B 车的锁态/窗户状态合并进 A 车的界面——用户看到
 * 「B 车窗户开着」，操作的是 A 车。这个测试逐条钉住「什么必须丢、什么必须收」。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideDownlinkVin } from '../packages/protocol/src/downlink-filter.ts';

const CURRENT = 'LDC61A2A1NG123456';
const OTHER = 'LDC61A2A1NG654321';

test('a message for the active vehicle is accepted and marked matched', () => {
  assert.deepEqual(decideDownlinkVin(CURRENT, CURRENT), {
    hasVin: true,
    matchedCurrent: true,
    accept: true,
  });
});

test('a message for another vehicle is dropped, never merged', () => {
  assert.deepEqual(decideDownlinkVin(OTHER, CURRENT), {
    hasVin: true,
    matchedCurrent: false,
    accept: false,
  });
});

test('a message without vin keeps the legacy path alive', () => {
  // 老车型/部分回执确实没有 vin 字段。一刀切丢弃会把合法报文全部误杀，
  // 表现为「车况永远不更新」——比串车更难查。
  for (const missing of [undefined, null, '', '   ', 42, {}, []]) {
    const decision = decideDownlinkVin(missing, CURRENT);
    assert.equal(decision.accept, true, `missing=${String(missing)}`);
    assert.equal(decision.hasVin, false);
    assert.equal(decision.matchedCurrent, false);
  }
});

test('an unknown active vin does not accept a vin-bearing message', () => {
  // 断开状态（vin 已清空）时仍有迟到的旧车报文：没有「当前车」可比，不能采纳。
  for (const current of ['', '   ', undefined, null]) {
    assert.equal(decideDownlinkVin(OTHER, current).accept, false, `current=${String(current)}`);
  }
});

test('whitespace around vin is ignored, so a stray newline is not a foreign car', () => {
  assert.equal(decideDownlinkVin(`\n${CURRENT} `, CURRENT).accept, true);
  assert.equal(decideDownlinkVin(CURRENT, ` ${CURRENT}\t`).accept, true);
});

test('vin is never substring-matched', () => {
  // 防止「前缀相等就算同一辆」这类实现错误：尾号不同的两辆车必须判为异车。
  assert.equal(decideDownlinkVin(CURRENT.slice(0, -1), CURRENT).accept, false);
  assert.equal(decideDownlinkVin(`${CURRENT}X`, CURRENT).accept, false);
});