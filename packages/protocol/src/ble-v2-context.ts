import type { BleV2MaterialCall } from './ble-v2-material.ts';
import { bleV2Supported } from './vehicle-capability.ts';

export interface BleV2SlaveMac {
  name: string;
  mac: string;
  hv?: string;
  partNo?: string;
}

export interface BleV2Context {
  vin: string;
  mac: string;
  keyMac: string;
  messageId: number;
  hv?: string;
  partNo?: string;
  slaveMacList?: BleV2SlaveMac[];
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
const MAC_PATTERN = /^(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;

/** Preparation only: fetching context must never consume a message or touch BLE radio. */
export class BleV2ContextService {
  private readonly contexts = new Map<string, BleV2Context>();
  private readonly pending = new Map<string, Promise<BleV2Context>>();
  private readonly keyVersions = new Map<string, number>();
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
    return context && copyContext(context);
  }

  /** 只读别名：离线 Vault 装载后的读取路径不产生任何副作用的语义更明确。 */
  peek(accountId: string | number, vin: string): BleV2Context | undefined {
    return this.get(accountId, vin);
  }

  /**
   * 离线装载：把加密 Vault 中的 bleInfo 直接写入内存上下文（不触发 HTTP）。
   * 校验 vin / mac / keyMac / messageId 合法且 vin 匹配，非法输入不写入并返回 undefined。
   */
  importContext(accountId: string | number, vin: string, context: BleV2Context): BleV2Context | undefined {
    if (!isValidBleV2Context(context) || context.vin !== vin) return undefined;
    const key = keyOf(accountId, vin);
    const stored = copyContext(context);
    this.contexts.set(key, stored);
    this.bumpKeyVersion(key);
    return copyContext(stored);
  }

  /** 清除某辆车的上下文缓存（不影响同账号其他车辆）。 */
  clear(accountId: string | number, vin: string): void {
    const key = keyOf(accountId, vin);
    this.contexts.delete(key);
    this.pending.delete(key);
    this.bumpKeyVersion(key);
  }

  /**
   * 纯拉取 getBleInfo，不写入内存缓存也不触发材料准备（与 prepare 分开供 Vault 刷新用）。
   * 调用方必须通过代次围栏并在 Vault 落盘成功后再 `importContext` 激活。
   */
  async fetchRemote(accountId: string | number, vin: string): Promise<BleV2Context> {
    const key = keyOf(accountId, vin);
    const generation = this.generation;
    const version = this.keyVersion(key);
    const data = await this.call(infoPath, { vin });
    const context = this.parseContextResponse(data, vin, generation);
    if (version !== this.keyVersion(key)) throw new Error('BLE V2 context reset during request');
    return copyContext(context);
  }

  async prepare(accountId: string | number, vin: string): Promise<BleV2Context> {
    const key = keyOf(accountId, vin);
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
    for (const key of this.keyVersions.keys()) this.bumpKeyVersion(key);
  }

  private keyVersion(key: string): number {
    return this.keyVersions.get(key) ?? 0;
  }

  private bumpKeyVersion(key: string): void {
    this.keyVersions.set(key, this.keyVersion(key) + 1);
  }

  private parseContextResponse(data: unknown, vin: string, generation: number): BleV2Context {
    if (generation !== this.generation) throw new Error('BLE V2 context reset during request');
    const record = data !== null && typeof data === 'object' && !Array.isArray(data)
      ? data as Record<string, unknown> : null;
    const macAddress = record?.macAddress;
    if (typeof macAddress !== 'string' || !MAC_PATTERN.test(macAddress)) {
      throw new Error(`${infoPath}: unsupported macAddress response`);
    }
    // Android connects getRemoteDevice(mac); that peripheral address is also the auth key string.
    const mac = macAddress.toUpperCase();
    const context: BleV2Context = { vin, mac, keyMac: mac, messageId: 1 };
    const hv = optionalNonEmptyString(record?.hv);
    const partNo = optionalNonEmptyString(record?.partNo);
    if (hv) context.hv = hv;
    if (partNo) context.partNo = partNo;
    const slaveMacList = parseSlaveMacList(record?.slaveMacList);
    if (slaveMacList) context.slaveMacList = slaveMacList;
    return context;
  }

  private async load(accountId: string | number, vin: string, key: string,
    generation: number): Promise<BleV2Context> {
    const version = this.keyVersion(key);
    const data = await this.call(infoPath, { vin });
    const context = this.parseContextResponse(data, vin, generation);
    await this.materials.prepare(accountId, vin);
    if (generation !== this.generation) throw new Error('BLE V2 context reset during request');
    if (version !== this.keyVersion(key)) throw new Error('BLE V2 context reset during request');
    this.contexts.set(key, context);
    return context;
  }
}

function keyOf(accountId: string | number, vin: string): string {
  return JSON.stringify([String(accountId), vin]);
}

function optionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseSlaveMacList(value: unknown): BleV2SlaveMac[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: BleV2SlaveMac[] = [];
  for (const item of value) {
    if (out.length >= 32) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.name !== 'string' || record.name.length === 0) continue;
    if (typeof record.mac !== 'string' || !MAC_PATTERN.test(record.mac)) continue;
    const entry: BleV2SlaveMac = { name: record.name, mac: record.mac.toUpperCase() };
    const hv = optionalNonEmptyString(record.hv);
    const partNo = optionalNonEmptyString(record.partNo);
    if (hv) entry.hv = hv;
    if (partNo) entry.partNo = partNo;
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

function copySlaveMacList(list: BleV2SlaveMac[]): BleV2SlaveMac[] {
  return list.map(entry => ({ ...entry }));
}

function copyContext(context: BleV2Context): BleV2Context {
  const copy: BleV2Context = {
    vin: context.vin,
    mac: context.mac.toUpperCase(),
    keyMac: context.keyMac.toUpperCase(),
    messageId: context.messageId,
  };
  if (context.hv !== undefined) copy.hv = context.hv;
  if (context.partNo !== undefined) copy.partNo = context.partNo;
  if (context.slaveMacList !== undefined) copy.slaveMacList = copySlaveMacList(context.slaveMacList);
  return copy;
}

function isValidBleV2Context(value: unknown): value is BleV2Context {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!(typeof record.vin === 'string' && record.vin.length > 0
    && typeof record.mac === 'string' && MAC_PATTERN.test(record.mac)
    && typeof record.keyMac === 'string' && MAC_PATTERN.test(record.keyMac)
    && typeof record.messageId === 'number' && Number.isInteger(record.messageId) && record.messageId >= 0)) {
    return false;
  }
  for (const key of ['hv', 'partNo'] as const) {
    if (record[key] !== undefined && (typeof record[key] !== 'string' || record[key]!.length === 0)) return false;
  }
  if (record.slaveMacList !== undefined) {
    if (!Array.isArray(record.slaveMacList) || record.slaveMacList.length > 32) return false;
    for (const item of record.slaveMacList) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const entry = item as Record<string, unknown>;
      if (typeof entry.name !== 'string' || entry.name.length === 0) return false;
      if (typeof entry.mac !== 'string' || !MAC_PATTERN.test(entry.mac)) return false;
      if (entry.hv !== undefined && (typeof entry.hv !== 'string' || entry.hv.length === 0)) return false;
      if (entry.partNo !== undefined && (typeof entry.partNo !== 'string' || entry.partNo.length === 0)) return false;
    }
  }
  return true;
}

