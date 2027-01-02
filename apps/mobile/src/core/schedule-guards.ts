/**
 * 定时任务瞬时前置条件求值器（Issue #64，零常驻）。
 *
 * 触发瞬间按需拉取单次车况、室外天气、定位/常用地点、当前 Wi-Fi、手机电量/充电与
 * 网络快照；严格消费 `AiPrivacySettings`：
 * - `allowLocation=false` 时绝不调用定位/常用地点/逆地理/天气接口；
 * - `allowWifi=false` 时绝不读取 SSID；
 * - 任一条件不满足时返回结构化结果 + 人话中文原因，供脱敏日志记录，绝不静默消失。
 */
import {
  normalizeAiPrivacySettings,
  type AiPrivacySettings,
} from '@xpeng/protocol/src/ai-contracts.ts';
import type { ScheduleGuards } from '@xpeng/protocol/src/schedule-contracts.ts';
import {
  getAppAndDeviceContext,
  getLocationContext,
  getWeatherContext,
  getWifiContext,
  type ContextToolDeps,
} from './ai/context-tools.ts';
import type { VehicleStatus } from '@xpeng/protocol/src/vehicles.ts';

/** 可选的常用地点 / Wi-Fi SSID 扩展守卫（在 #62 契约字段之外按需启用）。 */
export interface ScheduleGuardExtensions {
  /** 仅在当前常用地点命中该名称时执行。 */
  placeName?: string;
  /** 仅在当前常用地点命中任一名称时执行。 */
  placeNames?: string[];
  /** 仅在当前 Wi-Fi SSID 命中任一名称时执行（受 allowWifi 门控）。 */
  wifiSsids?: string[];
}

export type ResolvedScheduleGuards = ScheduleGuards & ScheduleGuardExtensions;

/** 单次车况快照（可来自真实 VehicleStatus 或测试注入的精简对象）。 */
export interface ScheduleVehicleSnapshot {
  batteryPercent?: number | null;
  online?: boolean | null;
  pileConnected?: boolean | null;
  raw?: unknown;
}

export interface ScheduleGuardDeps extends ContextToolDeps {
  getVehicleStatus?: () =>
    | VehicleStatus
    | ScheduleVehicleSnapshot
    | null
    | Promise<VehicleStatus | ScheduleVehicleSnapshot | null>;
  getVehicleSnapshot?: () =>
    | ScheduleVehicleSnapshot
    | null
    | Promise<ScheduleVehicleSnapshot | null>;
  isVehicleOnline?: () => boolean | null | Promise<boolean | null>;
  isPileConnected?: () => boolean | null | Promise<boolean | null>;
  /** 蓝牙近车判定（可选注入；缺省回退 ContextToolDeps.getBleInfo.connected）。 */
  isBleNearCar?: () => boolean | null | Promise<boolean | null>;
  /** 人车距离（米，可选注入；缺省走 allowLocation 门控的定位上下文）。 */
  getDistanceToCarM?: () => number | null | Promise<number | null>;
}

export interface ScheduleGuardViolation {
  code: string;
  guard: string;
  message: string;
  expected?: string | number | boolean;
  actual?: string | number | boolean | null;
}

/** 结构化快照只保留可脱敏日志使用的数值/布尔，不含坐标、SSID、地点名原文。 */
export interface ScheduleGuardSnapshotSummary {
  vehicleBatteryPercent: number | null;
  vehicleOnline: boolean | null;
  pileConnected: boolean | null;
  outsideTempC: number | null;
  /** 真实体感温度；缺失 apparentTemperatureC 时安全回退室外气温 temperatureC（evaluate 输出恒有值，可选以兼容既有构造方）。 */
  apparentTempC?: number | null;
  weatherText: string | null;
  precipitationProbabilityPercent: number | null;
  phoneBatteryPercent: number | null;
  phoneCharging: boolean | null;
  networkTransport: string | null;
  wifiConnected: boolean | null;
  matchedPlace: boolean | null;
}

export interface ScheduleGuardReport {
  ok: boolean;
  skippedReason?: string;
  warnings: string[];
  violations: ScheduleGuardViolation[];
  evaluated: string[];
  snapshot: ScheduleGuardSnapshotSummary;
}

const EMPTY_SNAPSHOT: ScheduleGuardSnapshotSummary = {
  vehicleBatteryPercent: null,
  vehicleOnline: null,
  pileConnected: null,
  outsideTempC: null,
  apparentTempC: null,
  weatherText: null,
  precipitationProbabilityPercent: null,
  phoneBatteryPercent: null,
  phoneCharging: null,
  networkTransport: null,
  wifiConnected: null,
  matchedPlace: null,
};

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function finiteBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(1)));
}

