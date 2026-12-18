import type { BleV2MaterialCall } from './ble-v2-material.ts';
import { bleV2Supported } from './vehicle-capability.ts';

export interface BleV2Context {
  vin: string;
  mac: string;
  keyMac: string;
  messageId: number;
}

/**
 * 仅表示「这辆车是 P5（DF）」。
 *
 * 本期它已**不再是**「是否支持蓝牙数字钥匙」的判据——那件事交给
 * `effectiveBleEnabled` / `bleV2Supported`。这里只保留给「仅 P5」的功能
 * （直线召唤的专属路径等）。别再拿它去当蓝牙支持门。
 */
export function isP5BleV2Vehicle(vehicle: { vehicleTypeCode: string }): boolean {
  return vehicle.vehicleTypeCode === 'DF';
}

/**
 * 「本车蓝牙数字钥匙」总开关的纯裁决：tier 决定是否支持，存储原始值决定是否被关。
 *
 * - `unsupported` 车型恒 false，且根本不看存储；
 * - 只有字面量 `'0'` 表示用户关闭；`null`/`undefined`（未存过）、`'1'`、空串、读失败
 *   一律取缺省「开」（P5 存储里没有该键 → 缺省开 → 零回归）。
 */
export function resolveBleKeyEnabled(typeCode: string, storedFlag: string | null | undefined): boolean {
  if (!bleV2Supported(typeCode)) return false;
  return storedFlag !== '0';
}

/**
 * 当前车「本车蓝牙数字钥匙」总开关的原始存储值（模块级运行时镜像）。
 *
 * 存储读取是异步的，而路由/组件的判据需要同步；由 `ble.ts` 在切车、拨开关时把
 * 该车存储里的原始值同步写入这里，`effectiveBleEnabled` 据此裁决。缺省 null = 未存过 = 开。
 */
let bleKeyEnabledRaw: string | null = null;

/** 更新当前车开关的原始存储值；null/undefined 归一为 null（缺省开）。 */
export function setBleKeyEnabledFlag(raw: string | null | undefined): void {
  bleKeyEnabledRaw = typeof raw === 'string' ? raw : null;
}

/** 本车蓝牙数字钥匙是否生效（= bleV2Supported(code) && storedFlag !== '0'）。 */
export function effectiveBleEnabled(vehicle: { vehicleTypeCode: string }): boolean {
  return resolveBleKeyEnabled(vehicle.vehicleTypeCode, bleKeyEnabledRaw);
}

const infoPath = '/digital-key/v2/key/ble/getBleInfo';

/** Preparation only: fetching context must never consume a message or touch BLE radio. */
export class BleV2ContextService {
  private readonly contexts = new Map<string, BleV2Context>();
  private readonly pending = new Map<string, Promise<BleV2Context>>();
  private generation = 0;

  private readonly call: BleV2MaterialCall;
  private readonly materials: { prepare(accountId: string | number, vin: string): Promise<void> };

  constructor(call: BleV2MaterialCall,
    materials: { prepare(accountId: string | number, vin: string): Promise<void> }) {
    this.call = call;
    this.materials = materials;
  }

  get(accountId: string | number, vin: string): BleV2Context | undefined {
    const context = this.contexts.get(JSON.stringify([String(accountId), vin]));
    return context && { ...context };
  }

  async prepare(accountId: string | number, vin: string): Promise<BleV2Context> {
    const key = JSON.stringify([String(accountId), vin]);
    const cached = this.get(accountId, vin);
    if (cached) return cached;
    const pending = this.pending.get(key);
    if (pending) return { ...await pending };
    const generation = this.generation;
    const request = this.load(accountId, vin, key, generation);
    this.pending.set(key, request);
    try {
      return { ...await request };
    } finally {
      if (this.pending.get(key) === request) this.pending.delete(key);
    }
  }

  reset(): void {
    this.generation++;
    this.contexts.clear();
    this.pending.clear();
  }

  private async load(accountId: string | number, vin: string, key: string,
    generation: number): Promise<BleV2Context> {
    const data = await this.call(infoPath, { vin });
    if (generation !== this.generation) throw new Error('BLE V2 context reset during request');
    const macAddress = data !== null && typeof data === 'object'
      ? (data as Record<string, unknown>).macAddress : undefined;
    if (typeof macAddress !== 'string' || !/^(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(macAddress)) {
      throw new Error(`${infoPath}: unsupported macAddress response`);
    }
    await this.materials.prepare(accountId, vin);
    if (generation !== this.generation) throw new Error('BLE V2 context reset during request');
    // Android connects getRemoteDevice(mac); that peripheral address is also the auth key string.
    const mac = macAddress.toUpperCase();
    const context = { vin, mac, keyMac: mac, messageId: 1 };
    this.contexts.set(key, context);
    return context;
  }
}
