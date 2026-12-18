import type { CloudCapabilities } from '@xpeng/protocol/src/cloud-capability';

export type CustomCommandId =
  | 'doorLock'
  | 'acOn'
  | 'flash'
  | 'windowClose'
  | 'windowVent'
  | 'shadeOpen'
  | 'shadeClose'
  | 'quickCool'
  | 'quickWarm'
  | 'highTempSterilize'
  | 'sentinelOn'
  | 'horn'
  | 'tailgateOpen'
  | 'tempPark'
  | 'remoteStart'
  | 'defrostFront'
  | 'defrostRear';

/** 17 项快捷指令全集：主 App 的自定义面板与桌面组件共用这一份清单（桌面组件额外过滤 App-only 项）。 */
export const CUSTOM_COMMAND_IDS: readonly CustomCommandId[] = [
  'doorLock', 'acOn', 'flash', 'horn', 'windowClose', 'windowVent',
  'shadeOpen', 'shadeClose', 'quickCool', 'quickWarm', 'highTempSterilize',
  'sentinelOn', 'tailgateOpen', 'tempPark', 'remoteStart',
  'defrostFront', 'defrostRear',
];

/** 仅主 App 可用的快捷指令：桌面组件不展示、原生白名单也不接受。 */
export const APP_ONLY_COMMAND_IDS: readonly CustomCommandId[] = ['remoteStart'];

const APP_ONLY_IDS = new Set<string>(APP_ONLY_COMMAND_IDS);

/** 该指令是否只能在主 App 内触发（不得从桌面组件下发）。 */
export function isAppOnlyCommand(id: CustomCommandId | string): boolean {
  return APP_ONLY_IDS.has(id);
}

export const DEFAULT_CUSTOM_COMMAND_IDS: readonly CustomCommandId[] = [
  'doorLock', 'acOn', 'tailgateOpen', 'flash',
];

const VALID_IDS = new Set<string>(CUSTOM_COMMAND_IDS);

export function parseQuickCommands(saved: string | null): CustomCommandId[] {
  if (!saved) return [...DEFAULT_CUSTOM_COMMAND_IDS];
  try {
    const ids: unknown = JSON.parse(saved);
    if (!Array.isArray(ids)) return [...DEFAULT_CUSTOM_COMMAND_IDS];
    const parsed = ids
      .filter((id): id is CustomCommandId => typeof id === 'string' && VALID_IDS.has(id))
      .filter((id, index, all) => all.indexOf(id) === index)
      .slice(0, 4);
    // 老版本存过已移除的 remoteUnlock：过滤后不足 4 项时用默认项补齐，避免空槽。
    for (const fallback of DEFAULT_CUSTOM_COMMAND_IDS) {
      if (parsed.length >= 4) break;
      if (!parsed.includes(fallback)) parsed.push(fallback);
    }
    return parsed;
  } catch {
    return [...DEFAULT_CUSTOM_COMMAND_IDS];
  }
}

/** 保存前校验：必须恰好 4 项、互不重复且都是已知指令。 */
export function canSaveQuickCommands(ids: readonly string[]): boolean {
  return (
    ids.length === 4 &&
    new Set(ids).size === 4 &&
    ids.every((id) => VALID_IDS.has(id))
  );
}

/** 保存时统一走与启动加载相同的规整逻辑，避免重启前后不一致。 */
export function normalizeQuickCommands(ids: readonly CustomCommandId[]): CustomCommandId[] {
  return parseQuickCommands(JSON.stringify(ids));
}

/**
 * 永远可用的快捷指令：不依赖车型能力，白名单项恒 true。
 * `tailgateOpen` 不在其中（取决于蓝牙/云端尾门）；除霜/极速三模式取决于车型 caps。
 */
const UNCONDITIONALLY_SUPPORTED = new Set<CustomCommandId>([
  'doorLock', 'acOn', 'flash', 'horn', 'windowClose', 'windowVent',
  'shadeOpen', 'shadeClose', 'sentinelOn', 'tempPark', 'remoteStart',
]);

/**
 * 单条快捷指令在当前车型能力下是否可用（W4/W5 共享契约，签名固定）。
 *
 * - 白名单项恒 true；
 * - `tailgateOpen` 用 `trunkSupported`（蓝牙尾门 || 云端尾门）；
 * - `quickCool/quickWarm/highTempSterilize` 用 caps 对应项；
 * - `defrostFront/defrostRear` 用 caps.frontDeforest/rearDeforest。
 */
export function quickCommandSupported(
  id: CustomCommandId,
  caps: CloudCapabilities,
  trunkSupported: boolean,
): boolean {
  if (UNCONDITIONALLY_SUPPORTED.has(id)) return true;
  switch (id) {
    case 'tailgateOpen':
      return trunkSupported;
    case 'quickCool':
      return caps.quickCool;
    case 'quickWarm':
      return caps.quickWarm;
    case 'highTempSterilize':
      return caps.highTemp;
    case 'defrostFront':
      return caps.frontDeforest;
    case 'defrostRear':
      return caps.rearDeforest;
    default:
      return false;
  }
}

/** 按用户选择顺序逐项标注支持情况（不改变顺序、不丢弃项，供 UI 渲染禁用态）。 */
export function effectiveQuickCommands(
  selected: readonly CustomCommandId[],
  caps: CloudCapabilities,
  trunkSupported: boolean,
): { id: CustomCommandId; supported: boolean }[] {
  return selected.map((id) => ({ id, supported: quickCommandSupported(id, caps, trunkSupported) }));
}

/** 组件补齐顺序：默认四项优先，再接全量清单；过滤掉 App-only 与当前车型不支持项。 */
const WIDGET_PADDING_ORDER: readonly CustomCommandId[] = [
  ...DEFAULT_CUSTOM_COMMAND_IDS,
  ...CUSTOM_COMMAND_IDS,
];

/**
 * 桌面组件专用的四项池：过滤 App-only 与不支持项，再按需补齐到恰好 4 项。
 *
 * 组件只呈现 4 格键位，用户在主 App 里选中的 4 项可能含 App-only（`remoteStart`）
 * 或本车型不支持的项（如无云端尾门的车选了 `tailgateOpen`），这些不能上桌面。
 * 过滤后不足 4 项时用「恒支持」的项按固定顺序补齐，保证组件永远有 4 个可点键帽。
 */
export function effectiveWidgetQuickCommands(
  selected: readonly CustomCommandId[],
  caps: CloudCapabilities,
  trunkSupported: boolean,
): CustomCommandId[] {
  const out: CustomCommandId[] = [];
  for (const id of selected) {
    if (out.length >= 4) break;
    if (isAppOnlyCommand(id)) continue;
    if (!quickCommandSupported(id, caps, trunkSupported)) continue;
    if (out.includes(id)) continue;
    out.push(id);
  }
  for (const id of WIDGET_PADDING_ORDER) {
    if (out.length >= 4) break;
    if (isAppOnlyCommand(id)) continue;
    if (!quickCommandSupported(id, caps, trunkSupported)) continue;
    if (out.includes(id)) continue;
    out.push(id);
  }
  return out;
}
