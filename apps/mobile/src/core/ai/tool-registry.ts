/**
 * AI 车控工具注册表（Issue #36）。
 *
 * 唯一职责：按当前车辆能力/权限动态装配「模型可见工具」与「可执行动作表」。
 * - 老款 MONA M03（经 `toKeyTypeCode` 归一为 DM）或无远程控车权限：空工具集 + 中文阻断原因；
 * - 座椅/极速/除霜/方向盘/后视镜按 `resolveCloudCapabilities` 与 `vehicle.function` 裁剪；
 * - 尾门按云端 `mqttTrunk` 或二代 BLE 能力（`bleTier` / `bleTrunkSupported`）裁剪；
 * - 远程查看需要 `equipment.camera360 === true` 且 `isOwner === true`；
 * - 直线召唤 / 三代高危动作（summon.* / v3.*）永不注册；蓝牙私桩仅在已绑定常用私桩 MAC 时
 *   条件注册 pile.start / pile.stop（agent 对话与 schedule 定时任务均开放）。
 */
import {
  normalizeAiPrivacySettings,
  type ActionRiskLevel,
  type AiPrivacySettings,
  type AiToolName,
} from '../../../../../packages/protocol/src/ai-contracts.ts';
import {
  classifyCommandRisk,
  type ControlOrigin,
} from '@xpeng/protocol/src/ai-control-gate.ts';
import { normalizePileMac } from '@xpeng/protocol/src/schedule-contracts.ts';
import { COMMANDS, type CommandDef } from '../../../../../packages/protocol/src/commands.ts';
import { resolveCloudCapabilities } from '../../../../../packages/protocol/src/cloud-capability.ts';
import { buildVehicleCapabilities } from '../../../../../packages/protocol/src/llm-status-projection.ts';
import {
  bleTier,
  bleTrunkSupported,
  isLegacyMonaUnsupported,
  toKeyTypeCode,
  type BleTier,
} from '../../../../../packages/protocol/src/vehicle-capability.ts';
import type { OpenAiToolDefinition } from './openai-client.ts';

export interface ToolRegistryPermission {
  remoteControl?: boolean | { isPermanent?: boolean; expireTime?: number | null } | null;
}

export interface ToolRegistryVehicle {
  vin?: string;
  vehicleTypeCode: string;
  function?: Record<string, boolean>;
  equipment?: { camera360?: boolean } | null;
  permissions?: ToolRegistryPermission | null;
  /** 可选的已绑定常用私桩 MAC（未显式传 options.boundPileMac 时使用）。 */
  boundPileMac?: string | null;
}

export interface ToolRegistryInput {
  vehicle?: ToolRegistryVehicle | null;
  /** 可显式覆盖 vehicle.permissions。 */
  permissions?: ToolRegistryPermission | null;
  /** 当前账号是否车主本人（远程查看门禁）。 */
  isOwner?: boolean;
  now?: number;
  /** 实时隐私开关：决定受控只读工具是否对模型可见（缺省 fail-closed 全关）。 */
  privacy?: Partial<AiPrivacySettings> | null;
  /** 控制来源：agent 日常对话（缺省）或 schedule 定时任务；schedule 裁剪排除 summon/remoteView。 */
  origin?: ControlOrigin;
  /** 已绑定常用私桩 MAC；仅规范化合法时条件注册 pile.start / pile.stop。 */
  boundPileMac?: string | null;
}

export interface RegisteredAction {
  id: string;
  label: string;
  /** 复用 #35 契约的 4 级（readonly / low(comfort) / sensitive / forbidden）。 */
  riskLevel: ActionRiskLevel;
  category: 'readonly' | 'comfort' | 'sensitive';
  requiresConfirmation: boolean;
  /** 是否属于可走 BLE 的二代渠道动作。 */
  supportsBle: boolean;
}

export interface RegisteredTool {
  name: AiToolName;
  description: string;
  riskLevel: ActionRiskLevel;
  parameters: Record<string, unknown>;
}

export interface ResolvedControlAction {
  action: RegisteredAction;
  args: Record<string, unknown>;
}

export interface ResolveControlActionFailure {
  ok: false;
  reason: string;
  forbidden: boolean;
}

