/**
 * 桌面组件与 JS 侧的接口：下发指令、回写完整状态快照。
 *
 * 组件上的按钮不是打开 App，而是由 `WidgetHeadlessService` 起一个无界面 JS 任务
 * 直接下发——签名、密钥池、MQTT 凭据全在这一侧，原生拿不到。因此这个模块承担两件事：
 *
 * 1. `runWidgetCommand()`：组件点击后的完整下发流程，可脱离界面运行；
 * 2. `publishStatus()`：把 MQTT 读到的整包状态写回快照，让组件重画并显示执行反馈。
 *
 * 两条路径都复用 `carLink`，不另建一套连接逻辑。
 *
 * 快照的键名与原生 `WidgetSnapshot.kt` 必须逐字一致（同一个 SharedPreferences
 * "xpeng"、同一个键 `widget.snapshot`）。两侧都会写这份 JSON，所以写入一律走
 * 「读旧 JSON → 合并补丁 → 写回」，不能整包覆盖：原生写的是执行反馈，JS 写的是
 * 车辆读数，覆盖会把对方刚写的那几个字段清掉。
 */
import { carLink, type LinkState } from './car';
import { native, readSelectedVin, StorageKey, xpLog } from './native';
import { sessionStore } from './session';
import type { Vehicle, VehicleStatus } from '@xpeng/protocol/src/vehicles';
import { COMMANDS } from '@xpeng/protocol/src/commands';
import type { CommandDef } from '@xpeng/protocol/src/commands';
import { sendVehicleCommand } from '@xpeng/protocol/src/ble-v2-routing';
import { bleLink } from './ble';
import { CUSTOM_COMMAND_IDS, isAppOnlyCommand, type CustomCommandId } from './quick-commands';
import { selectVehicle } from '@xpeng/protocol/src/vehicle-selection';
import { lockDirection, triState } from './widget-lock';
import { clearVehicleCache, readVehicleCache, type VehicleCacheStorage } from './vehicle-cache';
import { clearRemoteCapabilitiesCache } from './remote-capabilities';

/** 组件上能触发的动作：主 App 的 14 项快捷指令 + 手动刷新。 */
export type WidgetCommandId = CustomCommandId | 'refresh';

export type WidgetCommandOutcome =
  | { ok: true }
  | { ok: false; reason: 'anonymous' | 'no-vehicle' | 'unsupported' | 'ble-off' | 'failed'; detail: string };

/**
 * 显式覆盖开关类动作的方向。
 *
 * 默认情况下 `doorLock` / `acOn` 按手机端实时状态取反；桌面组件的键帽就是这种语义。
 * 手表端已经根据自己显示的状态给出了「锁车/解锁」或「开/关空调」，所以传入方向可以
 * 避免手机与手表状态差几秒时把按钮语义翻掉。普通 UI 与组件调用不传，行为不变。
 */
export interface WidgetCommandOptions {
  doorDirection?: 'lock' | 'unlock';
  acDirection?: 'on' | 'off';
}

/**
 * 读一次车辆状态的超时。
 *
 * 冷启动判方向、指令下发后回读都卡在这个值上：太短会拿不到回执（车端回执实测
 * 0.2–2 s，慢的时候到 4 s），太长会让组件上的「执行中…」长时间不落地。
 */
const STATUS_READ_TIMEOUT_MS = 5_000;

/**
 * 等 MQTT 连接落定的上限。
 *
 * 建连要取一次凭据再握手，实测 1–3 秒；给到 10 秒是为了覆盖弱网下的重试，
 * 超过就按失败反馈，不让组件一直挂着「正在执行…」。
 */
const CONNECT_SETTLE_TIMEOUT_MS = 10_000;

/** 执行反馈的语气，原生按它挑颜色。 */
export type FeedbackTone = 'pending' | 'ok' | 'error';

/**
 * 组件点一下 → 下发对应车控指令。
 *
 * 外层兜住一切未捕获异常：这条链路跑在无界面任务里，没人会看见抛出的异常，只有
 * 组件上那一格会永远停在「正在执行…」（35 秒后才自然过期）。所以任何崩溃都必须
 * 落成一条失败反馈再退出。
 */
export async function runWidgetCommand(
  commandId: string,
  options?: WidgetCommandOptions,
): Promise<WidgetCommandOutcome> {
  const id = commandId as WidgetCommandId;
  const entrySnapshotGen = snapshotGen;
  try {
    return await executeWidgetCommand(id, options, entrySnapshotGen);
  } catch (e) {
    xpLog('widget', `command=${id} crashed: ${errText(e)}`, 'e');
    await finish(id, 'error', `失败：${shortError(errText(e))}`, undefined, entrySnapshotGen).catch(() => {});
    return { ok: false, reason: 'failed', detail: errText(e) };
  }
}

/** 一次组件命令的执行代次：入口固定，任一异步边界后据此核验是否仍属当前会话/车辆/快照代次。 */
interface CommandEntry {
  uid: number;
  vehicleGen: number;
  snapshotGen: number;
}

