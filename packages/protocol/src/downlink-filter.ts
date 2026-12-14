/**
 * MQTT 下行报文该不该收：纯函数，多车串车防线的第一道闸门。
 *
 * broker 的订阅主题是**按账号**（`Xmart/Msg/User/<uid>`），不是按车。账号下有两辆车
 * 时，两辆车的回执与主动推送都走同一批主题；只按 `msg_ref` 配对、只看内容，就会把
 * 另一辆车的锁态/电量合并进当前界面——用户看到的是「B 车窗户开着」，实际操作的是 A 车。
 *
 * 因此每一条下行都必须先做 vin 判定：
 *
 * - `msg.vin` 非空且等于当前活跃 vin → 收；
 * - `msg.vin` 非空且不等于当前活跃 vin → **丢弃**，绝不合并、绝不通知界面、绝不刷新组件；
 * - `msg.vin` 缺失（空/非字符串）→ 收，保持既有兼容逻辑：老车型的部分回执确实没有
 *   这个字段，一刀切会把合法报文全部误杀。
 *
 * 判定只做「相等 / 不等」：vin 大小写不做归一（车架号标准是大写，服务端原样下发），
 * 只 trim 首尾空白，避免报文里混进换行导致恒判为异车。
 */
export interface DownlinkVinDecision {
  /** 报文里是否带了一个可用的 vin。 */
  hasVin: boolean;
  /** 是否与当前活跃车的 vin 相等（无 vin 时为 false）。 */
  matchedCurrent: boolean;
  /** 最终是否采纳这条报文。 */
  accept: boolean;
}

export function normalizeDownlinkVin(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param msgVin     下行报文里的 `vin`（可能是 undefined）
 * @param currentVin 当前活跃车的 vin；断开状态为空串
 */
export function decideDownlinkVin(msgVin: unknown, currentVin: unknown): DownlinkVinDecision {
  const incoming = normalizeDownlinkVin(msgVin);
  const current = normalizeDownlinkVin(currentVin);
  const hasVin = incoming !== '';
  if (!hasVin) {
    // 无 vin 的报文只能按「没有证据说明它是别的车」处理，不能主动误杀。
    return { hasVin: false, matchedCurrent: false, accept: true };
  }
  const matchedCurrent = current !== '' && incoming === current;
  return { hasVin: true, matchedCurrent, accept: matchedCurrent };
}