import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateScheduleGuards, type ScheduleGuardDeps } from '../apps/mobile/src/core/schedule-guards.ts';

function baseDeps(overrides: Partial<ScheduleGuardDeps> = {}): ScheduleGuardDeps {
  return {
    getPrivacySettings: async () => ({
      allowLocation: true,
      allowWifi: true,
      allowWeather: true,
      allowContextShare: true,
    }),
    currentLocation: async () => ({ lat: 31.23, lon: 121.47 }),
    weatherClient: {
      async getWeather() {
        return {
          ok: true,
          temperatureC: 18,
          apparentTemperatureC: 18,
          weatherCode: 1,
          weatherText: '晴',
          humidityPercent: 50,
          precipitationProbabilityPercent: 10,
          windSpeedKmh: 5,
          observedAt: '2026-01-01T00:00:00Z',
          approximateLocation: { lat: 31.2, lon: 121.5 },
          source: 'test',
          unavailableReason: null,
        } as never;
      },
    },
    currentSsid: async () => 'HomeWiFi',
    getBattery: async () => ({ level: 76, isCharging: true }),
    getNetworkTransport: async () => 'wifi',
    ...overrides,
  };
}

test('守卫：无守卫时直接通过且不触碰隐私 getter', async () => {
  let touched = 0;
  const report = await evaluateScheduleGuards(undefined, {
    getPrivacySettings: async () => {
      touched += 1;
      return null;
    },
    currentLocation: async () => {
      touched += 1;
      return null;
    },
  });
  assert.equal(report.ok, true);
  assert.equal(report.violations.length, 0);
  assert.equal(touched, 0);
});

test('守卫：allowLocation=false 时天气/定位硬门控，绝不调用定位或天气接口', async () => {
  let locationCalls = 0;
  let weatherCalls = 0;
  const report = await evaluateScheduleGuards(
    { maxOutsideTempC: 10, placeName: '家' },
    baseDeps({
      getPrivacySettings: async () => ({ allowLocation: false, allowWifi: false }),
      currentLocation: async () => {
        locationCalls += 1;
        return { lat: 31.23, lon: 121.47 };
      },
      weatherClient: {
        async getWeather() {
          weatherCalls += 1;
          return { ok: true, temperatureC: 5 } as never;
        },
      },
      getFrequentPlaces: async () => {
        locationCalls += 1;
        return [];
      },
    }),
  );
  assert.equal(report.ok, false);
  assert.equal(locationCalls, 0);
  assert.equal(weatherCalls, 0);
  assert.match(report.skippedReason ?? '', /未开启位置信息共享权限/);
  assert.equal(report.violations.some((v) => v.code === 'privacy_disabled'), true);
  assert.equal(report.snapshot.outsideTempC, null);
});

test('守卫：allowWifi=false 时绝不读取 SSID，requireWifi 明确中文跳过', async () => {
  let ssidCalls = 0;
  const report = await evaluateScheduleGuards(
    { phone: { requireWifi: true } },
    baseDeps({
      getPrivacySettings: async () => ({ allowLocation: false, allowWifi: false }),
      currentSsid: async () => {
        ssidCalls += 1;
        return 'HomeWiFi';
      },
    }),
  );
  assert.equal(report.ok, false);
  assert.equal(ssidCalls, 0);
  assert.match(report.skippedReason ?? '', /未开启 Wi-Fi 信息共享权限/);
  assert.equal(report.snapshot.wifiConnected, null);
});

test('守卫：室外温度不满足给出人话原因并保留脱敏结构化快照', async () => {
  const report = await evaluateScheduleGuards(
    { maxOutsideTempC: 10 },
    baseDeps(),
  );
  assert.equal(report.ok, false);
  assert.match(report.skippedReason ?? '', /室外 18℃ 未低于 10℃/);
  assert.equal(report.snapshot.outsideTempC, 18);
  assert.equal(report.snapshot.weatherText, '晴');
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('31.23'), false);
  assert.equal(serialized.includes('121.47'), false);
});

test('守卫：车况/手机/充电桩多条件求值与中文原因', async () => {
  const failedBattery = await evaluateScheduleGuards(
    { minBatteryPercent: 80, requireOnline: true, requirePileConnected: true },
    baseDeps({
      getVehicleSnapshot: async () => ({
        batteryPercent: 65,
        online: false,
        pileConnected: false,
      }),
    }),
  );
  assert.equal(failedBattery.ok, false);
  assert.match(failedBattery.skippedReason ?? '', /车辆电量 65% 低于要求的 80%/);
  assert.match(failedBattery.skippedReason ?? '', /车辆当前不在线/);
  assert.match(failedBattery.skippedReason ?? '', /充电桩未连接/);

  const failedPhone = await evaluateScheduleGuards(
    { phone: { requireCharging: true, minBatteryPercent: 90, requireWifi: true } },
    baseDeps({
      getBattery: async () => ({ level: 50, isCharging: false }),
      currentSsid: async () => null,
      getNetworkTransport: async () => 'cellular',
    }),
  );
  assert.equal(failedPhone.ok, false);
  assert.match(failedPhone.skippedReason ?? '', /手机未在充电/);
  assert.match(failedPhone.skippedReason ?? '', /手机电量 50% 低于要求的 90%/);
  assert.match(failedPhone.skippedReason ?? '', /手机未连接 Wi-Fi/);
});