/** 命令入口之后的车辆/会话代次是否仍有效（同 uid 切车或重登也会递增 vehicleGen）。 */
function isEntryActive(entry: CommandEntry): boolean {
  return isActiveUid(entry.uid) && entry.vehicleGen === vehicleGen;
}

/** 过期命令的中止结果：不再下发指令、不再触碰新链路与快照。 */
function abortedEntryOutcome(entry: CommandEntry): WidgetCommandOutcome {
  return isActiveUid(entry.uid)
    ? { ok: false, reason: 'failed', detail: '车辆或会话已变更' }
    : { ok: false, reason: 'anonymous', detail: '未登录' };
}

async function executeWidgetCommand(
  id: WidgetCommandId,
  options: WidgetCommandOptions | undefined,
  entrySnapshotGen: number,
): Promise<WidgetCommandOutcome> {
  if (id !== 'refresh' && !CUSTOM_COMMAND_IDS.includes(id as CustomCommandId)) {
    // 原生点击时已经写过「正在执行…」；这里必须把它改成失败，否则那一格要挂 35 秒
    // 才自然过期。
    await finish(id, 'error', '失败：不支持的指令', undefined, entrySnapshotGen);
    return { ok: false, reason: 'unsupported', detail: id };
  }
  if (id !== 'refresh' && isAppOnlyCommand(id)) {
    // 3A 隔离第二道防线：App-only 指令即使被误传进无界面任务，也绝不触发 BLE/MQTT。
    await finish(id, 'error', '失败：不支持的指令', undefined, entrySnapshotGen);
    return { ok: false, reason: 'unsupported', detail: id };
  }

  // 尾门属于高风险动作，且官方要求 App 内二次确认：组件上不直接执行，
  // 由原生`WidgetActionReceiver`写待确认标记并拉起 App，走到 W5 的尾门确认抽屉。
  if (id === 'tailgateOpen') {
    await finish(id, 'error', '请在 App 中确认', undefined, entrySnapshotGen);
    return { ok: false, reason: 'unsupported', detail: 'needs-confirm' };
  }

  // 冷启动场景：组件点击会把整个 RN 运行时拉起来，此时 App.tsx 的 useEffect 里
  // 那次 sessionStore.init() 还没跑，状态停在 loading。不主动初始化的话，下面
  // 的「未登录」判断会把每一次点击都拒掉——这是组件「点了没反应」的根因。
  if (sessionStore.current.kind === 'loading') {
    // 等待 init 期间可能发生会话失效/换号：先固定入口前的车辆与快照代次，
    // init 返回后若已变化，旧命令立即中止，绝不绑定新账号 B 的 uid/gen 继续执行。
    const preInitVehicleGen = vehicleGen;
    const preInitSnapshotGen = snapshotGen;
    await sessionStore.init().catch((e) => xpLog('widget', `session init failed: ${errText(e)}`, 'w'));
    if (vehicleGen !== preInitVehicleGen || snapshotGen !== preInitSnapshotGen) {
      xpLog('widget', `command=${id} aborted: session/vehicle changed during init`, 'w');
      return { ok: false, reason: 'failed', detail: '车辆或会话已变更' };
    }
  }
  const active = sessionStore.current;
  if (active.kind !== 'active') {
    await finish(id, 'error', '失败：未登录', undefined, entrySnapshotGen);
    return { ok: false, reason: 'anonymous', detail: '未登录' };
  }
  const uid = active.session.uid;
  const entry: CommandEntry = { uid, vehicleGen, snapshotGen };

  const vehicle = await ensureVehicle();
  // ensureVehicle 期间可能已登出/切号/切车：旧车不得继续用于后续同步与连接。
  if (!isEntryActive(entry)) return abortedEntryOutcome(entry);
  if (!vehicle) {
    await finish(id, 'error', '失败：没有可用车辆', undefined, entrySnapshotGen);
    return { ok: false, reason: 'no-vehicle', detail: '没有可用车辆' };
  }

  // P0-2：冷启动无界面任务没有 App.tsx 的切车流程，协议层总开关/车型代号都是缺省值。
  // 先按本车 vin 读回存储到单一门，避免关闭蓝牙后组件/手表仍走 BLE。手表复用本函数。
  await bleLink.syncVehicleBleFlag(vehicle).catch((e) => {
    xpLog('widget', `sync ble flag failed: ${errText(e)}`, 'w');
  });

  // 同步蓝牙开关是异步存储 IO：期间可能登出/换号/切车，发起连接前必须重新核验代次。
  if (!isEntryActive(entry)) return abortedEntryOutcome(entry);

  // 无界面任务里没有界面去驱动连接：先确保在线，否则 carLink.send 会直接返回「连接未就绪」。
  if (carLink.linkState !== 'online') {
    try {
      await carLink.connect(vehicle.vin, uid);
    } catch (e) {
      if (!isEntryActive(entry)) return abortedEntryOutcome(entry);
      await finish(id, 'error', '失败：连接失败', undefined, entrySnapshotGen);
      return { ok: false, reason: 'failed', detail: `连接失败：${errText(e)}` };
    }
    if (!isEntryActive(entry)) return abortedEntryOutcome(entry);
    // `carLink.connect` 会吞掉内部异常、并且在状态已是 connecting 时直接 return，
    // 所以「await 返回」不等于「连上了」。必须等状态真的落定，否则后面会带着
    // 一条没建好的链路去下发，用户看到的是「指令发出去了但车没反应」。
    const settled = await waitForLinkSettled(CONNECT_SETTLE_TIMEOUT_MS);
    if (!isEntryActive(entry)) return abortedEntryOutcome(entry);
    if (settled !== 'online') {
      await finish(id, 'error', '失败：连接失败', undefined, entrySnapshotGen);
      return { ok: false, reason: 'failed', detail: `连接未就绪（${settled}）` };
    }
  }

  if (id === 'refresh') return refreshSnapshot(entry);

  const resolved = await resolveCommand(id, options);
  if (!isEntryActive(entry)) return abortedEntryOutcome(entry);
  if ('error' in resolved) {
    await finish(id, 'error', resolved.error, undefined, entrySnapshotGen);
    return { ok: false, reason: resolved.reason, detail: resolved.detail };
  }

  // P5 的门锁与闪灯走 BLE V2，需要先准备好车辆上下文（材质预签），否则
  // executePreparedV2 会抛「context is not prepared」。无界面任务没有界面去准备，
  // 所以这里补一次；非 P5 车型 autoPrepareV2 本身是空操作。
  try {
    await bleLink.autoPrepareV2(vehicle);
  } catch (e) {
    xpLog('widget', `ble prepare failed: ${errText(e)}`, 'w');
  }
  if (!isEntryActive(entry)) return abortedEntryOutcome(entry);

  const result = await sendVehicleCommand(vehicle, resolved.def, {
    send: (d) => {
      if (!isEntryActive(entry)) return Promise.resolve({ ok: false, msgId: '', error: '车辆或会话已变更' });
      return carLink.send(d);
    },
    executePreparedV2: (vin, code) => {
      if (!isEntryActive(entry)) return Promise.resolve({ code: -1 });
      return bleLink.executePreparedV2(vin, code);
    },
  });
  if (!isEntryActive(entry)) return abortedEntryOutcome(entry);
  xpLog('widget', `command=${id} def=${resolved.def.id} ok=${result.ok} err=${result.error ?? '-'}`);
  if (!result.ok) {
    await finish(id, 'error', `失败：${shortError(result.error)}`, undefined, entrySnapshotGen);
    return { ok: false, reason: 'failed', detail: result.error ?? '下发失败' };
  }

  // 下发后必须**等**一次真实回读再落盘：旧实现 fire-and-forget，任务在回执到达前就
  // resolve，组件上永远看不到新状态与新反馈（用户看到的就是「点了没反应」）。
  const fresh = await readStatusQuietly();
  if (!isEntryActive(entry)) return abortedEntryOutcome(entry);
  await finish(id, 'ok', successText(id, fresh), fresh ? snapshotFields(fresh) : undefined, entrySnapshotGen);
  return { ok: true };
}

