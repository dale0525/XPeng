/**
 * 靠近判距配置的读写：按车分桶 + 旧全局键一次性迁移。
 *
 * 迁移规则（先读哪个、写哪个、什么时候删旧键）全在纯函数 `proximity-store.ts` 里，
 * 这里只负责把它接上原生存储。三类配置各自独立迁移：某人可能只调过标定、没开过
 * 例外名单，用「整体迁移」会凭空给其它两类建桶。
 */
import {
  parseCalibration,
  serializeCalibration,
  type ProximityCalibration,
} from '@xpeng/protocol/src/proximity-calibration';
import {
  DEFAULT_SUPPRESSION,
  parseSuppression,
  serializeSuppression,
  type ProximitySuppression,
} from '@xpeng/protocol/src/proximity-suppression';
import { native } from './native';
import { PROXIMITY_LEGACY_KEY, proximityPrefKey, type ProximityPrefKind } from './storage-keys';
import {
  hasScopedTarget,
  parseProximityEnabled,
  planLegacyClear,
  planScopedRead,
  serializeProximityEnabled,
} from './proximity-store';

export interface ProximityPrefs {
  autoUnlock: boolean;
  calibration: ProximityCalibration | null;
  suppression: ProximitySuppression;
}

/**
 * 写一个按车分桶的键，并在**写成功后**清掉旧全局键。
 *
 * 两条顺序不能改：
 * - 写失败不删旧键：删了就永远是「老用户的配置消失」，且下一次启动也读不回来；
 * - 写成功必删旧键：留着的话，下一辆「首次读取」的车会把 A 车的标定继承过去
 *   （这就是「先改 A 车再切 B 车误继承」的那条）。
 *
 * 返回是否写入成功，调用方据此决定要不要继续。
 */
async function writeScoped(kind: ProximityPrefKind, vin: string, value: string): Promise<boolean> {
  const scopedKey = proximityPrefKey(kind, vin);
  try {
    await native.storageSet(scopedKey, value);
  } catch {
    return false;
  }
  if (planLegacyClear(true, scopedKey, PROXIMITY_LEGACY_KEY[kind])) {
    await native.storageRemove(PROXIMITY_LEGACY_KEY[kind]).catch(() => {});
  }
  return true;
}

/**
 * 读一类配置：桶 → 旧全局键（迁移）→ 默认值。
 *
 * 全程不抛：存储读失败只会退化成默认值，不能让「读配置」失败连带整个车辆加载失败。
 */
async function readScopedRaw(kind: ProximityPrefKind, vin: string): Promise<string | null> {
  const scopedKey = proximityPrefKey(kind, vin);
  const legacyKey = PROXIMITY_LEGACY_KEY[kind];
  const [scoped, legacy] = await Promise.all([
    native.storageGet(scopedKey).catch(() => null),
    scopedKey === legacyKey ? Promise.resolve(null) : native.storageGet(legacyKey).catch(() => null),
  ]);
  const plan = planScopedRead(scoped, legacy);
  if (plan.write !== null) {
    // 只有写入成功才允许删旧键（`writeScoped` 负责这个顺序）；写失败时旧键留着，
    // 下一条读取路径还能再迁一次，不会出现「旧用户配置凭空消失」。
    await writeScoped(kind, vin, plan.write);
  }
  return plan.value;
}

/**
 * 一次性把旧全局键迁给「第一次被选中的那辆车」。
 *
 * 冷启动时车辆加载顺序是：myVehicles → 选车 → 写选中 vin → 切车（网络 IO）。
 * 迁移必须排在网络 IO 之前：一旦 `carLink.switchVehicle` 先跑起来，用户可能在
 * 迁移完成前就切到 B 车，旧键就会被 B 车继承。这里在三类配置上依次做一次读写，
 * 与随后 `loadProximityPrefs` 的读取等价，但**时机**确定是首个活跃车。
 *
 * 空闲时是纯成本：三类键都已有分桶值时只多三次读。
 */
export async function migrateLegacyProximityPrefs(vin: string): Promise<void> {
  if (!hasScopedTarget(vin)) return;
  for (const kind of ['autoUnlock', 'calibration', 'suppression'] as const) {
    await readScopedRaw(kind, vin);
  }
}

/** 读当前车的三类配置；旧全局值在首次读取时迁进本车桶并删除旧键。 */
export async function loadProximityPrefs(vin: string): Promise<ProximityPrefs> {
  const [autoUnlockRaw, calibrationRaw, suppressionRaw] = await Promise.all([
    readScopedRaw('autoUnlock', vin),
    readScopedRaw('calibration', vin),
    readScopedRaw('suppression', vin),
  ]);
  return {
    autoUnlock: parseProximityEnabled(autoUnlockRaw),
    calibration: calibrationRaw ? parseCalibration(calibrationRaw) : null,
    suppression: suppressionRaw ? parseSuppression(suppressionRaw) : DEFAULT_SUPPRESSION,
  };
}

/**
 * 写一类配置到当前车的桶。
 *
 * vin 为空时**直接不写**：`proximityPrefKey` 的兜底是给「读」用的，写的时候退回旧
 * 全局键等于给一辆不知道是谁的车写配置，下一辆车第一次读取就会继承它。
 */
export async function saveProximityPref(
  vin: string,
  kind: 'autoUnlock',
  value: boolean,
): Promise<void>;
export async function saveProximityPref(
  vin: string,
  kind: 'calibration' | 'suppression',
  value: string,
): Promise<void>;
export async function saveProximityPref(
  vin: string,
  kind: ProximityPrefKind,
  value: boolean | string,
): Promise<void> {
  if (!hasScopedTarget(vin)) return;
  const serialized = kind === 'autoUnlock'
    ? serializeProximityEnabled(value === true)
    : String(value);
  // 写进分桶即代表旧全局值「已被这一辆车消费」：顺手清掉，避免之后首次读取的车误继承。
  await writeScoped(kind, vin.trim(), serialized);
}

/** 标定值的序列化出口（界面在标定完成后调用）。 */
export function serializeCalibrationValue(next: ProximityCalibration): string {
  return serializeCalibration(next);
}

/** 例外名单的序列化出口。 */
export function serializeSuppressionValue(next: ProximitySuppression): string {
  return serializeSuppression(next);
}