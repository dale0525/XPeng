/**
 * 本地存储键名集中定义（零依赖：可被 Node 单测直接 import）。
 *
 * 全部走一个 SharedPreferences（"xpeng"），键名写错在两侧都只会静默读到 null，
 * 所以一条键只有一处定义，`native.ts` 只做 re-export。
 *
 * 多车相关的两类键：
 *
 * 1. `vehicle.selectedVin.<uid>`：按**账号**隔离的当前活跃车。切号绝不能沿用上一个人
 *    选的车（哪怕 vin 恰好相同也不该共用存储：那是两个账号的数据）；
 * 2. `ui.proximity*.<vin>`：靠近判距的开关/标定/例外名单按**车**分桶。同一个人有两辆
 *    车时，A 车的标定值套到 B 车上就是永远不解锁或提前解锁。
 */

export const StorageKey = {
  session: 'session.v1',
  deviceId: 'device.id',
  lastRefresh: 'session.lastRefresh',
  theme: 'ui.theme',
  quickCommands: 'ui.quickCommands',
  /** 桌面组件专用的四项快捷池（已过滤 App-only/不支持项并补齐）；缺失时组件回退 `quickCommands`。 */
  widgetQuickCommands: 'ui.widgetQuickCommands',
  /** 组件点「尾门」时留下的待确认标记（'tailgateOpen'）；App 前台读取后拉起确认抽屉并清空。 */
  widgetPendingConfirm: 'widget.pendingConfirm',
  /**
   * 旧版全局键（单车时代）。**只用于迁移**：读到值就写进当前车的分桶再删除，
   * 保证老用户升级后标定与开关不丢，同时第二辆车不会继承第一辆的值。
   */
  proximity: 'ui.proximityAutoUnlock',
  proximityCalibration: 'ui.proximityCalibration',
  proximitySuppression: 'ui.proximitySuppression',
  /** 详细日志开关：打开后每轮 RSSI 与状态切换都落盘，便于排查判距问题。 */
  proximityVerboseLog: 'ui.proximityVerboseLog',
  /** 2x4 组件读的电量/续航快照，键名与原生 `WidgetSnapshot.KEY_SNAPSHOT` 一致。 */
  widgetSnapshot: 'widget.snapshot',
  /** 按账号保存的当前活跃车 vin 的前缀；完整键见 `selectedVinKey`。 */
  selectedVin: 'vehicle.selectedVin',
  /** 按账号保存的车辆档案本地缓存（离线冷启动用）；完整键见 `vehicleCacheKey`。 */
  vehicleCache: 'vehicle.cache',
  /** 远程启动授权窗口的到期时刻（ms），按车分桶；完整键见 `remoteStartExpiresAtKey`。 */
  remoteStartExpiresAt: 'vehicle.remoteStartExpiresAt',
  /** 调试接缝总开关（设置页读写）。 */
  debugSeams: 'debug.seams',
  /** 调试注入的模拟远程启动窗口标记（'1' = 窗口由调试接缝注入）。 */
  debugRemoteStartMock: 'debug.remoteStartMock',
  /** 调试接缝的在线门禁覆盖：'1' 强制在线 / '0' 强制离线 / 未设置 = 按真实链路。 */
  debugRemoteStartOnline: 'debug.remoteStartOnline',
  /**
   * 调试接缝的「模拟车型」覆盖（仅 UX 验收用）：只改「能力判定用的车型代号」，
   * 不伪造车控链路。值必须是 `DEBUG_TYPE_CODES` 之一，其它一律当作无覆盖。
   */
  debugVehicleTypeOverride: 'debug.vehicleTypeCode',
  /** 小米手表 Watch Gateway 的开关；缺省视为关闭，显式开启后才拉起前台服务。 */
  watchGateway: 'ui.watchGateway',
  /**
   * 离线演示模式的激活标志（仅 `__DEV__` 使用）。'1' = 已激活；登录页「演示模式」
   * 按钮置位，设置页退出登录时清除。release 不读写此键。
   */
  demoMode: 'debug.demoMode',
  /** 按车分桶的「本车蓝牙数字钥匙」总开关基键；完整键见 `bleKeyEnabledKey`。 */
  bleKeyEnabled: 'ui.bleKeyEnabled',
  /** 按车分桶的二代「参与靠近解闭锁测距采集」实验开关基键；完整键见 `expRangingKey`。缺省关。 */
  expRanging: 'ui.expRanging',
  /** 按车分桶的「开启三代蓝牙实验模式」实验开关基键；完整键见 `expV3Key`。缺省关。 */
  expV3: 'ui.expV3',
  /** 车型体检快照的基键；单桶键见 `healthSnapshotKey`（`diag.health.<8hex>`，不含明文 VIN）。 */
  healthSnapshot: 'diag.health',
  /** 体检快照的桶索引（LRU 裁剪与清空用；SharedPreferences 无枚举 API）。 */
  healthSnapshotIndex: 'diag.health.index',
  /** 体检快照的安装级稳定盐（首次生成 32 位 hex，永不出现在报告/日志）。 */
  healthSnapshotSalt: 'diag.health.salt',
  /** 已绑定的常用私桩蓝牙 MAC（规范化大写冒号分隔）；未绑定则定时启停私桩 fail-closed。 */
  pileMac: 'pile.mac',
  /** 定时任务三档高敏安全策略：deny / rules_only / all；缺失或非法回落 deny。 */
  schedulePolicy: 'schedule.policy',
  /** 定时任务规则列表 JSON（固定规则与 AI 任务）。 */
  scheduleTasks: 'schedule.tasks',
  /** 定时任务执行记录环 JSON（≤200 条、≤7 天，脱敏白名单）。 */
  scheduleLogs: 'schedule.logs',
  /** 槽位幂等表 JSON（taskId + slot + vin → 已认领时间，防 Doze 恢复重复补发）。 */
  scheduleSlots: 'schedule.slots',
  /** 外部触发开关与本地安全 token JSON。 */
  scheduleExternalTrigger: 'schedule.externalTrigger',
  /** 当前账号/车辆代次 epoch；切车/登出递增使旧授权立即失效。 */
  scheduleEpoch: 'schedule.epoch',
  /** 切车/登出递增 epoch 的撤销审计记录（{epoch, reason, at}，环形保留最近 20 条）。 */
  scheduleRevocations: 'schedule.revocations',
  /** 自动化事件历史（`eventHistory.v1`，原生单一写者持有，JS 只读/追加桥接）。 */
  scheduleEventHistory: 'eventHistory.v1',
  /** 自动化事件历史持久化分页游标（`(occurredAt, eventId)`）。 */
  scheduleEventHistoryCursor: 'eventHistory.cursor.v1',
} as const;