/** 手动刷新：建连 + 读一次完整状态，把读数与「已刷新」一起写回。 */
async function refreshSnapshot(entry: CommandEntry): Promise<WidgetCommandOutcome> {
  if (!isEntryActive(entry)) return abortedEntryOutcome(entry);
  const status = await readStatusQuietly();
  if (!isEntryActive(entry)) return abortedEntryOutcome(entry);
  if (!status) {
    await finish('refresh', 'error', '失败：未收到车辆状态', undefined, entry.snapshotGen);
    return { ok: false, reason: 'failed', detail: '未收到车辆状态' };
  }
  await finish('refresh', 'ok', '已刷新', snapshotFields(status), entry.snapshotGen);
  return { ok: true };
}

/**
 * 读取并清空组件留下的尾门「待确认」标记。
 *
 * 组件点尾门时不直接执行（高风险动作需 App 内确认）：原生 `WidgetActionReceiver`
 * 把 `widget.pendingConfirm='tailgateOpen'` 写进同一个 SharedPreferences("xpeng")。
 * App 回前台后调用本函数消费一次，非空则清空并返回该值，用来拉起 W5 的尾门确认抽屉。
 */
export async function consumeWidgetPendingConfirm(): Promise<'tailgateOpen' | null> {
  const raw = await native.storageGet(StorageKey.widgetPendingConfirm).catch(() => null);
  if (!raw) return null;
  await native.storageSet(StorageKey.widgetPendingConfirm, '').catch(() => {});
  return raw === 'tailgateOpen' ? 'tailgateOpen' : null;
}

