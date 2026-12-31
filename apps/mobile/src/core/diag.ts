/**
 * 脱敏诊断日志的 App 侧出口：一个进程级脱敏器 + 统一的落盘入口。
 *
 * 脱敏规则本身在 `@xpeng/protocol/src/diagnostic-log` 里（纯函数、有单测）；这里只做
 * 三件事：持有本次进程的盐、把事件行交给 `xpLog` 写进 `XpengLog`、拼导出文件头；
 * 另有 W4 的 4 个明细行出口（cap / fallback / ctl + 明细级别闸门）与 W7b 的 7 个
 * 云控 / 体检快照出口（4 类云控行与 3 类快照行都不受闸门，恒写；闸门只管 BLE 明细
 * 的 fallback / ctl 两行）。
 *
 * 注意：一次性钥匙材料在服务端 `authDataList` 里实际是 **Base64 编码**，前缀为
 * `base64("XPBKTH")`，不是字面 `XPBKTH`；hex 落盘形态以 `5850424b5448`（hex("XPBKTH")）
 * 起头。因此 `scrubMaterials` 三种形态都要整段抹掉，别再把 `XPBKTH` 当成唯一实际形态。
 *
 * 为什么盐是进程级的：同一次会话里「车 A」与「车 B」的哈希必须稳定可区分，用户把
 * 日志发出来时才看得出是哪两辆车在切；重启后换盐，日志之间就无法反查同一辆车。
 *
 * 为什么不在模块顶层静态 import `./native`：`native.ts` 依赖 react-native，静态 import
 * 会让本文件无法被 Node 单测直接加载（`scripts/diagnostic-log.test.mts` 要直接跑这里
 * 的 4 个函数）。落盘出口改为惰性取（见 `nativeDiagSink`），与 `remote-start-store.ts`
 * 同一约定：Metro 里照常解析依赖，Node 里取不到就退化成静默丢弃。
 */
import {
  cloudAckLogLine,
  cloudCommandLogLine,
  cloudDiffLogLine,
  cloudRejectLogLine,
  createRedactor,
  diagnosticFileHeader,
  remoteCapabilitiesLogLine,
  statusSchemaLogLine,
  vehicleFunctionsLogLine,
  type CloudAckLogInput,
  type CloudCommandLogInput,
  type CloudDiffLogInput,
  type CloudRejectLogInput,
  type DiagnosticRedactor,
  type RemoteCapabilitiesLogInput,
  type StatusSchemaLogInput,
  type VehicleDiagnosticInput,
  type VehicleFunctionsLogInput,
} from '@xpeng/protocol/src/diagnostic-log.ts';
import type { Vehicle } from '@xpeng/protocol/src/vehicles';

type DiagSink = (tag: string, line: string) => void;

/**
 * 默认落盘出口：惰性 `require('./native').xpLog`。
 *
 * 取不到（Node 单测环境）就返回 null，`diagLog` 静默丢弃——诊断日志绝不能因为拿不到
 * 原生门面而抛错、进而影响业务链路。
 */
function nativeDiagSink(): DiagSink | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('./native') as { xpLog?: DiagSink } | undefined;
    return mod && typeof mod.xpLog === 'function' ? mod.xpLog : null;
  } catch {
    return null;
  }
}

/**
 * 测试专用：把落盘出口换成收集器（传 null 复原）。
 *
 * 生产代码永不调用。存在的唯一理由：这 4 个函数的输出格式与「明细闸门」必须被单测
 * 逐行核对，而 `xpLog` 在 Node 里不存在。
 */
let sinkOverride: DiagSink | null = null;
export function setDiagSink(sink: DiagSink | null): void {
  sinkOverride = sink;
}

/**
 * 行观察者（体检快照采集用）：每行 `diagLog` 在 `redactor.text` 之后、落盘之前被调用。
 *
 * 观察者只拿到**已脱敏**的单行文本，绝不能反向影响日志落盘与业务：调用处 try/catch
 * 吞掉一切异常。只由 App 启动接线注册一次（`health-snapshot-store.ts`），测试可传 null 复原。
 */
let lineObserver: ((line: string) => void) | null = null;
export function setDiagLineObserver(fn: ((line: string) => void) | null): void {
  lineObserver = fn;
}

/**
 * 材料段预擦：`XPBKTH` 前缀的 base64 材料串，以及 `ki=`/`ed=`/`sn=` 引出的预签帧
 * 十六进制值（KI/ED/SN 三字节段）。
 *
 * 必须在底层 `redactor.text` 做 VIN/MAC 等「形状」擦除**之前**先整段抹掉：材料串本身
 * 可能是一长串 hex/base64，交给通用规则逐段处理只会把它拆散而不是整段变成
 * `XPBKTH:***`。这条与原生 `LogScrubber` 的规则一一对应——写日志时和导出时两道防线
 * 口径必须一致。
 */