function normalizeVehicleSnapshot(input: unknown): ScheduleVehicleSnapshot | null {
  const root = asRecord(input);
  if (!root) return null;
  const instant = asRecord(root.instant);
  const charge = asRecord(instant?.charge);
  const battery = asRecord(root.battery);
  const batteryPercent =
    finiteNumber(root.batteryPercent) ??
    finiteNumber(root.soc) ??
    finiteNumber(battery?.soc) ??
    finiteNumber(charge?.battery_soc);
  return {
    batteryPercent,
    online: finiteBoolean(root.online),
    pileConnected: finiteBoolean(root.pileConnected),
    raw: input,
  };
}

async function readVehicleSnapshot(
  deps: ScheduleGuardDeps,
): Promise<{ snapshot: ScheduleVehicleSnapshot | null; error: string | null }> {
  try {
    if (deps.getVehicleSnapshot) {
      return { snapshot: normalizeVehicleSnapshot(await deps.getVehicleSnapshot()), error: null };
    }
    if (deps.getVehicleStatus) {
      return { snapshot: normalizeVehicleSnapshot(await deps.getVehicleStatus()), error: null };
    }
    return { snapshot: null, error: null };
  } catch {
    return { snapshot: null, error: '读取车况失败' };
  }
}

function violation(
  code: string,
  guard: string,
  message: string,
  expected?: string | number | boolean,
  actual?: string | number | boolean | null,
): ScheduleGuardViolation {
  return {
    code,
    guard,
    message,
    ...(expected !== undefined ? { expected } : {}),
    ...(actual !== undefined ? { actual } : {}),
  };
}

/**
 * 求值一次定时任务守卫快照。
 *
 * @param guards 任务声明的守卫条件（空/缺省直接通过，不触发任何隐私读取）
 * @param deps   全量注入依赖（测试可完全 fake；生产复用 ContextToolDeps 适配层）
 */