/**
 * 把快捷指令 id 翻译成一条真实车控指令。
 *
 * 开关类的方向取决于当前状态（锁 → 解锁、未锁 → 锁止），状态未知时**不能盲发**：
 * 旧实现把 `carLink.status == null` 当成「未锁」直接发上锁，冷启动时点一下「中控锁」
 * 反而把已经解锁的车又锁上（或反之），是实打实的误操作。
 *
 * `tailgateOpen` 不在此处：高风险动作已在 `executeWidgetCommand` 开头拦截并返回
 * `needs-confirm`（拉起 App 走确认抽屉），这里不再保留被遮蔽的死分支。
 */
async function resolveCommand(
  id: Exclude<CustomCommandId, 'tailgateOpen'>,
  options?: WidgetCommandOptions,
): Promise<{ def: CommandDef } | { error: string; reason: 'unsupported' | 'ble-off' | 'failed'; detail: string }> {
  switch (id) {
    case 'doorLock': {
      if (options?.doorDirection) {
        const def = COMMAND_BY_ID[options.doorDirection === 'lock' ? 'door.lock' : 'door.unlock'];
        return def
          ? { def }
          : { error: '失败：指令缺失', reason: 'unsupported', detail: 'door.lock' };
      }
      const dir = await resolveLockDirection();
      if (!dir) {
        return {
          error: '失败：未获取到锁状态，请先刷新',
          reason: 'failed',
          detail: 'lock state unknown',
        };
      }
      const def = COMMAND_BY_ID[dir === 'lock' ? 'door.lock' : 'door.unlock'];
      return def ? { def } : { error: '失败：指令缺失', reason: 'unsupported', detail: 'door.lock' };
    }
    case 'acOn': {
      if (options?.acDirection) {
        const def = COMMAND_BY_ID[options.acDirection === 'on' ? 'hvac.on' : 'hvac.off'];
        return def
          ? { def }
          : { error: '失败：指令缺失', reason: 'unsupported', detail: 'hvac.on' };
      }
      const status = await statusForDirection();
      const on = status?.instant?.hvac?.hvac_on === 1;
      const def = COMMAND_BY_ID[on ? 'hvac.off' : 'hvac.on'];
      return def ? { def } : { error: '失败：指令缺失', reason: 'unsupported', detail: 'hvac.on' };
    }
    case 'sentinelOn': {
      const status = await statusForDirection();
      const on = status?.instant?.ext?.soldier_camera_status === 1;
      const def = COMMAND_BY_ID[on ? 'sentinel.off' : 'sentinel.on'];
      return def ? { def } : { error: '失败：指令缺失', reason: 'unsupported', detail: 'sentinel.on' };
    }
    case 'defrostFront': {
      const status = await statusForDirection();
      const on = (status?.instant?.hvac?.hvac_defrost ?? 0) > 0;
      const def = COMMAND_BY_ID[on ? 'hvac.defrostFront.off' : 'hvac.defrostFront.on'];
      return def
        ? { def }
        : { error: '失败：指令缺失', reason: 'unsupported', detail: 'hvac.defrostFront.on' };
    }
    case 'defrostRear': {
      const status = await statusForDirection();
      const on = (status?.instant?.hvac?.hvac_defrost ?? 0) > 0;
      const def = COMMAND_BY_ID[on ? 'hvac.defrostRear.off' : 'hvac.defrostRear.on'];
      return def
        ? { def }
        : { error: '失败：指令缺失', reason: 'unsupported', detail: 'hvac.defrostRear.on' };
    }
    case 'remoteStart':
      return { error: '失败：不支持的指令', reason: 'unsupported', detail: id };
    default: {
      const def = COMMAND_BY_ID[STATIC_COMMAND[id]];
      return def
        ? { def }
        : { error: '失败：指令缺失', reason: 'unsupported', detail: STATIC_COMMAND[id] };
    }
  }
}

/** 非开关类快捷指令 → 真实指令 id；与主 App `quick-dispatch.ts` 的静态映射一致。 */
const STATIC_COMMAND: Record<Exclude<CustomCommandId, 'doorLock' | 'acOn' | 'sentinelOn' | 'tailgateOpen' | 'remoteStart' | 'defrostFront' | 'defrostRear'>, string> = {
  flash: 'light.flash',
  horn: 'light.horn',
  windowClose: 'window.up',
  windowVent: 'window.down',
  shadeOpen: 'shade.open',
  shadeClose: 'shade.close',
  quickCool: 'hvac.quickCool',
  quickWarm: 'hvac.quickWarm',
  highTempSterilize: 'hvac.highTemp',
  tempPark: 'temp.park',
};

/** `COMMANDS` 是数组，按 id 索引一次，与车控页用同一份指令表。 */
const COMMAND_BY_ID: Record<string, CommandDef> = Object.fromEntries(
  COMMANDS.map((def) => [def.id, def]),
);

/** 判方向用的状态：先内存，再真读一次，最后才看未过期快照。 */
async function statusForDirection(): Promise<VehicleStatus | null> {
  if (carLink.status) return carLink.status;
  return readStatusQuietly();
}