export interface ToolRegistry {
  blocked: boolean;
  blockReason: string | null;
  typeCode: string;
  tier: BleTier;
  capabilities: string[];
  actions: RegisteredAction[];
  tools: RegisteredTool[];
  openAiTools: OpenAiToolDefinition[];
  /** 已绑定的常用私桩 MAC（未绑定为 null）。 */
  boundPileMac: string | null;
  /** 未绑桩时的中文引导语（已绑定为 null）。 */
  pileGuidance: string | null;
  getAction(id: string): RegisteredAction | undefined;
  isRegisteredTool(name: string): boolean;
  /** 解析模型传入的 `control_vehicle` 参数；未注册/禁止动作一律拒绝。 */
  resolveControlAction(
    rawArgs: Record<string, unknown>,
  ): ({ ok: true } & ResolvedControlAction) | ResolveControlActionFailure;
}

export function hasRemoteControlPermission(
  permissions: ToolRegistryPermission | null | undefined,
  now: number = Date.now(),
): boolean {
  const rc = permissions?.remoteControl;
  if (rc === true) return true;
  if (!rc || typeof rc !== 'object') return false;
  if (rc.isPermanent === true) return true;
  return typeof rc.expireTime === 'number' && Number.isFinite(rc.expireTime) && rc.expireTime > now;
}

const COMMAND_LABELS = new Map<string, string>(COMMANDS.map((command) => [command.id, command.label]));

const SEAT_LABELS: Record<string, string> = {
  driver: '主驾',
  passenger: '副驾',
  leftRear: '左后',
  rightRear: '右后',
};

const REMOTE_VIEW_LABELS: Record<string, string> = {
  'remoteView.open': '打开远程查看',
  'remoteView.close': '关闭远程查看',
  'remoteView.front': '远程查看切到前视',
  'remoteView.back': '远程查看切到后视',
  'remoteView.left': '远程查看切到左视',
  'remoteView.right': '远程查看切到右视',
};

const BLE_SUPPORTED_ACTIONS = new Set([
  'door.unlock',
  'door.lock',
  'trunk.open',
  'trunk.close',
  'light.flash',
  'window.down',
  'window.up',
]);

function seatLabel(zone: string, kind: string): string {
  return `${SEAT_LABELS[zone] ?? zone}座椅${kind === 'heat' ? '加热' : '通风'}`;
}

function makeAction(
  id: string,
  label: string,
  boundPileMac: string | null = null,
): RegisteredAction | null {
  const riskLevel = classifyCommandRisk(id, { boundPileMac });
  if (riskLevel === 'forbidden') return null;
  return {
    id,
    label,
    riskLevel,
    category: riskLevel === 'readonly' ? 'readonly' : riskLevel === 'low' ? 'comfort' : 'sensitive',
    requiresConfirmation: riskLevel === 'sensitive',
    supportsBle:
      BLE_SUPPORTED_ACTIONS.has(id) ||
      id.startsWith('seat.') ||
      id === 'pile.start' ||
      id === 'pile.stop',
  };
}

function toolDef(
  name: AiToolName,
  description: string,
  riskLevel: ActionRiskLevel,
  parameters: Record<string, unknown>,
): RegisteredTool {
  return { name, description, riskLevel, parameters };
}