function scrubMaterials(text: string): string {
  let out = text;
  // 材料串的三种实际落盘形态，整段抹成 XPBKTH:***（顺序在最前）：
  // 1) 字面 XPBKTH 前缀；2) 真实 Base64 前缀 base64("XPBKTH")（8 个字符）；
  // 3) hex 落盘前缀 5850424b5448（XPBKTH 的十六进制）。
  // 幂等：已脱敏形态 `XPBKTH:***`（以及历史遗留的 `XPBKTH:***:***`）再擦后必须保持
  // 规范单形态 `XPBKTH:***`，不能每过一轮就多长一段 `:***`。
  out = out.replace(/XPBKTH(?::\*+)*[A-Za-z0-9+/=_-]*/g, 'XPBKTH:***');
  out = out.replace(/(?:WFBCS1RI|WFBLS1RI)[A-Za-z0-9+/=_-]*/g, 'XPBKTH:***');
  out = out.replace(/5850424[bB]5448[0-9A-Fa-f]*/g, 'XPBKTH:***');
  // 预签帧三字节段：KI/ED/SN 的 hex 值（32 hex = 16B）。支持 JSON 引号形态
  // （`{"ki":"0011…"}`、`ed='aabb…'`）。`\b` 前缀保证 `0000ed28…` 这类 UUID 的 `ed` 不被误伤。
  out = out.replace(/\b(ki|ed|sn)["']?\s*[:=]\s*["']?[0-9A-Fa-f]+["']?/gi, '$1=***');
  // BLE 材料保险库文件名（uid:vin 的 SHA-256）：路径本身也脱敏，不留哈希文件名（与 LogScrubber 口径一致）。
  out = out.replace(/(\/?)\bble_materials\/[0-9a-fA-F_-]+\.bin/g, (_m, slash: string) => `${slash}ble_materials/<redacted>.bin`);
  return out;
}

const baseRedactor = createRedactor();

/**
 * 进程级脱敏器：在底层 redactor 之上补一道材料段预擦。
 *
 * 其余方法（hash/topic/plateNo/cardNoTail/mobile）原样委托；`text` 先 `scrubMaterials`
 * 再交给底层做 VIN/MAC/帧/坐标等形状擦除。
 */
export const redactor: DiagnosticRedactor = {
  salt: baseRedactor.salt,
  hash: baseRedactor.hash,
  topic: baseRedactor.topic,
  plateNo: baseRedactor.plateNo,
  cardNoTail: baseRedactor.cardNoTail,
  mobile: baseRedactor.mobile,
  text: (text: string) => baseRedactor.text(scrubMaterials(text)),
};

/**
 * 写一条脱敏诊断日志。
 *
 * tag 固定为 `diag`：`adb logcat` 与日志文件都按 tag 前缀过滤，多车相关的事件
 * 一条命令就能抽全（`grep -F 'diag:'`）。
 *
 * 落盘前再过一遍 `redactor.text()`：事件构造函数本来就不接受原文，但调用方随时可能
 * 「顺手拼一个字段」进来，而日志是要被用户上传到公开 Issue 的——这里多一道双保险，
 * 让一次疏忽不再等于一次泄漏事故。
 */
export function diagLog(line: string): void {
  const text = redactor.text(line);
  if (lineObserver) {
    try {
      lineObserver(text);
    } catch {
      // 观察者异常绝不能影响日志落盘或业务链路。
    }
  }
  const sink = sinkOverride ?? nativeDiagSink();
  if (sink) sink('diag', text);
}

/**
 * 明细级别闸门：false 时 `diagBleFallback` / `diagBleCommand` 直接 return。
 *
 * 只约束 BLE 明细（fallback / ctl）两行：它们随蓝牙 verbose 开关走。
 * `diagBleCapability`（cap 行）、4 类云控行与 3 类体检快照行**都不受此闸门限制**：
 * cap 行是切车就该必写一条的低频事实；云控行服务的是全部车型（含 19 款不在 BLE
 * 能力表里的云端车型，它们的 bleTier 是 unsupported、会把闸门关掉，复用闸门就等于
 * 静默吞掉这些车主唯一能提供的云控证据）；快照行是每 vin 每会话一次的事实。
 * 默认 true：日志默认开，明细默认跟着走。
 */
let detailEnabled = true;
export function setDiagDetail(enabled: boolean): void {
  detailEnabled = enabled;
}

/** cap 行：车型蓝牙能力概况（切车必写一条，不受明细闸门限制）。 */
export function diagBleCapability(fields: {
  typeCode: string; bleKeyVersion: number; bleMtu: number;
  isSupportBleFindCar: boolean; isSupportMqttTrunk: boolean;
  tier: 'verified' | 'theoretical' | 'unsupported';
}): void {
  diagLog(
    `cap typeCode=${fields.typeCode} bleKeyVersion=${fields.bleKeyVersion} ` +
    `mtu=${fields.bleMtu} findCar=${fields.isSupportBleFindCar} ` +
    `mqttTrunk=${fields.isSupportMqttTrunk} tier=${fields.tier}`,
  );
}