/**
 * 当前该「锁」还是「解锁」：实时状态 → 现场读一次 → 未过期快照。
 *
 * 返回 null 表示确实不知道：调用方必须给出「未获取到锁状态，请先刷新」，绝不盲发。
 * 判定规则本身在 `widget-lock.ts` 里（纯函数，有单测）。
 */
async function resolveLockDirection(): Promise<'lock' | 'unlock' | null> {
  // 实时值只有在严格等于 1 / 0 时才算数：`-1`（未同步）这类值必须当作未知继续往下找，
  // 不能因为「有个数字」就拿来定方向。
  const fromLive = lockDirection(carLink.status?.instant?.door?.driver_door_lock_st, null, Date.now());
  if (fromLive) return fromLive;
  // 冷启动：内存里没有状态，先真读一次（4–5 秒），读不到才看快照。
  const fresh = await readStatusQuietly();
  const fromRead = lockDirection(fresh?.instant?.door?.driver_door_lock_st, null, Date.now());
  if (fromRead) return fromRead;
  return lockDirection(undefined, await readSnapshotRaw(), Date.now());
}

/** 等连接状态离开 connecting；超时按当前状态返回。 */
async function waitForLinkSettled(timeoutMs: number): Promise<LinkState> {
  if (carLink.linkState !== 'connecting') return carLink.linkState;
  return new Promise<LinkState>((resolve) => {
    let done = false;
    let unsub: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (state: LinkState) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      unsub?.();
      resolve(state);
    };
    unsub = carLink.subscribe((state) => {
      if (state !== 'connecting') settle(state);
    });
    timer = setTimeout(() => settle(carLink.linkState), timeoutMs);
  });
}

/** 读一次状态，失败/超时都返回 null，不抛。 */
async function readStatusQuietly(): Promise<VehicleStatus | null> {
  try {
    return await carLink.readStatus(STATUS_READ_TIMEOUT_MS);
  } catch (e) {
    xpLog('widget', `readStatus failed: ${errText(e)}`, 'w');
    return null;
  }
}

/**
 * 组件任务里没有界面持有的车辆对象，需要自己拉一次；同一账号、同一进程内只拉一次。
 *
 * 缓存必须带 uid：切号后旧账号的车还留着的话，组件上的点击会把指令发给上一个人的车。
 *
 * 选中哪一辆必须与 App 同源：读 `vehicle.selectedVin.<uid>` 再回退列表第一辆。
 * 组件读 `vehicles[0]` 会让「用户已经在 App 里切到 B 车」这件事在桌面上失效——
 * 点一下键帽，指令发给了 A 车。
 */
let cachedVehicle: Vehicle | null = null;
let cachedVehicleUid: number | null = null;
/** 车辆缓存代次：invalidateVehicleCache 时递增，在途异步结果据此丢弃写回。 */
let vehicleGen = 0;

/** 当前会话是否仍为 active 且账号仍是 uid。 */
function isActiveUid(uid: number): boolean {
  const current = sessionStore.current;
  return current.kind === 'active' && current.session.uid === uid;
}

/** 离线车辆档案缓存适配器：包一层箭头函数，避免原生桥方法丢失上下文。 */
const vehicleCacheStorage: VehicleCacheStorage = {
  get: (k) => native.storageGet(k),
  set: (k, v) => native.storageSet(k, v),
  remove: (k) => native.storageRemove(k),
};

async function ensureVehicle(): Promise<Vehicle | null> {
  const current = sessionStore.current;
  if (current.kind !== 'active') return null;
  const uid = current.session.uid;
  if (cachedVehicle && cachedVehicleUid === uid) return cachedVehicle;
  const gen = vehicleGen;
  try {
    const data = await sessionStore.call<{ vehicles: Vehicle[] }>('/biz/v5/vehicle/v2/myVehicles', {});
    // 请求期间可能已登出/切号/失效：旧请求不得写进新账号的缓存。
    if (!isActiveUid(uid) || gen !== vehicleGen) return null;
    if (Array.isArray(data?.vehicles) && data.vehicles.length > 0) {
      const preferred = await readSelectedVin(uid);
      // 读 vin 同样跨 await：必须连 uid 与代次一起核验，不能只看 active。
      if (!isActiveUid(uid) || gen !== vehicleGen) return null;
      const selected = selectVehicle(data?.vehicles, preferred);
      if (!selected) return null;
      cachedVehicle = selected;
      cachedVehicleUid = uid;
      return selected;
    }
    // 云端成功但列表为空：不覆盖本地有效缓存，继续尝试离线缓存回退。
  } catch (e) {
    xpLog('widget', `load vehicles failed: ${errText(e)}`, 'w');
  }
  if (!isActiveUid(uid) || gen !== vehicleGen) return null;
  return ensureVehicleFromCache(uid, gen);
}