/** 靠近判距里按车分桶的三类配置。 */
export type ProximityPrefKind = 'autoUnlock' | 'calibration' | 'suppression';

/** 三类配置对应的旧全局键（迁移来源）。 */
export const PROXIMITY_LEGACY_KEY: Record<ProximityPrefKind, string> = {
  autoUnlock: StorageKey.proximity,
  calibration: StorageKey.proximityCalibration,
  suppression: StorageKey.proximitySuppression,
};

/** 按账号隔离的选中 vin 键；uid 为数字或字符串都能生成同一个键。 */
export function selectedVinKey(uid: string | number): string {
  const id = typeof uid === 'number' ? String(uid) : uid.trim();
  return `${StorageKey.selectedVin}.${id}`;
}

/** 按账号隔离的车辆档案缓存键；uid 为数字或字符串都能生成同一个键。 */
export function vehicleCacheKey(uid: string | number): string {
  const id = typeof uid === 'number' ? String(uid) : uid.trim();
  return `${StorageKey.vehicleCache}.${id}`;
}

/**
 * 按车分桶的配置键。
 *
 * vin 为空（还没拿到车辆）时退回旧全局键：此时写分桶等于给「不知道哪辆车」建桶，
 * 冷启动早于车辆列表的读取也就没有可继承的对象。
 */
export function proximityPrefKey(kind: ProximityPrefKind, vin: string | null | undefined): string {
  const base = PROXIMITY_LEGACY_KEY[kind];
  const id = typeof vin === 'string' ? vin.trim() : '';
  return id ? `${base}.${id}` : base;
}

/**
 * 远程启动窗口到期时刻的存储键，按车分桶。
 *
 * vin 为空时退回基础键（与 `proximityPrefKey` 同风格）：冷启动早于车辆列表时
 * 只能读写这个“不知道哪辆车”的桶，避免凭空给某个 vin 建桶。
 */
export function remoteStartExpiresAtKey(vin: string | null | undefined): string {
  const base = StorageKey.remoteStartExpiresAt;
  const id = typeof vin === 'string' ? vin.trim() : '';
  return id ? `${base}.${id}` : base;
}

/**
 * 「本车蓝牙数字钥匙」总开关的存储键，按车分桶（与 `proximityPrefKey` 同风格）。
 *
 * vin 为空时退回基础键：冷启动早于车辆列表时只能读写这个“不知道哪辆车”的桶，
 * 避免凭空给某个 vin 建桶。
 */
export function bleKeyEnabledKey(vin: string | null | undefined): string {
  const base = StorageKey.bleKeyEnabled;
  const id = typeof vin === 'string' ? vin.trim() : '';
  return id ? `${base}.${id}` : base;
}

/**
 * 二代「参与靠近解闭锁测距采集」实验开关的存储键，按车分桶（与 `bleKeyEnabledKey` 同约定）。
 * vin 为空时退回基础键（冷启动读）；写时要求非空 vin。
 */
export function expRangingKey(vin: string | null | undefined): string {
  const base = StorageKey.expRanging;
  const id = typeof vin === 'string' ? vin.trim() : '';
  return id ? `${base}.${id}` : base;
}

/**
 * 「开启三代蓝牙实验模式」实验开关的存储键，按车分桶（与 `bleKeyEnabledKey` 同约定）。
 * vin 为空时退回基础键（冷启动读）；写时要求非空 vin。
 */
export function expV3Key(vin: string | null | undefined): string {
  const base = StorageKey.expV3;
  const id = typeof vin === 'string' ? vin.trim() : '';
  return id ? `${base}.${id}` : base;
}

/**
 * 实验开关默认关语义：只有字面量 `'1'` 是开；缺失/`'0'`/空串/读失败一律 false。
 * 与 `bleKeyEnabled` 缺省开相反，切勿复用 `resolveBleKeyEnabled`。
 */
export function parseExpEnabled(raw: string | null | undefined): boolean {
  return raw === '1';
}

/**
 * 车型体检快照单桶键：`diag.health.<bucket>`（bucket 为安装级盐哈希的 8 位 hex）。
 *
 * 与 `bleKeyEnabledKey` 同风格：空 bucket 退回基础键；写时 bucket 必非空。
 * 桶键与桶内 JSON 都**不含明文 VIN**。
 */
export function healthSnapshotKey(bucket: string | null | undefined): string {
  const base = StorageKey.healthSnapshot;
  const id = typeof bucket === 'string' ? bucket.trim() : '';
  return id ? `${base}.${id}` : base;
}