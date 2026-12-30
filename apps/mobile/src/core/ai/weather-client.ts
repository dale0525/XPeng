/**
 * 公开免密钥室外天气通道（Issue #49）。
 *
 * 安全与隐私红线：
 * - 只使用公开免密钥 Open-Meteo 接口，不复用任何业务客户端凭证或自定义鉴权 Header；
 * - 经纬度在发起请求前先校验整对有限且在合法范围，再强制 `toFixed(2)` 公里级模糊化；
 * - 每次请求独立 `AbortController` 超时（默认 4500ms），进程内按模糊坐标缓存 10 分钟；
 * - 任何网络/解析/超时/字段异常都优雅降级为失败态 `WeatherContext`，绝不抛出未捕获异常。
 */
import type {
  GeoCoordinate,
  WeatherContext,
  WeatherUnavailableReason,
} from '../../../../../packages/protocol/src/ai-contracts.ts';
import { wmoWeatherCodeToChinese } from '../../../../../packages/protocol/src/geo.ts';

export const OPEN_METEO_BASE_URL = 'https://api.open-meteo.com/v1/forecast';
export const OPEN_METEO_SOURCE = 'open-meteo';
export const WEATHER_TIMEOUT_MS = 4500;
export const WEATHER_CACHE_TTL_MS = 600_000;

export interface WeatherFetchInit {
  method: 'GET';
  /** 显式禁用 Cookie：RN/RN-fetch 默认携带凭证，公开天气接口绝不能带任何会话 Cookie。 */
  credentials: 'omit';
  signal?: AbortSignal;
}

export interface WeatherFetchResponse {
  ok?: boolean;
  status?: number;
  json(): Promise<unknown>;
}

export type WeatherFetchLike = (
  url: string,
  init?: WeatherFetchInit,
) => Promise<WeatherFetchResponse>;

export interface WeatherProviderRequest {
  /** 已模糊化到两位小数的 WGS-84 坐标。 */
  lat: number;
  lon: number;
  signal?: AbortSignal;
}

export interface WeatherProviderResult {
  temperatureC: number;
  apparentTemperatureC: number;
  weatherCode: number;
  weatherText: string;
  humidityPercent: number;
  precipitationProbabilityPercent: number | null;
  windSpeedKmh: number;
  observedAt: string | null;
  source: string;
}

/** 可替换的天气服务接缝（单测/未来服务商扩展用）。 */
export interface WeatherProvider {
  readonly source: string;
  fetchWeather(request: WeatherProviderRequest): Promise<WeatherProviderResult>;
}

export interface WeatherClient {
  getWeather(lat: number, lon: number): Promise<WeatherContext>;
  clearCache(): void;
}