/**
 * 云端拉取失败（或返回空列表）时的离线回退：按 uid 读本地车辆档案缓存。
 *
 * 选车规则与在线路径同源（`readSelectedVin` 优先，否则列表第一辆）。
 * **只作为本次结果返回，绝不写入进程内热缓存**：否则联网恢复后同 VIN、换默认车
 * 或解绑旧车都会继续命中旧列表，永远不会重新拉云端。不伪造在线态，纯云端指令
 * 仍会在后续建连阶段如实失败。
 */
async function ensureVehicleFromCache(uid: number, gen: number): Promise<Vehicle | null> {
  const cache = await readVehicleCache(vehicleCacheStorage, uid);
  if (!cache || cache.vehicles.length === 0) return null;
  if (!isActiveUid(uid) || gen !== vehicleGen) return null;
  const preferred = await readSelectedVin(uid);
  if (!isActiveUid(uid) || gen !== vehicleGen) return null;
  const vehicle = selectVehicle(cache.vehicles, preferred);
  if (!vehicle) return null;
  xpLog('widget', `vehicles loaded from offline cache count=${cache.vehicles.length}`);
  return vehicle;
}

/** 切车/切号后清掉组件侧的车辆缓存并递增代次，在途旧请求结果不得再写回缓存。 */
export function invalidateVehicleCache(): void {
  vehicleGen += 1;
  cachedVehicle = null;
  cachedVehicleUid = null;
}

/**
 * 切车后立刻重置组件快照：旧车的电量/锁态/反馈不能留在桌面上。
 *
 * 组件读的是同一份 `widget.snapshot`，所以只清读数会让它显示「—」（正确）；留着旧读数
 * 才是灾难——用户看着 A 车的 80% 电量去开 B 车。旧车的在途态与反馈也必须一起清：
 * 否则新车上桌的第一眼会是「正在解锁…」或「失败：未获取到锁状态」（那是上一辆车的
 * 操作结果，与当前车毫无关系）。新车读数到达后由 `publishStatus` 自动补全。
 */
export async function publishVehicleSwitch(vehicle: Vehicle): Promise<void> {
  await writeSnapshot({
    soc: null,
    rangeKm: null,
    updatedAt: 0,
    isCharging: false,
    chargeRemainMin: null,
    lockState: -1,
    fiveDoorClosed: -1,
    acOn: -1,
    innerTemp: null,
    targetTemp: null,
    vehicleTypeCode: vehicle.vehicleTypeCode || null,
    // 上一辆车的在途动作与执行结果全部作废（不含当前车）。
    pendingAction: null,
    feedbackAction: null,
    feedbackTone: null,
    feedbackText: null,
    feedbackUpdatedAt: 0,
    ...connectionPatch(),
  });
  xpLog('widget', `vehicle switched, snapshot reset type=${vehicle.vehicleTypeCode || '-'}`);
}

/**
 * 把整包车辆状态折算成组件快照字段。
 *
 * 三态字段一律用 `1 / 0 / -1`：组件要区分「关」与「不知道」，全用布尔会把未同步
 * 的状态显示成「关」——锁状态那样显示会让人以为车锁好了。
 */
function snapshotFields(status: VehicleStatus): Record<string, unknown> {
  const instant = status?.instant;
  const charge = instant?.charge;
  const door = instant?.door;
  const hvac = instant?.hvac;
  const lock = door?.driver_door_lock_st;
  // 充电中的判据与车控页一致：`time_to_complete_charge_min > 0`。`charging_state`
  // 的取值语义在逆向文档里没有实证（§5.6 只列了字段），不能拿它下结论。
  const chargeMin = charge?.time_to_complete_charge_min;
  return {
    soc: intOrNull(charge?.battery_soc),
    rangeKm: intOrNull(instant?.odometer?.avalible_driving_distance),
    updatedAt: Date.now(),
    isCharging: typeof chargeMin === 'number' && chargeMin > 0,
    // 组件状态行要显示「充电中 · 约 N 分充满」，所以剩余分钟必须单独落盘：
    // 只有布尔量时只能写「充电中」，用户看不到还要等多久。
    chargeRemainMin: typeof chargeMin === 'number' && chargeMin > 0 ? Math.round(chargeMin) : null,
    lockState: triState(lock),
    fiveDoorClosed: fiveDoorClosed(door),
    acOn: triState(hvac?.hvac_on),
    innerTemp: floatOrNull(hvac?.hvac_inner_temp),
    targetTemp: floatOrNull(hvac?.hvac_temp),
    online: carLink.linkState === 'online',
    bleConnected: bleLink.uiState.connected,
  };
}