test('守卫：降雨不允许与最低温度生效', async () => {
  const rain = await evaluateScheduleGuards(
    { weather: { allowRain: false } },
    baseDeps({
      weatherClient: {
        async getWeather() {
          return {
            ok: true,
            temperatureC: 12,
            weatherText: '小雨',
            precipitationProbabilityPercent: 80,
            unavailableReason: null,
          } as never;
        },
      },
    }),
  );
  assert.equal(rain.ok, false);
  assert.match(rain.skippedReason ?? '', /不允许雨雪天气/);
  const cold = await evaluateScheduleGuards(
    { minOutsideTempC: 20 },
    baseDeps(),
  );
  assert.equal(cold.ok, false);
  assert.match(cold.skippedReason ?? '', /室外 18℃ 未高于 20℃/);
});

test('守卫：无 phone 时 wifiSsids 仍生效；allowWifi=false 硬门控', async () => {
  let ssidCalls = 0;
  const blocked = await evaluateScheduleGuards(
    { wifiSsids: ['HomeWiFi'] },
    baseDeps({
      getPrivacySettings: async () => ({ allowLocation: false, allowWifi: false }),
      currentSsid: async () => {
        ssidCalls += 1;
        return 'HomeWiFi';
      },
    }),
  );
  assert.equal(blocked.ok, false);
  assert.equal(ssidCalls, 0);
  assert.match(blocked.skippedReason ?? '', /未开启 Wi-Fi 信息共享权限/);
  assert.equal(blocked.snapshot.wifiConnected, null);

  const hit = await evaluateScheduleGuards(
    { wifiSsids: ['HomeWiFi'] },
    baseDeps({ currentSsid: async () => 'HomeWiFi' }),
  );
  assert.equal(hit.ok, true);
  assert.equal(hit.snapshot.wifiConnected, true);
  assert.equal(hit.evaluated.includes('wifiSsids'), true);

  const miss = await evaluateScheduleGuards(
    { wifiSsids: ['OfficeWiFi'] },
    baseDeps({ currentSsid: async () => 'HomeWiFi' }),
  );
  assert.equal(miss.ok, false);
  assert.match(miss.skippedReason ?? '', /未命中指定网络/);
});

test('守卫：placeName 命中/未命中/常用地点缺失', async () => {
  const deps = (places: Array<{ name: string; lat: number; lon: number; radiusM?: number }>) =>
    baseDeps({
      currentLocation: async () => ({ lat: 31.23, lon: 121.47 }),
      getFrequentPlaces: async () => places as never,
    });
  const hit = await evaluateScheduleGuards(
    { placeName: '家' },
    deps([{ name: '家', lat: 31.23, lon: 121.47, radiusM: 200 }]),
  );
  assert.equal(hit.ok, true);
  assert.equal(hit.snapshot.matchedPlace, true);

  const wrongName = await evaluateScheduleGuards(
    { placeName: '公司' },
    deps([{ name: '家', lat: 31.23, lon: 121.47, radiusM: 200 }]),
  );
  assert.equal(wrongName.ok, false);
  assert.match(wrongName.skippedReason ?? '', /未命中指定常用地点/);

  const far = await evaluateScheduleGuards(
    { placeName: '家' },
    deps([{ name: '家', lat: 39.9, lon: 116.4, radiusM: 200 }]),
  );
  assert.equal(far.ok, false);
  assert.match(far.skippedReason ?? '', /未命中常用地点/);
});

test('守卫：maxTempC 边界相等不误跳过', async () => {
  const report = await evaluateScheduleGuards({ weather: { maxTempC: 18 } }, baseDeps());
  assert.equal(report.ok, true);
  const over = await evaluateScheduleGuards({ weather: { maxTempC: 17.9 } }, baseDeps());
  assert.equal(over.ok, false);
  assert.match(over.skippedReason ?? '', /未低于或等于/);
});

