import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { VehicleStatus } from '../packages/protocol/src/vehicles.ts';
import {
  extractVehicleLocationFromStatus,
  isValidGcj02Coordinate,
  vehicleLocationFromStatus,
} from '../packages/protocol/src/vehicle-location.ts';

function statusWithDrive(drive: Record<string, unknown> | undefined): VehicleStatus {
  return {
    instant: {},
    battery: { soc: 80 },
    interval: drive === undefined ? {} : { drive },
  } as unknown as VehicleStatus;
}

test('isValidGcj02Coordinate：有限数值、合法范围、排除 (0,0) 与空值', () => {
  assert.equal(isValidGcj02Coordinate(31.2304, 121.4737), true);
  assert.equal(isValidGcj02Coordinate(90, 180), true);
  assert.equal(isValidGcj02Coordinate(-90, -180), true);
  assert.equal(isValidGcj02Coordinate(0, 121.4), true);
  assert.equal(isValidGcj02Coordinate(31.2, 0), true);

  assert.equal(isValidGcj02Coordinate(0, 0), false);
  assert.equal(isValidGcj02Coordinate(90.0001, 120), false);
  assert.equal(isValidGcj02Coordinate(-90.0001, 120), false);
  assert.equal(isValidGcj02Coordinate(30, 180.0001), false);
  assert.equal(isValidGcj02Coordinate(30, -180.0001), false);
  assert.equal(isValidGcj02Coordinate(Number.NaN, 120), false);
  assert.equal(isValidGcj02Coordinate(30, Number.POSITIVE_INFINITY), false);
  assert.equal(isValidGcj02Coordinate(null, 120), false);
  assert.equal(isValidGcj02Coordinate(undefined, 120), false);
  assert.equal(isValidGcj02Coordinate('31.2', 121.4), false);
});

test('vehicleLocationFromStatus：与原 App 逻辑等价（仅 latitude/longitude + angle）', () => {
  assert.equal(vehicleLocationFromStatus(null), null);
  assert.equal(vehicleLocationFromStatus(undefined), null);
  assert.equal(vehicleLocationFromStatus(statusWithDrive(undefined)), null);

  assert.deepEqual(
    vehicleLocationFromStatus(
      statusWithDrive({ coordValid: 1, latitude: 31.2304, longitude: 121.4737, angle: 90 }),
    ),
    { lat: 31.2304, lon: 121.4737, headingDeg: 90 },
  );

  // coordValid=0 视为不可信。
  assert.equal(
    vehicleLocationFromStatus(
      statusWithDrive({ coordValid: 0, latitude: 31.2304, longitude: 121.4737, angle: 90 }),
    ),
    null,
  );

  // App 原逻辑不读取 lat/lon/headingDeg 别名。
  assert.equal(
    vehicleLocationFromStatus(
      statusWithDrive({ coordValid: 1, lat: 31.2304, lon: 121.4737, headingDeg: 45 }),
    ),
    null,
  );

  // 非法坐标与 (0,0) 拒绝；非有限航向回退 null。
  assert.equal(
    vehicleLocationFromStatus(statusWithDrive({ coordValid: 1, latitude: 0, longitude: 0 })),
    null,
  );
  assert.equal(
    vehicleLocationFromStatus(statusWithDrive({ coordValid: 1, latitude: 91, longitude: 120 })),
    null,
  );
  assert.equal(
    vehicleLocationFromStatus(statusWithDrive({ coordValid: 1, latitude: 30, longitude: 181 })),
    null,
  );
  assert.deepEqual(
    vehicleLocationFromStatus(
      statusWithDrive({
        coordValid: 1,
        latitude: 30,
        longitude: 120,
        angle: Number.NaN,
      }),
    ),
    { lat: 30, lon: 120, headingDeg: null },
  );
});

test('extractVehicleLocationFromStatus(allowAliases)：与原 tool-engine 逻辑等价', () => {
  assert.deepEqual(extractVehicleLocationFromStatus(null, { allowAliases: true }), {
    hasDrive: false,
    location: null,
  });
  assert.deepEqual(extractVehicleLocationFromStatus(statusWithDrive(undefined), { allowAliases: true }), {
    hasDrive: false,
    location: null,
  });

  // drive 存在但无任何已知定位字段：hasDrive=false。
  assert.deepEqual(
    extractVehicleLocationFromStatus(statusWithDrive({ angle: 12 }), { allowAliases: true }),
    { hasDrive: false, location: null },
  );

  // coordValid=0：hasDrive=true 但 location=null。
  assert.deepEqual(
    extractVehicleLocationFromStatus(
      statusWithDrive({ coordValid: 0, latitude: 31.2, longitude: 121.4 }),
      { allowAliases: true },
    ),
    { hasDrive: true, location: null },
  );

  // 别名 lat/lon 与 headingDeg。
  assert.deepEqual(
    extractVehicleLocationFromStatus(
      statusWithDrive({ coordValid: 1, lat: 39.9, lon: 116.4, headingDeg: 45 }),
      { allowAliases: true },
    ),
    { hasDrive: true, location: { lat: 39.9, lon: 116.4, headingDeg: 45 } },
  );

  // latitude 非 number 时回退 lat（保持 tool-engine 原行为）。
  assert.deepEqual(
    extractVehicleLocationFromStatus(
      statusWithDrive({ coordValid: 1, latitude: 'bad', lat: 39.9, lon: 116.4, angle: 30 }),
      { allowAliases: true },
    ),
    { hasDrive: true, location: { lat: 39.9, lon: 116.4, headingDeg: 30 } },
  );

  // 非法坐标：hasDrive=true、location=null。
  assert.deepEqual(
    extractVehicleLocationFromStatus(
      statusWithDrive({ coordValid: 1, latitude: 95, longitude: 116.4 }),
      { allowAliases: true },
    ),
    { hasDrive: true, location: null },
  );
  assert.deepEqual(
    extractVehicleLocationFromStatus(
      statusWithDrive({ coordValid: 1, latitude: 0, longitude: 0 }),
      { allowAliases: true },
    ),
    { hasDrive: true, location: null },
  );
});
