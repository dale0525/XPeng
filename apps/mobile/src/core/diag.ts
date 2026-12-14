/**
 * 脱敏诊断日志的 App 侧出口：一个进程级脱敏器 + 统一的落盘入口。
 *
 * 脱敏规则本身在 `@xpeng/protocol/src/diagnostic-log` 里（纯函数、有单测）；这里只做
 * 三件事：持有本次进程的盐、把事件行交给 `xpLog` 写进 `XpengLog`、拼导出文件头。
 *
 * 为什么盐是进程级的：同一次会话里「车 A」与「车 B」的哈希必须稳定可区分，用户把
 * 日志发出来时才看得出是哪两辆车在切；重启后换盐，日志之间就无法反查同一辆车。
 */
import {
  createRedactor,
  diagnosticFileHeader,
  type DiagnosticRedactor,
  type VehicleDiagnosticInput,
} from '@xpeng/protocol/src/diagnostic-log';
import type { Vehicle } from '@xpeng/protocol/src/vehicles';
import { xpLog } from './native';

export const redactor: DiagnosticRedactor = createRedactor();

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
  xpLog('diag', redactor.text(line));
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