/**
 * 「当前这辆车」的 MQTT 运行时状态：纯数据 + 纯函数，切车/重连时唯一的一处清理入口。
 *
 * 这些字段每一条都是**按车**语义的，混用就会串车：
 *
 * - `lastStatus`：增量合并的基准。留着上一辆车的状态，新车的推送只带某个子域时，
 *   其余子域仍是旧车的（界面显示 B 车电量、确是 A 车的数值）；
 * - `seenPushIds` / `ignorePushesUntil` / `statusQueryAt`：按 msg_id 与时刻做去重与
 *   过期判定，车一换这些 id 与时刻就失去意义；
 * - `rtt`：上一辆车的往返延迟，显示在新车上纯属误导；
 * - `generation`：异步回调的作废令牌。任何跨 await 的回调落地前都要比它，
 *   否则旧车连接迟到的回执会写进新车的状态。
 *
 * 放在独立模块里（而不是 `car.ts` 内部字段）是为了让「切车到底清了什么」可以被
 * Node 单测直接断言——`car.ts` 依赖 react-native，在测试里根本加载不了。
 */
import type { VehicleStatus } from './vehicles.ts';
import { createPendingState, type PendingState } from './pending-command.ts';

export interface VehicleRuntime {
  /** 连接/切车代次；每次 begin / 切车 / 断开都递增。 */
  generation: number;
  /** 当前活跃车 vin；空串表示没有活动车。 */
  vin: string;
  /** 当前账号 uid（字符串，与 MQTT 主题一致）。 */
  uid: string;
  lastStatus: VehicleStatus | null;
  /**
   * 最近一次本地采纳状态的时间（ms）。可选：由调用方在采纳状态帧时写入
   * `Date.now()`，供车况投影输出 `statusReceivedAt` 数据新鲜度；切车/断开清零。
   */
  lastStatusAt?: number;
  /** 已采纳过的推送 msg_id，旧报文重放时用来去重。 */
  seenPushIds: Set<string>;
  /** 回执之后的过期推送窗口截止时刻（ms）。 */
  ignorePushesUntil: number;
  /** 最近一次发出 st=19 查询的时刻（ms）。 */
  statusQueryAt: number | null;
  /**
   * 本车当前运行时已采纳的状态帧数（回执与主动推送都算；1 帧都没到为 0）。
   *
   * 与 `statusQueryAt` 同语义（「本车当前运行时」）：切车与显式 disconnect 清零；异常断线
   * 自动重连不清（沿用既有按车运行时的口径）。体检报告的 `frames` 由 `statusadopt` 诊断行
   * 的到达时刻/帧数落快照，不直接读本字段。
   */
  statusFrames: number;
  /** 最近一次读状态的往返耗时（ms）。 */
  rtt: number | null;
  /** 云端指令防闪回/状态确认状态机；切车与断连时清空。 */
  pending: PendingState;
}

export function createVehicleRuntime(): VehicleRuntime {
  return {
    generation: 0,
    vin: '',
    uid: '',
    lastStatus: null,
    seenPushIds: new Set<string>(),
    ignorePushesUntil: 0,
    statusQueryAt: null,
    statusFrames: 0,
    rtt: null,
    pending: createPendingState(),
  };
}

/** 进入一次新的连接/切车：先递增代次，再返回本次的代次令牌。 */
export function beginGeneration(runtime: VehicleRuntime): number {
  runtime.generation += 1;
  return runtime.generation;
}

/** 回调落地前自检：令牌不是当前代次即说明这次连接已作废。 */
export function isStale(runtime: VehicleRuntime, generation: number): boolean {
  return runtime.generation !== generation;
}

/**
 * 切车清理：把全部按车状态清零，并递增代次作废旧回调。
 *
 * 不清 `car.ts` 里的在途请求回调（需要逐个结束而不是丢弃）；
 * `pending` 状态机随车清空。
 * 这里返回新代次，调用方用它给后续异步操作打令牌。
 */
export function resetForSwitch(runtime: VehicleRuntime, nextVin: string, nextUid: string): number {
  runtime.vin = nextVin.trim();
  runtime.uid = String(nextUid);
  runtime.lastStatus = null;
  runtime.lastStatusAt = undefined;
  runtime.seenPushIds.clear();
  runtime.ignorePushesUntil = 0;
  runtime.statusQueryAt = null;
  // 帧数是**按车**的：留着上一辆车的帧数，新车的体检报告会显示「状态已到 37 帧」而
  // 实际一帧都没有。切车一律清零。
  runtime.statusFrames = 0;
  runtime.rtt = null;
  runtime.pending = createPendingState();
  return beginGeneration(runtime);
}

/** 断开清理：vin/uid 一并清空，避免断线期间的任何报文被当成当前车。 */
export function resetForDisconnect(runtime: VehicleRuntime): number {
  runtime.vin = '';
  runtime.uid = '';
  runtime.lastStatus = null;
  runtime.lastStatusAt = undefined;
  runtime.seenPushIds.clear();
  runtime.ignorePushesUntil = 0;
  runtime.statusQueryAt = null;
  // 与其它按车字段同语义（`resetForDisconnect` 清空「这辆车」的全部运行时状态）：
  // 显式断开后帧数归零，重新连接从 0 计。异常断线自动重连不经过本函数（与
  // `statusQueryAt` 一致）。
  runtime.statusFrames = 0;
  runtime.rtt = null;
  runtime.pending = createPendingState();
  return beginGeneration(runtime);
}