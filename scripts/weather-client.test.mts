/**
 * 公开免密钥天气通道单测（Issue #49）：坐标模糊、缓存、超时/网络/解析降级、零鉴权 Header。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OPEN_METEO_BASE_URL,
  OPEN_METEO_SOURCE,
  WEATHER_CACHE_TTL_MS,
  WEATHER_TIMEOUT_MS,
  createOpenMeteoProvider,
  createWeatherClient,
  type WeatherFetchLike,
  type WeatherFetchInit,
} from '../apps/mobile/src/core/ai/weather-client.ts';

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    async json() {
      return body;
    },
  };
}

function openMeteoBody(overrides: Record<string, unknown> = {}) {
  return {
    current: {
      time: '2026-05-01T12:00',
      temperature_2m: 23.4,
      apparent_temperature: 24.1,
      relative_humidity_2m: 51,
      precipitation: 0,
      weather_code: 1,
      wind_speed_10m: 8.6,
      ...((overrides.current as Record<string, unknown>) ?? {}),
    },
    hourly: {
      precipitation_probability: [12, 30],
      ...((overrides.hourly as Record<string, unknown>) ?? {}),
    },
  };
}

test('Open-Meteo 成功路径：坐标先 toFixed(2) 模糊，仅 GET、零自定义 Header、免密钥', async () => {
  let now = 1_000_000;
  const captured: Array<{ url: string; init?: WeatherFetchInit }> = [];
  const fetch: WeatherFetchLike = async (url, init) => {
    captured.push({ url, init });
    return jsonResponse(openMeteoBody());
  };
  const client = createWeatherClient({ fetch, now: () => now });
  const result = await client.getWeather(39.9042, 116.4074);
  assert.equal(captured.length, 1);
  const { url, init } = captured[0]!;
  assert.ok(url.startsWith(OPEN_METEO_BASE_URL));
  assert.ok(url.includes('latitude=39.90'));
  assert.ok(url.includes('longitude=116.41'));
  assert.equal(url.includes('39.9042'), false);
  assert.equal(url.includes('116.4074'), false);
  assert.equal(init?.method, 'GET');
  assert.equal(init?.credentials, 'omit', '必须显式禁用 Cookie');
  assert.equal('headers' in (init ?? {}), false, '不得携带任何鉴权 Header');
  assert.equal('body' in (init ?? {}), false);
  assert.equal(result.ok, true);
  assert.equal(result.unavailableReason, null);
  assert.equal(result.source, OPEN_METEO_SOURCE);
  assert.equal(result.temperatureC, 23.4);
  assert.equal(result.apparentTemperatureC, 24.1);
  assert.equal(result.humidityPercent, 51);
  assert.equal(result.weatherCode, 1);
  assert.equal(result.weatherText, '大部晴朗');
  assert.equal(result.precipitationProbabilityPercent, 12);
  assert.equal(result.windSpeedKmh, 8.6);
  assert.equal(result.observedAt, '2026-05-01T12:00');
  assert.deepEqual(result.approximateLocation, { lat: 39.9, lon: 116.41 });

  // 同模糊网格内不同原始坐标命中缓存，不重复发请求。
  now += WEATHER_CACHE_TTL_MS - 1;
  const hit = await client.getWeather(39.901, 116.409);
  assert.equal(captured.length, 1);
  assert.equal(hit.ok, true);
  assert.deepEqual(hit.approximateLocation, { lat: 39.9, lon: 116.41 });

  // 过期后重新请求；clearCache 立即使缓存失效。
  now += 1;
  await client.getWeather(39.901, 116.409);
  assert.equal(captured.length, 2);
  client.clearCache();
  await client.getWeather(39.901, 116.409);
  assert.equal(captured.length, 3);
});

test('非法坐标整对拒绝：不发起请求、返回 no_location 降级且不抛异常', async () => {
  let calls = 0;
  const client = createWeatherClient({
    fetch: async () => {
      calls += 1;
      return jsonResponse(openMeteoBody());
    },
  });
  for (const [lat, lon] of [
    [Number.NaN, 116],
    [39, Number.POSITIVE_INFINITY],
    [91, 116],
    [39, -181],
    ['39' as unknown as number, 116],
  ] as const) {
    const result = await client.getWeather(lat as number, lon as number);
    assert.equal(result.ok, false);
    assert.equal(result.unavailableReason, 'no_location');
    assert.equal(result.approximateLocation, null);
    assert.equal(result.source, null);
  }
  assert.equal(calls, 0);
});

test('超时：AbortController 中止、定时器清理、返回 timeout 降级且不挂起', async () => {
  let timerFn: (() => void) | null = null;
  let setCount = 0;
  let clearCount = 0;
  let aborted = false;
  const fetch: WeatherFetchLike = async (_url, init) => {
    init?.signal?.addEventListener('abort', () => {
      aborted = true;
    });
    return new Promise(() => {
      // 永不 resolve，模拟慢响应。
    });
  };
  const client = createWeatherClient({
    fetch,
    timeoutMs: 1234,
    setTimeout: (fn) => {
      setCount += 1;
      timerFn = fn;
      return 7;
    },
    clearTimeout: (handle) => {
      assert.equal(handle, 7);
      clearCount += 1;
    },
  });
  const pending = client.getWeather(31.2304, 121.4737);
  await Promise.resolve();
  assert.equal(setCount, 1);
  timerFn?.();
  const result = await pending;
  assert.equal(aborted, true);
  assert.equal(clearCount, 1);
  assert.equal(result.ok, false);
  assert.equal(result.unavailableReason, 'timeout');
  assert.deepEqual(result.approximateLocation, { lat: 31.23, lon: 121.47 });
  assert.equal(result.source, null);
  assert.ok(WEATHER_TIMEOUT_MS > 0);
});

test('网络失败 / HTTP 异常 / 非 JSON / 缺字段 / provider 坏结果均优雅降级', async () => {
  const cases: Array<{
    name: string;
    fetch: WeatherFetchLike;
    reason: string;
  }> = [
    {
      name: 'network',
      fetch: async () => {
        throw new TypeError('offline');
      },
      reason: 'network',
    },
    {
      name: 'http 500',
      fetch: async () => jsonResponse({}, { ok: false, status: 500 }),
      reason: 'unavailable',
    },
    {
      name: 'bad json',
      fetch: async () => ({
        ok: true,
        status: 200,
        async json() {
          throw new SyntaxError('bad json');
        },
      }),
      reason: 'invalid_response',
    },
    {
      name: 'missing current',
      fetch: async () => jsonResponse({ hourly: {} }),
      reason: 'invalid_response',
    },
    {
      name: 'missing required fields',
      fetch: async () => jsonResponse(openMeteoBody({ current: { temperature_2m: null } })),
      reason: 'invalid_response',
    },
  ];
  for (const item of cases) {
    const client = createWeatherClient({ fetch: item.fetch });
    const result = await client.getWeather(30.2741, 120.1551);
    assert.equal(result.ok, false, item.name);
    assert.equal(result.unavailableReason, item.reason, item.name);
    assert.deepEqual(result.approximateLocation, { lat: 30.27, lon: 120.16 }, item.name);
    assert.equal(result.source, null, item.name);
  }

  const badProvider = createWeatherClient({
    provider: {
      source: 'fake',
      async fetchWeather() {
        return {
          temperatureC: Number.NaN,
          apparentTemperatureC: 1,
          weatherCode: 0,
          weatherText: '晴',
          humidityPercent: 1,
          precipitationProbabilityPercent: null,
          windSpeedKmh: 1,
          observedAt: null,
          source: 'fake',
        };
      },
    },
  });
  const degraded = await badProvider.getWeather(30.2741, 120.1551);
  assert.equal(degraded.ok, false);
  assert.equal(degraded.unavailableReason, 'invalid_response');
});

test('provider 接缝只收到模糊坐标；AbortError 映射为 timeout', async () => {
  const seen: Array<{ lat: number; lon: number }> = [];
  const client = createWeatherClient({
    provider: {
      source: 'fake',
      async fetchWeather(req) {
        seen.push({ lat: req.lat, lon: req.lon });
        return {
          temperatureC: 20,
          apparentTemperatureC: 21,
          weatherCode: 3,
          weatherText: '阴',
          humidityPercent: 60,
          precipitationProbabilityPercent: 30,
          windSpeedKmh: 5,
          observedAt: null,
          source: 'fake',
        };
      },
    },
  });
  const result = await client.getWeather(-0.004, 0.004);
  assert.deepEqual(seen, [{ lat: 0, lon: 0 }]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.approximateLocation, { lat: 0, lon: 0 });
  assert.equal(result.source, 'fake');

  const aborting = createWeatherClient({
    provider: {
      source: 'fake',
      async fetchWeather() {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      },
    },
  });
  const timedOut = await aborting.getWeather(10, 20);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.unavailableReason, 'timeout');
});

test('createOpenMeteoProvider 遇异常网络错误抛可分类 WeatherRequestError', async () => {
  const provider = createOpenMeteoProvider(async () => {
    throw new TypeError('offline');
  });
  await assert.rejects(
    () => provider.fetchWeather({ lat: 39.9, lon: 116.41 }),
    (error: unknown) => {
      const err = error as { reason?: string };
      return err.reason === 'network';
    },
  );
});

test('缓存写入淘汰过期网格：跨网格移动后旧模糊坐标不滞留，时钟退回旧格有效期也需重新请求', async () => {
  let now = 2_000_000;
  const oldAt = now;
  let fetchCount = 0;
  const fetch: WeatherFetchLike = async (_url, init) => {
    assert.equal(init?.credentials, 'omit');
    fetchCount += 1;
    return jsonResponse(openMeteoBody());
  };
  const client = createWeatherClient({ fetch, now: () => now });
  await client.getWeather(39.9042, 116.4074); // 格 39.90,116.41
  assert.equal(fetchCount, 1);

  // 过期后移动到另一格：写入新格时淘汰旧格。
  now = oldAt + WEATHER_CACHE_TTL_MS + 10;
  await client.getWeather(31.2304, 121.4737); // 格 31.23,121.47
  assert.equal(fetchCount, 2);
  // 新格仍在缓存内命中。
  await client.getWeather(31.231, 121.471);
  assert.equal(fetchCount, 2);

  // 把模拟时钟退回旧格原本的有效期：若旧格未被写入时全表淘汰，这里会命中旧缓存；
  // 必须重新请求才能证明旧格条目确实已从缓存删除。
  now = oldAt + 1;
  await client.getWeather(39.9042, 116.4074);
  assert.equal(fetchCount, 3);
});

test('无可用网络 provider 时不发起请求且 approximateLocation 保持 null', async () => {
  const originalFetch = globalThis.fetch;
  (globalThis as unknown as { fetch?: unknown }).fetch = undefined;
  try {
    const client = createWeatherClient();
    const result = await client.getWeather(31.2304, 121.4737);
    assert.equal(result.ok, false);
    assert.equal(result.unavailableReason, 'unavailable');
    assert.equal(result.approximateLocation, null);
    assert.equal(result.source, null);
  } finally {
    (globalThis as unknown as { fetch?: unknown }).fetch = originalFetch;
  }
});