/** 五门是否全关：1 全关 / 0 未全关 / -1 未知（与 `vehicle-summary.ts` 同一口径）。 */
function fiveDoorClosed(door: VehicleStatus['instant']['door'] | undefined): number {
  if (!door) return -1;
  const values = [
    door.driver_door_ajar_st,
    door.passenger_door_ajar_st,
    door.rear_left_door_ajar_st,
    door.rear_right_door_ajar_st,
    door.trunk_ajar_st,
  ];
  if (values.some((v) => typeof v !== 'number')) return -1;
  return values.every((v) => v === 0) ? 1 : 0;
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

function floatOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 执行成功后的结论文案。
 *
 * 优先用刚读回来的真实状态说话（「已锁止」比「指令已下发」有用得多）；读不到才退回
 * 中性说法，绝不在没有证据时宣称动作已完成。
 */
function successText(id: WidgetCommandId, status: VehicleStatus | null): string {
  const instant = status?.instant;
  switch (id) {
    case 'doorLock': {
      const st = instant?.door?.driver_door_lock_st;
      if (st === 1) return '已锁止';
      if (st === 0) return '已解锁';
      return '锁车指令已下发';
    }
    case 'acOn': {
      const on = instant?.hvac?.hvac_on;
      if (on === 1) return '空调已开启';
      if (on === 0) return '空调已关闭';
      return '空调指令已下发';
    }
    case 'sentinelOn': {
      const on = instant?.ext?.soldier_camera_status;
      if (on === 1) return '哨兵已开启';
      if (on === 0) return '哨兵已关闭';
      return '哨兵指令已下发';
    }
    case 'tailgateOpen': {
      const ajar = instant?.door?.trunk_ajar_st;
      if (typeof ajar === 'number') return ajar > 0 ? '尾门已开启' : '尾门已关闭';
      return '尾门指令已下发';
    }
    case 'tempPark':
      return '已开启临停';
    case 'flash':
      return '已闪灯';
    case 'horn':
      return '已鸣笛';
    case 'windowVent':
      return '车窗已通风';
    case 'windowClose':
      return '车窗已关闭';
    case 'shadeOpen':
      return '遮阳帘已打开';
    case 'shadeClose':
      return '遮阳帘已关闭';
    case 'quickCool':
      return '已开启极速降温';
    case 'quickWarm':
      return '已开启极速升温';
    case 'highTempSterilize':
      return '已开启高温抑菌';
    case 'defrostFront':
      return '前挡除霜指令已下发';
    case 'defrostRear':
      return '后挡除霜指令已下发';
    case 'remoteStart':
      return '远程启动';
    case 'refresh':
      return '已刷新';
  }
}

/**
 * 收尾：一次写入「最新读数（可选）+ 结论反馈」，并重画组件。
 *
 * 只写一次是为了让组件在同一帧里既更新读数又更新提示；分两次写会闪两下。
 * `pendingAction` 由这里清空（执行中的态由原生点击时写）——但只清自己那一格：
 * 另一个格子可能还在跑，无条件清空会把它正在显示的「正在…」抹掉。
 */
async function finish(
  action: WidgetCommandId,
  tone: FeedbackTone,
  text: string,
  fields?: Record<string, unknown>,
  entrySnapshotGen?: number,
): Promise<void> {
  await mutateSnapshot((current) => {
    // 只清自己那一格的在途态：同一时刻可能有两格先后被点（比如先锁车再开空调），
    // 先结束的任务若无条件清空，会把后一格仍在执行的「正在…」抹掉。
    const pending = current.pendingAction;
    const stillRunningOther = typeof pending === 'string' && pending !== '' && pending !== action;
    const merged: Record<string, unknown> = { ...current, ...(fields ?? {}) };
    if (stillRunningOther) {
      // 另一格还在跑：只把最新读数并进去。此时快照里的反馈字段属于那一格的在途态，
      // 覆写会让顶栏从「正在开空调…」跳成「已锁止」，等于谎报还没结束的动作。
      return merged;
    }
    return {
      ...merged,
      pendingAction: null,
      // 执行结束后 pendingAction 清空，但 1×4 / 2×2 还要在那一格短暂显示
      // 「已发送 / 失败」，所以把动作 id 单独留在 feedbackAction 里。
      feedbackAction: action,
      feedbackTone: tone,
      feedbackText: text,
      feedbackUpdatedAt: Date.now(),
    };
  }, entrySnapshotGen);
  xpLog('widget', `feedback action=${action} tone=${tone} text=${text}`);
}

/** 读旧快照的原始 JSON；解析失败按空对象处理，不让一条坏数据卡死整条链路。 */
async function readSnapshotRaw(): Promise<Record<string, unknown>> {
  try {
    const raw = await native.storageGet(StorageKey.widgetSnapshot);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * 串行化的「读 → 合并 → 写 → 重画」。
 *
 * 三档组件、连接态变化与 `publishStatus` 都可能在同一瞬间写这份快照；不加串行链时，
 * 两次读-改-写会互相覆盖（典型表现：刚点的那一格「正在执行…」被一条状态更新抹掉）。
 * 链上的失败不影响后续写入，失败本身仍然抛给调用方。
 */
let snapshotChain: Promise<void> = Promise.resolve();
/** 快照代次：clearWidgetSnapshot 同步递增，旧代次的在途写入一律丢弃。 */
let snapshotGen = 0;

function mutateSnapshot(
  mutate: (current: Record<string, unknown>) => Record<string, unknown>,
  expectedGen?: number,
): Promise<void> {
  const gen = expectedGen ?? snapshotGen;
  const run = snapshotChain.then(async () => {
    if (gen !== snapshotGen) return;
    const current = await readSnapshotRaw();
    if (gen !== snapshotGen) return;
    const next = mutate(current);
    if (gen !== snapshotGen) return;
    await native.storageSet(StorageKey.widgetSnapshot, JSON.stringify(next));
    // 落盘后立刻让桌面重画：不调这一步，组件要等下一次 launcher 主动 onUpdate
    // 才会变，而 updatePeriodMillis 是 30 分钟，实际等于永远不变。
    await native.refreshWidgets().catch(() => 0);
  });
  snapshotChain = run.catch(() => {});
  return run;
}

/** 合并补丁后落盘，并让桌面组件重画。 */
function writeSnapshot(patch: Record<string, unknown>): Promise<void> {
  return mutateSnapshot((current) => ({ ...current, ...patch }));
}

/**
 * 清空组件快照（登出/切号/会话失效）。
 *
 * 与所有快照写入共用 `snapshotChain` 串行链，并同步递增 `snapshotGen` 作废旧代次：
 * 清除后不会出现「在途读旧值 → 删除 → 旧值合并写回」的复活竞态。
 * `resetPool` 为可选回调（如界面侧快捷池去重标记复位），在清除任务内执行。
 */
export function clearWidgetSnapshot(resetPool?: () => void): Promise<void> {
  snapshotGen += 1;
  lastConnection = null;
  const run = snapshotChain.then(async () => {
    try {
      resetPool?.();
    } catch {}
    await native.storageRemove(StorageKey.widgetSnapshot).catch(() => {});
    await native.refreshWidgets().catch(() => 0);
  });
  snapshotChain = run.catch(() => {});
  return run;
}

/**
 * 把车辆状态写回原生并让组件重画。
 *
 * 键名与 `WidgetSnapshot.kt` 一致（`widget.snapshot`），原生直接读同一个
 * SharedPreferences。写的是整数或 null——没有读数时组件显示「—」，不显示 0。
 */
export async function publishStatus(status: VehicleStatus): Promise<void> {
  await writeSnapshot(snapshotFields(status));
}

/** 供界面在拿到新状态时调用；与 publishStatus 同一份落盘。 */
export async function publishWidgetSnapshot(status: VehicleStatus | null): Promise<void> {
  if (!status) return;
  await publishStatus(status);
}

/**
 * 连接态变化也要落盘：组件要能区分「离线」与「车辆状态未知」。
 *
 * 只在真的变了才写——`bleLink.subscribe` 在认证各阶段会连续回调多次，每次都写
 * SharedPreferences 并广播重画是白烧电。
 */
let lastConnection: { online: boolean; bleConnected: boolean } | null = null;

/**
 * 当前连接态快照字段；同时刷新「上次写过什么」的缓存。
 *
 * 单独拎出来是因为**所有**连写快照的路径都必须同步这份缓存：只由
 * `publishConnectionState` 维护的话，`publishVehicleSwitch` 写完的 online/bleConnected
 * 就不在缓存里，下一次 `publishConnectionState` 会以为「值没变」而直接返回，组件于是
 * 一直停在切车那一刻的连接态。
 */
function connectionPatch(): { online: boolean; bleConnected: boolean } {
  lastConnection = {
    online: carLink.linkState === 'online',
    bleConnected: bleLink.uiState.connected,
  };
  return lastConnection;
}

export async function publishConnectionState(): Promise<void> {
  const next = {
    online: carLink.linkState === 'online',
    bleConnected: bleLink.uiState.connected,
  };
  if (lastConnection?.online === next.online && lastConnection?.bleConnected === next.bleConnected) {
    return;
  }
  lastConnection = next;
  await writeSnapshot(next);
}

/** 失败文案要短：组件上只有一行位置，错误原文往往是一整段协议描述。 */
function shortError(error: string | undefined): string {
  if (!error) return '下发失败';
  const firstLine = error.split(/[；;\n]/)[0] ?? error;
  return firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Headless 入口（widget-task / watch-gateway）不跑 App.tsx 的 React effect，
 * 在模块初始化时直接订阅会话失效事件，确保 relogin / 显式 logout 时即使没有界面
 * 也能清除车辆档案缓存、组件内存缓存、组件快照与远程能力缓存。
 */
function handleSessionInvalidated(uid: number | string | null): void {
  invalidateVehicleCache();
  if (uid !== null) void clearVehicleCache(vehicleCacheStorage, uid).catch(() => {});
  clearRemoteCapabilitiesCache();
  void clearWidgetSnapshot().catch(() => {});
}

sessionStore.onSessionInvalidated(handleSessionInvalidated);