export async function evaluateScheduleGuards(
  guards: ResolvedScheduleGuards | null | undefined,
  deps: ScheduleGuardDeps,
): Promise<ScheduleGuardReport> {
  const snapshot: ScheduleGuardSnapshotSummary = { ...EMPTY_SNAPSHOT };
  const violations: ScheduleGuardViolation[] = [];
  const warnings: string[] = [];
  const evaluated: string[] = [];
  if (!guards || typeof guards !== 'object') {
    return { ok: true, warnings, violations, evaluated, snapshot };
  }

  let privacy: AiPrivacySettings;
  try {
    privacy = normalizeAiPrivacySettings(
      deps.getPrivacySettings ? await deps.getPrivacySettings() : null,
    );
  } catch {
    privacy = normalizeAiPrivacySettings(null);
  }

  // ── 车况 ────────────────────────────────────────────────────────────────
  const needsVehicle =
    guards.minBatteryPercent !== undefined ||
    guards.requireOnline === true ||
    guards.requirePileConnected === true;
  let appContext: Awaited<ReturnType<typeof getAppAndDeviceContext>> | null = null;
  const readAppContext = async () => {
    if (!appContext) appContext = await getAppAndDeviceContext(deps);
    return appContext;
  };

  if (needsVehicle) {
    const read = await readVehicleSnapshot(deps);
    const vehicle = read.snapshot;
    if (vehicle) {
      snapshot.vehicleBatteryPercent = vehicle.batteryPercent ?? null;
      snapshot.vehicleOnline = vehicle.online ?? null;
      snapshot.pileConnected = vehicle.pileConnected ?? null;
    }
    if (guards.minBatteryPercent !== undefined) {
      evaluated.push('minBatteryPercent');
      const min = finiteNumber(guards.minBatteryPercent);
      const actual = vehicle?.batteryPercent ?? null;
      if (min === null) {
        violations.push(violation('invalid_guard', 'minBatteryPercent', '电量守卫阈值配置无效，已跳过本定时任务'));
      } else if (actual === null) {
        violations.push(
          violation(
            'vehicle_unavailable',
            'minBatteryPercent',
            `${read.error ?? '未获取到车辆电量'}，无法确认是否满足电量不低于 ${formatNumber(min)}%，已跳过本定时任务`,
            min,
            null,
          ),
        );
      } else if (actual < min) {
        violations.push(
          violation(
            'battery_low',
            'minBatteryPercent',
            `车辆电量 ${formatNumber(actual)}% 低于要求的 ${formatNumber(min)}%`,
            min,
            actual,
          ),
        );
      }
    }
    if (guards.requireOnline === true) {
      evaluated.push('requireOnline');
      let online = snapshot.vehicleOnline;
      if (online === null && deps.isVehicleOnline) {
        try {
          online = finiteBoolean(await deps.isVehicleOnline());
        } catch {
          online = null;
        }
      }
      if (online === null) {
        const ctx = await readAppContext();
        if (ctx.ok && typeof ctx.data.mqtt.linkState === 'string') {
          if (ctx.data.mqtt.linkState === 'online') online = true;
          else if (ctx.data.mqtt.linkState === 'offline') online = false;
        }
      }
      snapshot.vehicleOnline = online;
      if (online !== true) {
        violations.push(
          violation(
            online === null ? 'vehicle_unavailable' : 'vehicle_offline',
            'requireOnline',
            online === null ? '未获取到车辆在线状态，已跳过本定时任务' : '车辆当前不在线，已跳过本定时任务',
            true,
            online,
          ),
        );
      }
    }
    if (guards.requirePileConnected === true) {
      evaluated.push('requirePileConnected');
      let connected = snapshot.pileConnected;
      if (connected === null && deps.isPileConnected) {
        try {
          connected = finiteBoolean(await deps.isPileConnected());
        } catch {
          connected = null;
        }
      }
      snapshot.pileConnected = connected;
      if (connected !== true) {
        violations.push(
          violation(
            connected === null ? 'pile_unavailable' : 'pile_not_connected',
            'requirePileConnected',
            connected === null ? '未获取到充电桩连接状态，已跳过本定时任务' : '充电桩未连接，已跳过本定时任务',
            true,
            connected,
          ),
        );
      }
    }
  }

  // ── 室外天气（受 allowLocation 门控，关闭时绝不调用天气/定位） ──────────
  const weatherGuards = guards.weather;
  const needsWeather =
    guards.maxOutsideTempC !== undefined ||
    guards.minOutsideTempC !== undefined ||
    (weatherGuards !== undefined && weatherGuards !== null);
  if (needsWeather) {
    if (!privacy.allowLocation) {
      const message = '未开启位置信息共享权限，无法获取室外天气，已跳过本定时任务';
      warnings.push(message);
      evaluated.push('weather.privacy');
      violations.push(violation('privacy_disabled', 'weather', message, true, false));
    } else {
      const result = await getWeatherContext(deps);
      if (!result.ok) {
        const message = '未开启位置信息共享权限，无法获取室外天气，已跳过本定时任务';
        warnings.push(message);
        evaluated.push('weather.privacy');
        violations.push(violation('privacy_disabled', 'weather', message, true, false));
      } else {
        const data = result.data;
        const temp = finiteNumber(data.temperatureC);
        const apparentRaw = finiteNumber(data.apparentTemperatureC);
        const apparentTemp = apparentRaw ?? temp;
        const precip = finiteNumber(data.precipitationProbabilityPercent);
        snapshot.outsideTempC = temp;
        snapshot.apparentTempC = apparentTemp;
        snapshot.weatherText = data.weatherText;
        snapshot.precipitationProbabilityPercent = precip;
        if (!data.ok) {
          const reason = data.unavailableReason ?? 'unavailable';
          evaluated.push('weather');
          violations.push(
            violation(
              'weather_unavailable',
              'weather',
              `室外天气信息不可用（${reason}），已跳过本定时任务`,
              undefined,
              reason,
            ),
          );
        } else {
          const checkMax = (
            guardName: string,
            limitRaw: unknown,
            wording: '未低于' | '未低于或等于' = '未低于',
            inclusive = false,
            actualTemp: number | null = temp,
            label = '室外',
          ) => {
            const limit = finiteNumber(limitRaw);
            evaluated.push(guardName);
            if (limit === null) {
              violations.push(
                violation('invalid_guard', guardName, `${label}温度守卫配置无效，已跳过本定时任务`),
              );
              return;
            }
            if (actualTemp === null) {
              violations.push(
                violation(
                  'weather_unavailable',
                  guardName,
                  `未获取到${label}温度，已跳过本定时任务`,
                  limit,
                  null,
                ),
              );
              return;
            }
            const tooHot = inclusive ? actualTemp > limit : actualTemp >= limit;
            if (tooHot) {
              violations.push(
                violation(
                  'outside_too_hot',
                  guardName,
                  `${label} ${formatNumber(actualTemp)}℃ ${wording} ${formatNumber(limit)}℃`,
                  limit,
                  actualTemp,
                ),
              );
            }
          };
          const checkMin = (
            guardName: string,
            limitRaw: unknown,
            wording = '未高于',
            actualTemp: number | null = temp,
            label = '室外',
          ) => {
            const limit = finiteNumber(limitRaw);
            evaluated.push(guardName);
            if (limit === null) {
              violations.push(
                violation('invalid_guard', guardName, `${label}温度守卫配置无效，已跳过本定时任务`),
              );
              return;
            }
            if (actualTemp === null) {
              violations.push(
                violation(
                  'weather_unavailable',
                  guardName,
                  `未获取到${label}温度，已跳过本定时任务`,
                  limit,
                  null,
                ),
              );
              return;
            }
            if (actualTemp <= limit) {
              violations.push(
                violation(
                  'outside_too_cold',
                  guardName,
                  `${label} ${formatNumber(actualTemp)}℃ ${wording} ${formatNumber(limit)}℃`,
                  limit,
                  actualTemp,
                ),
              );
            }
          };
          if (guards.maxOutsideTempC !== undefined) {
            checkMax('maxOutsideTempC', guards.maxOutsideTempC);
          }
          if (guards.minOutsideTempC !== undefined) {
            checkMin('minOutsideTempC', guards.minOutsideTempC);
          }
          if (weatherGuards && typeof weatherGuards === 'object') {
            if (weatherGuards.maxTempC !== undefined) {
              checkMax(
                'weather.maxTempC',
                weatherGuards.maxTempC,
                '未低于或等于',
                true,
                apparentTemp,
                '体感',
              );
            }
            if (weatherGuards.minTempC !== undefined) {
              checkMin(
                'weather.minTempC',
                weatherGuards.minTempC,
                '未高于',
                apparentTemp,
                '体感',
              );
            }
            if (weatherGuards.allowRain === false) {
              evaluated.push('weather.allowRain');
              const text = data.weatherText ?? '';
              const rainy = /雨|雪|雷/.test(text) || (precip !== null && precip >= 50);
              if (rainy) {
                violations.push(
                  violation(
                    'rain_disallowed',
                    'weather.allowRain',
                    `室外${text ? `${text}` : '有降水'}${precip !== null ? `（降水概率 ${formatNumber(precip)}%）` : ''}，当前任务不允许雨雪天气，已跳过`,
                    false,
                    true,
                  ),
                );
              }
            }
          }
        }
      }
    }
  }

  // ── 定位 / 常用地点（受 allowLocation 门控） ─────────────────────────────
  const placeNames = [
    ...(typeof guards.placeName === 'string' && guards.placeName.trim()
      ? [guards.placeName.trim()]
      : []),
    ...(Array.isArray(guards.placeNames)
      ? guards.placeNames.filter((name): name is string => typeof name === 'string' && !!name.trim()).map((name) => name.trim())
      : []),
  ];
  if (placeNames.length > 0) {
    if (!privacy.allowLocation) {
      const message = '未开启位置信息共享权限，无法确认常用地点，已跳过本定时任务';
      warnings.push(message);
      evaluated.push('place.privacy');
      violations.push(violation('privacy_disabled', 'place', message, true, false));
    } else {
      const result = await getLocationContext(deps);
      if (!result.ok) {
        const message = '未开启位置信息共享权限，无法确认常用地点，已跳过本定时任务';
        warnings.push(message);
        evaluated.push('place.privacy');
        violations.push(violation('privacy_disabled', 'place', message, true, false));
      } else {
        const matched = result.data.matchedPlace;
        snapshot.matchedPlace = matched !== null;
        evaluated.push('place');
        if (!matched) {
          violations.push(
            violation('place_mismatch', 'place', '当前位置未命中常用地点，已跳过本定时任务', true, false),
          );
        } else if (!placeNames.includes(matched.name)) {
          violations.push(
            violation('place_mismatch', 'place', '当前位置未命中指定常用地点，已跳过本定时任务', true, false),
          );
        }
      }
    }
  }

  // ── 手机电量 / 充电 / Wi-Fi / 网络 ───────────────────────────────────────
  const phoneGuards = guards.phone;
  if (phoneGuards && typeof phoneGuards === 'object') {
    const needsBattery =
      phoneGuards.minBatteryPercent !== undefined || phoneGuards.requireCharging === true;
    if (needsBattery) {
      const ctx = await readAppContext();
      if (ctx.ok) {
        snapshot.phoneBatteryPercent = ctx.data.device.batteryPercent ?? null;
        snapshot.phoneCharging = ctx.data.device.charging ?? null;
        snapshot.networkTransport = ctx.data.network.transport ?? null;
      }
      if (phoneGuards.requireCharging === true) {
        evaluated.push('phone.requireCharging');
        const charging = snapshot.phoneCharging;
        if (charging === null) {
          violations.push(
            violation('phone_unavailable', 'phone.requireCharging', '未获取到手机充电状态，已跳过本定时任务', true, null),
          );
        } else if (charging !== true) {
          violations.push(
            violation('phone_not_charging', 'phone.requireCharging', '手机未在充电，已跳过本定时任务', true, false),
          );
        }
      }
      if (phoneGuards.minBatteryPercent !== undefined) {
        evaluated.push('phone.minBatteryPercent');
        const min = finiteNumber(phoneGuards.minBatteryPercent);
        const actual = snapshot.phoneBatteryPercent;
        if (min === null) {
          violations.push(violation('invalid_guard', 'phone.minBatteryPercent', '手机电量守卫阈值无效，已跳过本定时任务'));
        } else if (actual === null) {
          violations.push(
            violation('phone_unavailable', 'phone.minBatteryPercent', '未获取到手机电量，已跳过本定时任务', min, null),
          );
        } else if (actual < min) {
          violations.push(
            violation(
              'phone_battery_low',
              'phone.minBatteryPercent',
              `手机电量 ${formatNumber(actual)}% 低于要求的 ${formatNumber(min)}%`,
              min,
              actual,
            ),
          );
        }
      }
    }

  }

  const wifiNames = Array.isArray(guards.wifiSsids)
    ? guards.wifiSsids.filter((name): name is string => typeof name === 'string' && !!name.trim()).map((name) => name.trim())
    : [];
  const requireWifi = phoneGuards && typeof phoneGuards === 'object' && phoneGuards.requireWifi === true;
  const needsWifi = requireWifi || wifiNames.length > 0;
  if (needsWifi) {
    if (!privacy.allowWifi) {
      const message = '未开启 Wi-Fi 信息共享权限，无法读取当前 Wi-Fi，已跳过本定时任务';
      warnings.push(message);
      evaluated.push(requireWifi ? 'phone.requireWifi.privacy' : 'wifiSsids.privacy');
      violations.push(
        violation('privacy_disabled', requireWifi ? 'phone.requireWifi' : 'wifiSsids', message, true, false),
      );
    } else {
      const result = await getWifiContext(deps);
      if (!result.ok) {
        const message = '未开启 Wi-Fi 信息共享权限，无法读取当前 Wi-Fi，已跳过本定时任务';
        warnings.push(message);
        evaluated.push(requireWifi ? 'phone.requireWifi.privacy' : 'wifiSsids.privacy');
        violations.push(
          violation('privacy_disabled', requireWifi ? 'phone.requireWifi' : 'wifiSsids', message, true, false),
        );
      } else {
        const ssid = result.data.ssid;
        snapshot.wifiConnected = ssid !== null;
        if (requireWifi) {
          evaluated.push('phone.requireWifi');
          if (!ssid) {
            violations.push(
              violation(
                'wifi_not_connected',
                'phone.requireWifi',
                result.data.unavailableReason === 'wifi_disabled'
                  ? '手机未连接 Wi-Fi，已跳过本定时任务'
                  : '无法读取当前 Wi-Fi 名称，已跳过本定时任务',
                true,
                false,
              ),
            );
          }
        }
        if (wifiNames.length > 0) {
          evaluated.push('wifiSsids');
          if (!ssid) {
            violations.push(
              violation('wifi_not_connected', 'wifiSsids', '手机未连接 Wi-Fi，已跳过本定时任务', true, false),
            );
          } else if (!wifiNames.includes(ssid)) {
            violations.push(
              violation('wifi_mismatch', 'wifiSsids', '当前 Wi-Fi 未命中指定网络，已跳过本定时任务', true, false),
            );
          }
        }
      }
    }
  }

  const ok = violations.length === 0;
  const skippedReason = ok ? undefined : violations.map((item) => item.message).join('；');
  return {
    ok,
    ...(skippedReason ? { skippedReason } : {}),
    warnings,
    violations,
    evaluated,
    snapshot,
  };
}

/** 求值守卫的向后兼容别名。 */
export const evaluateGuards = evaluateScheduleGuards;

export function createScheduleGuardEvaluator(deps: ScheduleGuardDeps) {
  return {
    evaluate(guards: ResolvedScheduleGuards | null | undefined) {
      return evaluateScheduleGuards(guards, deps);
    },
  };
}

export type { ScheduleGuards };