/** fallback 行：蓝牙失败回退云端的原因与耗时（受明细闸门）。 */
export function diagBleFallback(fields: {
  reason: 'outOfRange' | 'connectTimeout' | 'handshake' | 'ack' | 'materials' | 'disabled';
  elapsedMs: number;
}): void {
  if (!detailEnabled) return;
  diagLog(`fallback reason=${fields.reason} elapsedMs=${fields.elapsedMs}`);
}

/**
 * ctl 行：一次车控回执的编号概况（受明细闸门）。
 *
 * 缺失字段一律写 `-` 占位，绝不把 `undefined` 落进日志——`grep 'ctl '` 的排查脚本要能
 * 稳定按列切分。
 */
export function diagBleCommand(fields: {
  commandCode: number; ackCode: number; msgId?: string;
  controlId?: number; controlState?: number;
}): void {
  if (!detailEnabled) return;
  const msgId = fields.msgId ?? '-';
  const controlId = fields.controlId ?? '-';
  const controlState = fields.controlState ?? '-';
  diagLog(
    `ctl cmd=${fields.commandCode} ack=${fields.ackCode} msgId=${msgId} ` +
    `controlId=${controlId} controlState=${controlState}`,
  );
}

// ---- 云控日志行出口（Issue #11 §1.6）-------------------------------------------------
//
// 4 类云控观察行（下发 / 回执 / 拒收 / 回读差异）**不受**明细闸门限制：恒写。
// 它们不是蓝牙明细，而是全部车型（含 19 款不在 BLE 能力表里的云端车型，其 bleTier 为
// unsupported → 闸门会被关掉）唯一能提供的云控证据，Spec §1.6 也没要求它们受蓝牙明细
// 开关约束。事件文本由 protocol 的 `*LogLine(redactor, input)` 构造（构造时已过
// `redactor.text`），这里再交给 `diagLog`，由 `diagLog` 内的 `redactor.text` 双保险。

export function diagCloudCommand(input: CloudCommandLogInput): void {
  diagLog(cloudCommandLogLine(redactor, input));
}

export function diagCloudAck(input: CloudAckLogInput): void {
  diagLog(cloudAckLogLine(redactor, input));
}

export function diagCloudReject(input: CloudRejectLogInput): void {
  diagLog(cloudRejectLogLine(redactor, input));
}

export function diagCloudDiff(input: CloudDiffLogInput): void {
  diagLog(cloudDiffLogLine(redactor, input));
}

// ---- 体检快照行出口（Issue #11 §1.6）-------------------------------------------------
//
// 3 类只读体检快照（vehicle.function 全量键值 / 状态字段目录 / 官方远程能力键）**不受**
// 明细闸门限制：与 `diagBleCapability` 一致，切车即写。调用方（W4）负责按「每 vin 每
// 会话一次」去重，本层不重复去重。

export function diagVehicleFunctions(input: VehicleFunctionsLogInput): void {
  diagLog(vehicleFunctionsLogLine(redactor, input));
}

export function diagStatusSchema(input: StatusSchemaLogInput): void {
  diagLog(statusSchemaLogLine(redactor, input));
}

export function diagRemoteCapabilities(input: RemoteCapabilitiesLogInput): void {
  diagLog(remoteCapabilitiesLogLine(redactor, input));
}

/**
 * 车辆列表 → 诊断输入。
 *
 * 整辆车原样传入：日志里的 `fields=` 只用 `fieldShapes` 记**字段名与类型/数量**，
 * 一个取值都不会写出来（车牌、车主手机号、坐标因此天然不进日志），这样才能覆盖
 * 「服务端到底下发了哪些顶层字段」这个排查面。
 */
export function vehicleDiagnosticInput(vehicle: Vehicle): VehicleDiagnosticInput {
  // 结构上是 Vehicle；索引签名只是让 fieldShapes 能遍历任意顶层字段，不改变数据。
  return vehicle as unknown as VehicleDiagnosticInput;
}

/**
 * 导出/分享用的文件头。
 *
 * 车辆数与车型代码摘要只有 JS 侧知道（原生拿不到 myVehicles 的结果），Android 版本与
 * 机型、导出时刻与 App 版本由原生再补。这里不重复输出那几项（否则文件头会出现两组
 * `# exported:` / `# app:`）。里面没有一个原始标识：车型代码不是隐私字段，车辆数只是
 * 一个整数。
 */
export function buildDiagnosticHeader(input: {
  vehicles: readonly Vehicle[];
}): string {
  return diagnosticFileHeader({
    vehicleCount: input.vehicles.length,
    typeCodes: input.vehicles.map((v) => v.vehicleTypeCode),
  });
}