test('守卫：瞬态快照缺失时 fail-closed 跳过并说明原因', async () => {
  const report = await evaluateScheduleGuards(
    { minBatteryPercent: 20 },
    baseDeps({ getVehicleSnapshot: async () => null }),
  );
  assert.equal(report.ok, false);
  assert.match(report.skippedReason ?? '', /未获取到车辆电量/);
});

test('守卫：体感温度优先 apparentTemperatureC，室外气温仍读 temperatureC，快照独立展示', async () => {
  const weatherDeps = (weather: Record<string, unknown>) =>
    baseDeps({
      weatherClient: {
        async getWeather() {
          return {
            ok: true,
            temperatureC: 30,
            apparentTemperatureC: 10,
            weatherText: '晴',
            precipitationProbabilityPercent: 10,
            unavailableReason: null,
            ...weather,
          } as never;
        },
      },
    });

  // 体感 10℃ 满足 maxTempC=15（室外 30℃ 不参与体感判定）。
  const apparentOk = await evaluateScheduleGuards({ weather: { maxTempC: 15 } }, weatherDeps({}));
  assert.equal(apparentOk.ok, true);
  assert.equal(apparentOk.snapshot.outsideTempC, 30);
  assert.equal(apparentOk.snapshot.apparentTempC, 10);

  // 体感 10℃ 低于 minTempC=20：给出体感口径人话原因。
  const apparentMin = await evaluateScheduleGuards({ weather: { minTempC: 20 } }, weatherDeps({}));
  assert.equal(apparentMin.ok, false);
  assert.match(apparentMin.skippedReason ?? '', /体感 10℃ 未高于 20℃/);
  assert.equal(apparentMin.snapshot.outsideTempC, 30);
  assert.equal(apparentMin.snapshot.apparentTempC, 10);

  // 室外气温守卫继续读 temperatureC：30℃ 不满足 maxOutsideTempC=25。
  const outside = await evaluateScheduleGuards(
    { maxOutsideTempC: 25 },
    weatherDeps({}),
  );
  assert.equal(outside.ok, false);
  assert.match(outside.skippedReason ?? '', /室外 30℃ 未低于 25℃/);
  assert.equal(outside.snapshot.outsideTempC, 30);
  assert.equal(outside.snapshot.apparentTempC, 10);
});

test('守卫：apparentTemperatureC 缺失/null/NaN 时体感温度安全回退 temperatureC', async () => {
  for (const apparent of [undefined, null, Number.NaN]) {
    const report = await evaluateScheduleGuards(
      { weather: { maxTempC: 15 } },
      baseDeps({
        weatherClient: {
          async getWeather() {
            return {
              ok: true,
              temperatureC: 12,
              ...(apparent !== undefined ? { apparentTemperatureC: apparent } : {}),
              weatherText: '多云',
              precipitationProbabilityPercent: 10,
              unavailableReason: null,
            } as never;
          },
        },
      }),
    );
    assert.equal(report.ok, true, `apparent=${String(apparent)} 应回退 12℃`);
    assert.equal(report.snapshot.outsideTempC, 12);
    assert.equal(report.snapshot.apparentTempC, 12);

    const over = await evaluateScheduleGuards(
      { weather: { minTempC: 20 } },
      baseDeps({
        weatherClient: {
          async getWeather() {
            return {
              ok: true,
              temperatureC: 12,
              ...(apparent !== undefined ? { apparentTemperatureC: apparent } : {}),
              weatherText: '多云',
              precipitationProbabilityPercent: 10,
              unavailableReason: null,
            } as never;
          },
        },
      }),
    );
    assert.equal(over.ok, false, `apparent=${String(apparent)} 回退后 12℃ 不满足 minTempC=20`);
    assert.match(over.skippedReason ?? '', /体感 12℃ 未高于 20℃/);
    assert.equal(over.snapshot.apparentTempC, 12);
  }
});

test('守卫：apparentTemperatureC=0℃ 保持 0 值，不被 falsy 回退到室外温度', async () => {
  const deps = baseDeps({
    weatherClient: {
      async getWeather() {
        return {
          ok: true,
          temperatureC: 10,
          apparentTemperatureC: 0,
          weatherText: '晴',
          precipitationProbabilityPercent: 0,
          unavailableReason: null,
        } as never;
      },
    },
  });
  const over = await evaluateScheduleGuards({ weather: { minTempC: 5 } }, deps);
  assert.equal(over.ok, false);
  assert.match(over.skippedReason ?? '', /体感 0℃ 未高于 5℃/);
  assert.equal(over.snapshot.outsideTempC, 10);
  assert.equal(over.snapshot.apparentTempC, 0);

  const ok = await evaluateScheduleGuards({ weather: { maxTempC: 5 } }, deps);
  assert.equal(ok.ok, true);
  assert.equal(ok.snapshot.apparentTempC, 0);
});