export interface WeatherClientOptions {
  fetch?: WeatherFetchLike;
  provider?: WeatherProvider;
  baseUrl?: string;
  now?: () => number;
  timeoutMs?: number;
  cacheTtlMs?: number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export class WeatherRequestError extends Error {
  readonly reason: WeatherUnavailableReason;

  constructor(reason: WeatherUnavailableReason, message: string) {
    super(message);
    this.name = 'WeatherRequestError';
    this.reason = reason;
  }
}

function isFiniteCoord(lat: unknown, lon: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function fixed2(value: number): string {
  const text = value.toFixed(2);
  return text === '-0.00' ? '0.00' : text;
}

function roundedCoord(lat: number, lon: number): { lat: number; lon: number; lat2: string; lon2: string } {
  const lat2 = fixed2(lat);
  const lon2 = fixed2(lon);
  return { lat: Number(lat2), lon: Number(lon2), lat2, lon2 };
}

function emptyWeather(): WeatherContext {
  return {
    temperatureC: null,
    apparentTemperatureC: null,
    weatherCode: null,
    weatherText: null,
    humidityPercent: null,
    precipitationProbabilityPercent: null,
    windSpeedKmh: null,
    observedAt: null,
    approximateLocation: null,
    source: null,
    ok: false,
    unavailableReason: null,
  };
}

type DegradedWeather = WeatherContext & { reason: WeatherUnavailableReason; message: string };

function degrade(
  reason: WeatherUnavailableReason,
  message: string,
  approximateLocation: GeoCoordinate | null = null,
): DegradedWeather {
  return {
    ...emptyWeather(),
    approximateLocation,
    ok: false,
    unavailableReason: reason,
    reason,
    message,
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function buildOpenMeteoUrl(baseUrl: string, lat2: string, lon2: string): string {
  return (
    `${baseUrl}?latitude=${lat2}&longitude=${lon2}` +
    '&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m' +
    '&hourly=precipitation_probability&forecast_hours=1&timezone=auto'
  );
}

function defaultFetch(): WeatherFetchLike | null {
  const global = globalThis as unknown as { fetch?: WeatherFetchLike };
  return typeof global.fetch === 'function' ? global.fetch.bind(globalThis) : null;
}

/** 默认 Open-Meteo provider：零鉴权 Header、仅 GET + AbortSignal。 */
export function createOpenMeteoProvider(
  fetchImpl?: WeatherFetchLike | null,
  baseUrl: string = OPEN_METEO_BASE_URL,
): WeatherProvider {
  const doFetch = fetchImpl ?? defaultFetch();
  if (!doFetch) {
    throw new WeatherRequestError('unavailable', '当前运行环境不支持网络请求');
  }
  return {
    source: OPEN_METEO_SOURCE,
    async fetchWeather(request: WeatherProviderRequest): Promise<WeatherProviderResult> {
      const lat2 = fixed2(request.lat);
      const lon2 = fixed2(request.lon);
      const url = buildOpenMeteoUrl(baseUrl, lat2, lon2);
      let response: WeatherFetchResponse;
      try {
        response = await doFetch(url, { method: 'GET', credentials: 'omit', signal: request.signal });
      } catch (error) {
        if (error instanceof WeatherRequestError) throw error;
        const name = (error as { name?: string } | null)?.name;
        if (name === 'AbortError' || name === 'TimeoutError') {
          throw new WeatherRequestError('timeout', '天气服务请求超时');
        }
        throw new WeatherRequestError('network', '天气服务网络不可用');
      }
      const status = typeof response?.status === 'number' ? response.status : 0;
      const ok = response?.ok === true || status === 200;
      if (!ok || (status !== 0 && status !== 200)) {
        throw new WeatherRequestError('unavailable', `天气服务返回 HTTP ${status || '异常'}`);
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new WeatherRequestError('invalid_response', '天气服务响应不是合法 JSON');
      }
      const root = asRecord(body);
      const current = asRecord(root?.current);
      if (!current) {
        throw new WeatherRequestError('invalid_response', '天气服务响应缺少当前天气字段');
      }
      const temperatureC = finiteNumber(current.temperature_2m);
      const apparentTemperatureC = finiteNumber(current.apparent_temperature);
      const humidityPercent = finiteNumber(current.relative_humidity_2m);
      const weatherCode = finiteNumber(current.weather_code);
      const windSpeedKmh = finiteNumber(current.wind_speed_10m);
      if (
        temperatureC === null ||
        apparentTemperatureC === null ||
        humidityPercent === null ||
        weatherCode === null ||
        windSpeedKmh === null
      ) {
        throw new WeatherRequestError('invalid_response', '天气服务响应缺少必要字段');
      }
      const hourly = asRecord(root?.hourly);
      const precipList = hourly?.precipitation_probability;
      const precipitationProbabilityPercent = Array.isArray(precipList)
        ? finiteNumber(precipList[0])
        : null;
      const observedAtRaw = typeof current.time === 'string' ? current.time.trim() : '';
      return {
        temperatureC,
        apparentTemperatureC,
        weatherCode,
        weatherText: wmoWeatherCodeToChinese(weatherCode),
        humidityPercent,
        precipitationProbabilityPercent,
        windSpeedKmh,
        observedAt: observedAtRaw || null,
        source: OPEN_METEO_SOURCE,
      };
    },
  };
}

function cloneContext(value: WeatherContext): WeatherContext {
  return {
    ...value,
    approximateLocation: value.approximateLocation ? { ...value.approximateLocation } : null,
  };
}

export function createWeatherClient(options: WeatherClientOptions = {}): WeatherClient {
  const now = options.now ?? Date.now;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : WEATHER_TIMEOUT_MS;
  const cacheTtlMs =
    typeof options.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
      ? options.cacheTtlMs
      : WEATHER_CACHE_TTL_MS;
  const setTimer =
    options.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms) as unknown);
  const clearTimer =
    options.clearTimeout ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const cache = new Map<string, { at: number; value: WeatherContext }>();

  const resolveProvider = (): WeatherProvider | null => {
    if (options.provider) return options.provider;
    try {
      return createOpenMeteoProvider(options.fetch, options.baseUrl ?? OPEN_METEO_BASE_URL);
    } catch {
      return null;
    }
  };

  return {
    async getWeather(lat: number, lon: number): Promise<WeatherContext> {
      if (!isFiniteCoord(lat, lon)) {
        return degrade('no_location', '位置坐标无效或超出合法范围，未发起天气请求');
      }
      const { lat: lat2Num, lon: lon2Num, lat2, lon2 } = roundedCoord(lat, lon);
      const key = `${lat2},${lon2}`;
      const approximateLocation: GeoCoordinate = { lat: lat2Num, lon: lon2Num };
      const cached = cache.get(key);
      if (cached && now() - cached.at < cacheTtlMs) {
        return cloneContext(cached.value);
      }
      if (cached) cache.delete(key);

      const provider = resolveProvider();
      if (!provider) {
        return degrade('unavailable', '天气服务不可用', null);
      }

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let timer: unknown = null;
      const timeoutError = new WeatherRequestError('timeout', '天气服务请求超时');
      let providerResult: WeatherProviderResult;
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimer(() => {
            try {
              controller?.abort();
            } catch {
              // ignore abort failure
            }
            reject(timeoutError);
          }, timeoutMs);
        });
        providerResult = await Promise.race([
          provider.fetchWeather({
            lat: lat2Num,
            lon: lon2Num,
            ...(controller ? { signal: controller.signal } : {}),
          }),
          timeoutPromise,
        ]);
      } catch (error) {
        let reason: WeatherUnavailableReason = 'network';
        let message = '天气服务网络不可用';
        if (error instanceof WeatherRequestError) {
          reason = error.reason;
          message = error.message;
        } else if (error instanceof Error) {
          const name = error.name;
          if (name === 'AbortError' || name === 'TimeoutError') {
            reason = 'timeout';
            message = '天气服务请求超时';
          }
        }
        return degrade(reason, message, approximateLocation);
      } finally {
        if (timer !== null) {
          try {
            clearTimer(timer);
          } catch {
            // ignore clear failure
          }
          timer = null;
        }
      }

      if (
        !providerResult ||
        typeof providerResult !== 'object' ||
        typeof providerResult.temperatureC !== 'number' ||
        !Number.isFinite(providerResult.temperatureC) ||
        typeof providerResult.weatherCode !== 'number' ||
        !Number.isFinite(providerResult.weatherCode)
      ) {
        return degrade('invalid_response', '天气服务响应缺少必要字段', approximateLocation);
      }

      const context: WeatherContext = {
        temperatureC: finiteNumber(providerResult.temperatureC),
        apparentTemperatureC: finiteNumber(providerResult.apparentTemperatureC),
        weatherCode: finiteNumber(providerResult.weatherCode),
        weatherText:
          typeof providerResult.weatherText === 'string' && providerResult.weatherText.trim()
            ? providerResult.weatherText
            : wmoWeatherCodeToChinese(providerResult.weatherCode),
        humidityPercent: finiteNumber(providerResult.humidityPercent),
        precipitationProbabilityPercent: finiteNumber(providerResult.precipitationProbabilityPercent),
        windSpeedKmh: finiteNumber(providerResult.windSpeedKmh),
        observedAt:
          typeof providerResult.observedAt === 'string' && providerResult.observedAt.trim()
            ? providerResult.observedAt
            : null,
        approximateLocation,
        source:
          typeof providerResult.source === 'string' && providerResult.source.trim()
            ? providerResult.source
            : provider.source,
        ok: true,
        unavailableReason: null,
      };
      const writeAt = now();
      // 写入新网格前淘汰全部过期网格，避免长时间移动查询让历史模糊坐标滞留在内存。
      for (const [cachedKey, cachedValue] of cache) {
        if (writeAt - cachedValue.at >= cacheTtlMs) cache.delete(cachedKey);
      }
      cache.set(key, { at: writeAt, value: context });
      return cloneContext(context);
    },

    clearCache(): void {
      cache.clear();
    },
  };
}

export const weatherClient: WeatherClient = createWeatherClient();
