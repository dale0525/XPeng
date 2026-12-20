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

/**
 * 一次切车该对蓝牙运行态做什么（方案 1b）。
 *
 * - `ignore-not-ready`：有车对象但车型代号还没就绪（空/空白）。冷启动/后台刷新会在
 *   车辆未就绪时先送一帧空车型，若当成 unsupported 就会「关蓝牙→下一帧又开」抖动
 *   （2026-12-20 12:32:36 `cap typeCode= bleKeyVersion=-1 tier=unsupported` → bluetooth
 *   disabled → 12:32:39 tier=verified 恢复）。这种帧不碰蓝牙，保持现状。
 * - `disable`：确实无车（登出/未选中）、车型真不支持蓝牙、或用户明确关掉开关。
 * - `keep`：正常车型且开关未关，按正常切车流程停旧开新。
 *
 * 纯函数（不碰存储/网络），便于单测“瞬态空车型不关蓝牙 & 真不支持/明确禁用仍关”。
 */
export type BleVehicleSwitch = 'ignore-not-ready' | 'keep' | 'disable';

/**
 * 切车目标是否是「有车对象但车型代号还没就绪」的瞬态帧。
 *
 * 同步判定（不依赖存储、不 await）：供 `switchVehicle` 在递增代次前快速短路，
 * 避免为未就绪帧多做一次存储 IO，也不破坏「同步递增代次抢占」的防并发契约。
 */
export function isBleSwitchNotReady(input: { hasVehicle: boolean; typeCode: string }): boolean {
  return input.hasVehicle && input.typeCode.trim() === '';
}

export function decideBleSwitchForVehicle(input: {
  hasVehicle: boolean;
  typeCode: string;
  /** 本车数字钥匙当前是否生效（= effectiveBleEnabled 的结果）。 */
  bleEnabled: boolean;
}): BleVehicleSwitch {
  if (!input.hasVehicle) return 'disable';
  if (isBleSwitchNotReady({ hasVehicle: true, typeCode: input.typeCode })) return 'ignore-not-ready';
  return input.bleEnabled ? 'keep' : 'disable';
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
