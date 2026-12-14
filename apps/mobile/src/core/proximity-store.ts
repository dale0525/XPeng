/**
 * 单人/多车共用的「旧全局配置 → 按车分桶」迁移规则：纯函数，先定规则再落存储。
 *
 * 背景：靠近判距的开关、标定阈值、例外名单原先只有一份全局键（单车时代）。多车后
 * 必须按 vin 分桶，但**不能让单车老用户升级后丢配置**，也不能让第二辆车继承第一辆
 * 的标定值。两条要求彼此冲突，只能靠「首次读取时迁移一次，随后销毁旧键」来解：
 *
 * - 该车桶里已有值 → 以桶为准（迁移早已发生，或用户在新版本里改过）；
 * - 桶里没有、旧全局键有值 → 本次就用旧值，并写进该车桶 + 删除旧键：
 *   老用户零感知；此后第二辆车读到的旧键已是 null，只会拿到默认值；
 * - 两边都没有 → 用默认值，什么也不写。
 *
 * 写回与删除由调用方（`proximity-prefs.ts`）执行；这里只产出结论，便于单测覆盖
 * 「先迁移 A 车，再切 B 车」这种顺序相关的情形。
 */

export interface ScopedReadPlan {
  /** 本次生效的值；null 表示两边都没有，用代码默认值。 */
  value: string | null;
  /** 值从哪来：本车桶 / 旧全局键 / 都没有。 */
  source: 'scoped' | 'legacy' | 'none';
  /** 需要写进本车桶的值（仅首次从旧键继承时非 null）。 */
  write: string | null;
  /** 是否应删除旧全局键（避免下一辆车误继承）。 */
  clearLegacy: boolean;
}

/**
 * @param scoped 本车桶里的原始值（不存在/读失败按 null）
 * @param legacy 旧全局键里的原始值
 */
export function planScopedRead(
  scoped: string | null | undefined,
  legacy: string | null | undefined,
): ScopedReadPlan {
  // 空串按「没存过」处理：旧版本可能写过空串，把它当值会覆盖默认阈值/默认开关。
  const own = typeof scoped === 'string' && scoped !== '' ? scoped : null;
  if (own !== null) return { value: own, source: 'scoped', write: null, clearLegacy: false };
  const inherited = typeof legacy === 'string' && legacy !== '' ? legacy : null;
  if (inherited !== null) {
    return { value: inherited, source: 'legacy', write: inherited, clearLegacy: true };
  }
  return { value: null, source: 'none', write: null, clearLegacy: false };
}

/** 开关值口径：只有 `'1'` 是开；其余（含 `'0'`、未设置）都是关。 */
export function parseProximityEnabled(raw: string | null | undefined): boolean {
  return raw === '1';
}

/** 开关值序列化，与旧全局键完全一致，迁移前后语义不变。 */
export function serializeProximityEnabled(enabled: boolean): string {
  return enabled ? '1' : '0';
}

/**
 * 旧全局键到底能删吗。
 *
 * 三条都必须成立：写入真的成功了、而且写的确实是**按车分桶**那个键。
 * 写失败就删旧键 = 把老用户的配置直接发掉（存储写失败往往发生在低存储/重启瞬间，
 * 正是最容易连续失败的时刻）；分桶键与旧键是同一个键（vin 为空）时删它就是删刚写的值。
 */
export function planLegacyClear(writeOk: boolean, scopedKey: string, legacyKey: string): boolean {
  return writeOk && scopedKey !== legacyKey;
}

/**
 * 写入前的目标校验：vin 为空时不允许写。
 *
 * `proximityPrefKey` 在 vin 为空时会退回旧全局键，那是为了「读」兼容；写的时候退回
 * 去就是给一个不知道属于谁的车写配置（冷启动早于车辆列表，或调用方忘了带 vin）。
 * 宁可这一次不存，也不能让下一步的车继承到一条来历不明的阈值。
 */
export function hasScopedTarget(vin: string | null | undefined): boolean {
  return typeof vin === 'string' && vin.trim() !== '';
}