export function buildToolRegistry(input: ToolRegistryInput): ToolRegistry;
export function buildToolRegistry(
  vehicle: ToolRegistryVehicle | null | undefined,
  permissions?: ToolRegistryPermission | null,
  options?: {
    isOwner?: boolean;
    now?: number;
    privacy?: Partial<AiPrivacySettings> | null;
    origin?: ControlOrigin;
    boundPileMac?: string | null;
  },
): ToolRegistry;
export function buildToolRegistry(
  inputOrVehicle: ToolRegistryInput | ToolRegistryVehicle | null | undefined,
  permissionsArg?: ToolRegistryPermission | null,
  optionsArg?: {
    isOwner?: boolean;
    now?: number;
    privacy?: Partial<AiPrivacySettings> | null;
    origin?: ControlOrigin;
    boundPileMac?: string | null;
  },
): ToolRegistry {
  const input: ToolRegistryInput =
    inputOrVehicle &&
    typeof inputOrVehicle === 'object' &&
    ('vehicle' in inputOrVehicle ||
      (!('vehicleTypeCode' in inputOrVehicle) &&
        ('isOwner' in inputOrVehicle ||
          'now' in inputOrVehicle ||
          'permissions' in inputOrVehicle ||
          'privacy' in inputOrVehicle ||
          'origin' in inputOrVehicle ||
          'boundPileMac' in inputOrVehicle)))
      ? (inputOrVehicle as ToolRegistryInput)
      : {
          vehicle: inputOrVehicle as ToolRegistryVehicle | null | undefined,
          ...(permissionsArg !== undefined ? { permissions: permissionsArg } : {}),
          ...(optionsArg ?? {}),
        };
  const vehicle = input.vehicle ?? null;
  const typeCode = toKeyTypeCode(String(vehicle?.vehicleTypeCode ?? ''));
  const now = input.now ?? Date.now();
  const permissions = input.permissions ?? vehicle?.permissions ?? null;
  const isOwner = input.isOwner === true;
  const privacy = normalizeAiPrivacySettings(input.privacy);
  const origin: ControlOrigin = input.origin === 'schedule' ? 'schedule' : 'agent';
  const boundPileMac = normalizePileMac(input.boundPileMac ?? vehicle?.boundPileMac ?? null);
  const pileGuidance = boundPileMac
    ? null
    : '当前未绑定常用私桩；如需启停蓝牙私桩，请引导用户前往「车控 → 连接充电桩」保存常用私桩';

  const blockedRegistry = (blockReason: string): ToolRegistry => {
    const registry: ToolRegistry = {
      blocked: true,
      blockReason,
      typeCode,
      tier: typeCode ? bleTier(typeCode) : 'unsupported',
      capabilities: [],
      actions: [],
      tools: [],
      openAiTools: [],
      boundPileMac,
      pileGuidance,
      getAction() {
        return undefined;
      },
      isRegisteredTool() {
        return false;
      },
      resolveControlAction(rawArgs) {
        const id = actionIdOf(rawArgs);
        if ((id === 'pile.start' || id === 'pile.stop') && !boundPileMac) {
          return {
            ok: false,
            reason: '尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩后再试',
            forbidden: false,
          };
        }
        const forbidden = isForbiddenId(id, boundPileMac);
        return {
          ok: false,
          reason: forbidden ? '禁止动作：AI 不可执行该车控' : blockReason,
          forbidden,
        };
      },
    };
    return registry;
  };

  if (!vehicle) {
    return blockedRegistry('当前未选择车辆，无法使用 AI 车控助手');
  }
  if (isLegacyMonaUnsupported(typeCode)) {
    return blockedRegistry('2024 款老款 MONA M03 暂不支持云端状态与车控，AI 车控助手不可用');
  }
  if (!hasRemoteControlPermission(permissions, now)) {
    return blockedRegistry('当前账号没有远程控车权限，无法使用 AI 车控助手');
  }

  const tier = bleTier(typeCode);
  const caps = resolveCloudCapabilities({
    vehicleTypeCode: typeCode,
    function: vehicle.function ?? {},
  });
  const actions: RegisteredAction[] = [];
  const seen = new Set<string>();
  const add = (id: string, label?: string): void => {
    if (seen.has(id)) return;
    const action = makeAction(id, label ?? COMMAND_LABELS.get(id) ?? id, boundPileMac);
    if (!action) return;
    seen.add(id);
    actions.push(action);
  };

  add('door.lock');
  add('door.unlock');
  add('window.up');
  add('window.down');
  add('shade.open');
  add('shade.close');
  add('hvac.on');
  add('hvac.off');
  add('hvac.temp', '设置空调温度');
  add('light.flash');
  add('light.horn');
  add('sentinel.on');
  add('sentinel.off');
  add('temp.park');
  add('remote.start');
  if (boundPileMac) {
    add('pile.start', '启动私桩充电');
    add('pile.stop', '停止私桩充电');
  }

  if (caps.quickCool) add('hvac.quickCool');
  if (caps.quickWarm) add('hvac.quickWarm');
  if (caps.highTemp) add('hvac.highTemp');
  if (caps.frontDeforest) {
    add('hvac.defrostFront.on');
    add('hvac.defrostFront.off');
  }
  if (caps.rearDeforest) {
    add('hvac.defrostRear.on');
    add('hvac.defrostRear.off');
  }
  if (caps.mirrorHeat) {
    add('mirror.heatOn');
    add('mirror.heatOff');
  }
  if (caps.steeringHeat) {
    add('steering.heatOn');
    add('steering.heatOff');
  }

  // 尾门：云端通道或二代 BLE 通道任一可用才注册（P5 仅 BLE，非二代仅云端）。
  if (caps.mqttTrunk || (tier !== 'unsupported' && bleTrunkSupported(typeCode))) {
    add('trunk.open');
    add('trunk.close');
  }

  const addSeat = (zone: string, kind: 'heat' | 'vent'): void => {
    const id = `seat.${zone}.${kind}`;
    add(id, seatLabel(zone, kind));
  };
  if (caps.driverSeatHeat) addSeat('driver', 'heat');
  if (caps.passengerSeatHeat) addSeat('passenger', 'heat');
  if (caps.backSeatHeat) {
    addSeat('leftRear', 'heat');
    addSeat('rightRear', 'heat');
  }
  if (caps.driverSeatWind) addSeat('driver', 'vent');
  if (caps.passengerSeatWind) addSeat('passenger', 'vent');
  if (caps.backSeatWind) {
    addSeat('leftRear', 'vent');
    addSeat('rightRear', 'vent');
  }

  const camera360 = vehicle.equipment?.camera360 === true;
  if (camera360 && isOwner && origin !== 'schedule') {
    add('remoteView.open', REMOTE_VIEW_LABELS['remoteView.open']);
    add('remoteView.close', REMOTE_VIEW_LABELS['remoteView.close']);
    add('remoteView.front', REMOTE_VIEW_LABELS['remoteView.front']);
    add('remoteView.back', REMOTE_VIEW_LABELS['remoteView.back']);
    add('remoteView.left', REMOTE_VIEW_LABELS['remoteView.left']);
    add('remoteView.right', REMOTE_VIEW_LABELS['remoteView.right']);
  }
  // 严禁动作不进入上面的白名单；此处断言防御第三方 COMMANDS 未来污染。
  for (let i = actions.length - 1; i >= 0; i -= 1) {
    const id = actions[i]!.id;
    if (origin === 'schedule' && (id.startsWith('summon.') || id.startsWith('remoteView.'))) {
      actions.splice(i, 1);
      continue;
    }
    if (classifyCommandRisk(id, { boundPileMac }) === 'forbidden') actions.splice(i, 1);
  }

  const actionMap = new Map(actions.map((action) => [action.id, action]));
  const tools: RegisteredTool[] = [
    toolDef(
      'get_vehicle_snapshot',
      '读取当前车辆脱敏车况快照（电量、门锁、车窗、空调、座椅、胎压等）。不包含 VIN 原文、坐标或令牌。',
      'readonly',
      { type: 'object', properties: {}, additionalProperties: false },
    ),
    toolDef(
      'get_vehicle_capabilities',
      '读取当前车辆能力目录与可执行车控动作列表。',
      'readonly',
      { type: 'object', properties: {}, additionalProperties: false },
    ),
  ];
  const sensitivity = actions.filter((action) => action.riskLevel === 'sensitive');
  if (actions.length > 0) {
    tools.push(
      toolDef(
        'control_vehicle',
        `执行车辆控制动作。可选动作：${actions
          .map((action) => `${action.id}(${action.label})`)
          .join('、')}。敏感动作会由系统弹出确认卡，不要伪造确认。${
          boundPileMac
            ? '已绑定常用私桩，可用 pile.start 启动充电、pile.stop 停止充电。'
            : '当前未绑定常用私桩，如需蓝牙私桩充电请引导用户前往「车控 → 连接充电桩」保存常用私桩。'
        }`,
        sensitivity.length > 0 ? 'sensitive' : 'low',
        {
          type: 'object',
          properties: {
            commandId: {
              type: 'string',
              enum: actions.map((action) => action.id),
              description: '要执行的车控动作 id',
            },
            args: {
              type: 'object',
              description: '动作参数（如座椅档位 mode、空调温度 temperature 等）',
            },
          },
          required: ['commandId'],
        },
      ),
    );
    if (sensitivity.length > 0) {
      tools.push(
        toolDef(
          'request_confirmation',
          '请求用户确认敏感车控动作（正常无需主动调用，control_vehicle 遇敏感动作会自动挂起确认卡）。',
          'sensitive',
          {
            type: 'object',
            properties: {
              // 只有敏感动作才需要确认；把低风险动作塞进 enum 会诱导模型走无意义的确认卡。
              commandId: { type: 'string', enum: sensitivity.map((action) => action.id) },
              args: {
                type: 'object',
                description: '敏感动作参数（如温度、座椅档位等），需与最终下发载荷一致',
              },
            },
            required: ['commandId'],
          },
        ),
      );
    }
  }
  tools.push(
    toolDef(
      'report_unsupported',
      '当用户要求的功能当前车型未配备或不受支持时，用于明确说明不支持，严禁假装已执行。',
      'readonly',
      { type: 'object', properties: { feature: { type: 'string' } } },
    ),
  );
  // 二期只读感知工具：注册层按实时隐私开关裁剪（关闭时模型根本看不到受控工具）。
  // `get_app_and_device_context` 零敏感常驻；位置/天气受 allowLocation 门控，Wi-Fi 受 allowWifi 门控。
  tools.push(
    toolDef(
      'get_app_and_device_context',
      '读取本地时间/日期/时区、网络类型（wifi/cellular/none）、手机电量与充电态、蓝牙开关、MQTT 链路与延迟、App 版本与前后台、忽略电池优化状态、BLE 连接态/RSSI/自动解闭锁开关与抑制原因、脱敏多车列表。不含坐标、SSID、地点名、完整 VIN 或令牌。',
      'readonly',
      { type: 'object', properties: {}, additionalProperties: false },
    ),
  );
  if (privacy.allowLocation) {
    tools.push(
      toolDef(
        'get_location_context',
        '读取车辆位置（GCJ-02）与航向、手机位置（WGS-84）、纠偏后的人车距离、命中的常用地点（名称+距离）与可选中文逆地理地址；缺权限/关定位会如实说明原因且绝不弹权限框。',
        'readonly',
        { type: 'object', properties: {}, additionalProperties: false },
      ),
      toolDef(
        'get_weather_context',
        '查询当前所在位置的室外天气（优先手机位置，缺失时回退车辆位置并保持公里级模糊）：温度、体感温度、中文天气现象、湿度、降水概率、风速与观测时间。仅使用公开免密钥天气服务，不携带任何小鹏鉴权信息。',
        'readonly',
        { type: 'object', properties: {}, additionalProperties: false },
      ),
    );
  }
  if (privacy.allowWifi) {
    tools.push(
      toolDef(
        'get_wifi_context',
        '读取手机当前连接的 Wi-Fi 名称及是否命中靠近自动解闭锁例外 Wi-Fi 名单；未授精确定位或系统定位关闭时如实返回原因且绝不弹权限框。',
        'readonly',
        { type: 'object', properties: {}, additionalProperties: false },
      ),
    );
  }

  const openAiTools: OpenAiToolDefinition[] = tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));

  const registry: ToolRegistry = {
    blocked: false,
    blockReason: null,
    typeCode,
    tier,
    capabilities: capabilitiesOf(typeCode, actions),
    actions,
    tools,
    openAiTools,
    boundPileMac,
    pileGuidance,
    getAction(id) {
      return actionMap.get(id);
    },
    isRegisteredTool(name) {
      if (tools.some((tool) => tool.name === name)) return true;
      return actionMap.has(name);
    },
    resolveControlAction(rawArgs) {
      const id = actionIdOf(rawArgs);
      if (!id) {
        return { ok: false, reason: '缺少车控动作名称', forbidden: false };
      }
      if ((id === 'pile.start' || id === 'pile.stop') && !boundPileMac) {
        return {
          ok: false,
          reason: '尚未绑定常用私桩，请前往「车控 → 连接充电桩」保存常用私桩后再试',
          forbidden: false,
        };
      }
      const action = actionMap.get(id);
      if (!action) {
        const forbidden = isForbiddenId(id, boundPileMac);
        return {
          ok: false,
          reason: forbidden ? '禁止动作：AI 不可执行该车控' : '当前车型未配备/不支持该功能',
          forbidden,
        };
      }
      return { ok: true, action, args: extractActionArgs(rawArgs) };
    },
  };
  return registry;
}

function actionIdOf(args: Record<string, unknown>): string {
  for (const key of ['commandId', 'action', 'command', 'command_id', 'tool']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function extractActionArgs(args: Record<string, unknown>): Record<string, unknown> {
  const nested = args.args;
  const base: Record<string, unknown> =
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? { ...(nested as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(args)) {
    if (key === 'commandId' || key === 'action' || key === 'command' || key === 'command_id' || key === 'tool') {
      continue;
    }
    if (key === 'args') continue;
    base[key] = value;
  }
  return base;
}

function isForbiddenId(id: string, boundPileMac: string | null = null): boolean {
  // 协议分级表是唯一真源：未知/未知前缀均 fail-closed 归 forbidden。
  return classifyCommandRisk(id, { boundPileMac }) === 'forbidden';
}

function capabilitiesOf(typeCode: string, actions: RegisteredAction[]): string[] {
  const caps = buildVehicleCapabilities(typeCode);
  if (actions.some((action) => action.id.startsWith('remoteView.'))) caps.push('remote.camera360');
  return [...new Set(caps)];
}

export type { CommandDef };

/** 注册表构造器别名。 */
export const createToolRegistry = buildToolRegistry;
