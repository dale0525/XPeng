/**
 * 离线地理纯函数单测（Issue #48）：GCJ-02 ↔ WGS-84 往返精度、境外直通、
 * Haversine 算距、公里级模糊坐标、常用地点命中与 WMO 天气码中文映射。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  gcj02ToWgs84,
  haversineDistance,
  haversineDistanceKm,
  haversineDistanceMeters,
  matchFrequentPlace,
  outOfChina,
  roundCoordKm,
  weatherCodeToChinese,
  wgs84ToGcj02,
  wmoWeatherCodeToChinese,
} from '../packages/protocol/src/geo.ts';

test('GCJ-02 ↔ WGS-84 国内坐标可往返还原，且纠偏偏移在预期量级', () => {
  const wgs = { lat: 39.9087, lon: 116.3975 };
  const gcj = wgs84ToGcj02(wgs.lat, wgs.lon);
  // 北京地区 GCJ 偏移通常在数百米量级。
  assert.ok(Math.abs(gcj.lat - wgs.lat) > 0.0005);
  assert.ok(Math.abs(gcj.lon - wgs.lon) > 0.0005);
  assert.ok(Math.abs(gcj.lat - wgs.lat) < 0.01);
  assert.ok(Math.abs(gcj.lon - wgs.lon) < 0.01);

  const back = gcj02ToWgs84(gcj.lat, gcj.lon);
  assert.ok(Math.abs(back.lat - wgs.lat) < 1e-6, `lat 误差：${back.lat - wgs.lat}`);
  assert.ok(Math.abs(back.lon - wgs.lon) < 1e-6, `lon 误差：${back.lon - wgs.lon}`);
  // 消除未纠偏的数百米偏差：纠偏后距离小于 1 米。
  assert.ok(haversineDistanceMeters(back, wgs) < 1);
});

test('境外坐标双向直通不改写', () => {
  const tokyo = { lat: 35.681236, lon: 139.767125 };
  assert.equal(outOfChina(tokyo.lat, tokyo.lon), true);
  assert.deepEqual(wgs84ToGcj02(tokyo.lat, tokyo.lon), tokyo);
  assert.deepEqual(gcj02ToWgs84(tokyo.lat, tokyo.lon), tokyo);

  const london = { lat: 51.5074, lon: -0.1278 };
  assert.equal(outOfChina(london.lat, london.lon), true);
  assert.deepEqual(wgs84ToGcj02(london.lat, london.lon), london);
  assert.deepEqual(gcj02ToWgs84(london.lat, london.lon), london);
});

test('Haversine 算距：0.01° 纬度约 1.11 km，米/公里与重载一致', () => {
  const a = { lat: 31.23, lon: 121.47 };
  const b = { lat: 31.24, lon: 121.47 };
  const meters = haversineDistanceMeters(a, b);
  assert.ok(meters > 1100 && meters < 1120, `实际 ${meters}`);
  assert.ok(Math.abs(haversineDistanceKm(a, b) - meters / 1000) < 1e-12);
  assert.equal(haversineDistance(a, b), meters);
  assert.equal(haversineDistanceMeters(a.lat, a.lon, b.lat, b.lon), meters);
  assert.equal(haversineDistanceKm(a.lat, a.lon, b.lat, b.lon), meters / 1000);
  assert.equal(haversineDistanceMeters(a, a), 0);
});

test('roundCoordKm 严格按 toFixed(2) 舍入到两位小数（公里级）', () => {
  assert.deepEqual(roundCoordKm(22.543096, 114.057865), { lat: 22.54, lon: 114.06 });
  assert.deepEqual(roundCoordKm(31.234, 121.476), { lat: 31.23, lon: 121.48 });
  assert.deepEqual(roundCoordKm(-0.001, -0.004), { lat: 0, lon: 0 });
  assert.deepEqual(roundCoordKm(0, 0), { lat: 0, lon: 0 });
});

test('常用地点命中判定：半径内返回最近地点，无位置/超半径/坏数据不命中', () => {
  const places = [
    { id: 'home', name: '家', lat: 31.23, lon: 121.47, radiusM: 200 },
    { id: 'office', name: '公司', lat: 31.2305, lon: 121.4705, radiusM: 500 },
  ];
  const hit = matchFrequentPlace(places, { lat: 31.2304, lon: 121.4704 });
  assert.ok(hit);
  assert.equal(hit.name, '公司');
  assert.ok(hit.distanceM > 0 && hit.distanceM < 500);
  assert.ok(Math.abs(hit.distanceKm - hit.distanceM / 1000) < 1e-12);
  assert.equal(matchFrequentPlace(places, null), null);
  assert.equal(matchFrequentPlace([], { lat: 31.23, lon: 121.47 }), null);
  assert.equal(matchFrequentPlace(places, { lat: 30, lon: 120 }), null);
  // 缺省半径 100m 生效。
  const small = matchFrequentPlace([{ name: '门口', lat: 31.23, lon: 121.47 }], {
    lat: 31.2315,
    lon: 121.47,
  });
  assert.equal(small, null);
});

test('WMO weather_code 映射中文现象，未知/非法码有中文兜底', () => {
  assert.equal(wmoWeatherCodeToChinese(0), '晴');
  assert.equal(wmoWeatherCodeToChinese(3), '阴');
  assert.equal(wmoWeatherCodeToChinese(61), '小雨');
  assert.equal(wmoWeatherCodeToChinese(95), '雷阵雨');
  assert.equal(weatherCodeToChinese(99), '雷阵雨伴大冰雹');
  for (const code of [4, 999, -1, null, undefined, Number.NaN]) {
    const text = wmoWeatherCodeToChinese(code as never);
    assert.ok(text.includes('未知'), `${String(code)} → ${text}`);
    assert.ok(/[\u4e00-\u9fa5]/.test(text));
  }
});

test('Issue #48 复审：非整数天气码返回中文兜底，非有限坐标/距离安全不误算', () => {
  for (const code of [-0.5, 0.5, 12.34, 3.999]) {
    const text = wmoWeatherCodeToChinese(code);
    assert.ok(text.includes('未知'), `${code} → ${text}`);
    assert.notEqual(text, '晴');
  }
  // 非有限输入不抛错、不产生误算数值。
  const badWgs = wgs84ToGcj02(Number.NaN, 116.3975);
  assert.ok(Number.isNaN(badWgs.lat));
  assert.equal(badWgs.lon, 116.3975);
  const badGcj = gcj02ToWgs84(39.9087, Number.POSITIVE_INFINITY);
  assert.equal(badGcj.lat, 39.9087);
  assert.equal(badGcj.lon, Number.POSITIVE_INFINITY);
  const badRound = roundCoordKm(Number.NaN, 22.543096);
  assert.ok(Number.isNaN(badRound.lat));
  assert.equal(badRound.lon, 22.543096, '非有限输入不做部分舍入');
  assert.ok(Number.isNaN(haversineDistanceMeters({ lat: Number.NaN, lon: 121.47 }, { lat: 31.24, lon: 121.47 })));
  assert.ok(Number.isNaN(haversineDistanceKm({ lat: 31.23, lon: 121.47 }, { lat: Number.POSITIVE_INFINITY, lon: 121.47 })));
});
