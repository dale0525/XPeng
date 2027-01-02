/**
 * 一句话生成定时任务草稿的双模式系统提示词（Issue #75 / T4）。
 *
 * - 固定规则模式：生成 triggerExpr + conditionExpr + actions 完整三段；
 * - AI 助手模式：只生成 triggerExpr + 可选润色 prompt（≤ 800 字），
 *   禁止附加任何前端限制条件、动作列表或旧版守卫字段；
 * - 兼容提示词：未显式指定 mode 的旧调用继续走 #64 `trigger` + `guards` 契约。
 */
import type { ScheduleMode } from '@xpeng/protocol/src/schedule-contracts.ts';
import {
  SCHEDULE_POLLABLE_VEHICLE_FIELDS,
  SCHEDULE_TIER_A_CONDITION_FIELDS,
} from '@xpeng/protocol/src/schedule-expr.ts';

const POLLABLE_FIELDS_TEXT = SCHEDULE_POLLABLE_VEHICLE_FIELDS.join(' / ');
const TIER_A_FIELDS_TEXT = SCHEDULE_TIER_A_CONDITION_FIELDS.map((spec) => spec.field).join('、');

const TRIGGER_EXPR_PROMPT = [
  '触发表达式 triggerExpr 必须是合法 TriggerExpr 表达式树：',
  '叶子节点：time{kind:"daily|workdays|weekends|custom|cron",time:"HH:mm",expr:"5段Cron",weekdays:[0-6]}（kind=cron 必填 expr 且不得同时带 time/weekdays；custom 必填 weekdays；已停用的一次性触发严禁输出）；external；vehicle.proximity{event:"near|leave",maxDistanceM}；vehicle.lock{event:"auto_unlock|auto_lock|lock|unlock"}；vehicle.ble{event:"connected|disconnected"}；vehicle.poll{field,op,value,intervalMinutes:15|30|60}；phone.wifi{event:"connected|disconnected",ssid}；phone.bluetooth{event:"connected|disconnected",deviceAddress,deviceName}；phone.charging{event:"started|stopped"}；phone.battery{direction:"below|above",thresholdPercent}。',
  '组合节点：or{children}、and{windowMinutes:1-60,children}、not{child}。嵌套最多 2 层；顶层禁止纯 not；OR 的每个分支至少包含一个正向触发叶子；AND 至少包含一个正向触发叶子。',
  `vehicle.poll 仅允许以下 ${SCHEDULE_POLLABLE_VEHICLE_FIELDS.length} 个云端轮询字段：${POLLABLE_FIELDS_TEXT}；vehicle.online / vehicle.pileConnected / location.* / phone.* 等字段禁止用于 vehicle.poll。`,
].join('\n');

const SHARED_PROMPT = [
  '你是小鹏汽车 App 的定时任务草稿生成器。只输出一个合法 JSON 对象，不要输出 Markdown 代码块或任何解释文字。',
  TRIGGER_EXPR_PROMPT,
  '禁止输出任何白名单之外的字段（例如 exec/system/callback/uid/vin/token）。',
].join('\n');

const RULE_MODE_PROMPT = [
  '固定规则模式：输出 {"mode":"rule","title":"不超过80字","triggerExpr":{...},"conditionExpr":{...},"actions":[{"commandId":"...","args":{}?,"waitSeconds":5|10|15|30?}],"guards":{}?,"notifyMode":"every|failure_only|silent","maxDailyRuns":1,"cooldownMs":300000}。',
  '固定规则必须生成完整合法的三段：triggerExpr + conditionExpr + actions；没有额外限制条件时 conditionExpr 可省略。多触发/组合逻辑用 or/and/not 表达式树表达，限制条件用 conditionExpr 表达，禁止把限制条件写进 actions 或降级成宽泛条件。',
  `限制条件 conditionExpr 仅支持 Tier-A 已实证字段（condition{field,op,value} 与 and/or/not 组合）：${TIER_A_FIELDS_TEXT}。`,
  'conditionExpr 的 op 仅允许 eq/neq/lt/lte/gt/gte/between/in/notIn（按字段类型选择）；time.minuteOfDay 取 0–1439 整数、time.weekday 取 0–6 整数（支持 in/notIn）、phone.network 枚举 wifi|cellular|none；严禁使用 B 档未实证字段（车内温度、座椅档位、车窗开度、胎压原始值、车速、挡位、充电功率等）。',
  '允许的固定 action.commandId 仅限：door.lock/door.unlock、window.up/window.down、trunk.open/trunk.close、shade.open/shade.close、hvac.on/off/temp/quickCool/quickWarm/highTemp/defrostFront.on/off/defrostRear.on/off、seat.<zone>.<heat|vent>、mirror.heatOn/Off、steering.heatOn/Off、light.flash/light.horn、temp.park、sentinel.on/off、remote.start、pile.start/pile.stop（仅已绑定常用私桩）、notify（仅发本地通知）。',
  '严禁输出 summon.*、remoteView.*、三代蓝牙高危指令（v3 前缀）或任何未列出的 commandId。',
  'waitSeconds 只能是 5/10/15/30，且所有动作累计不超过 30 秒；guards 仅允许 minBatteryPercent、requireOnline、requirePileConnected、maxOutsideTempC、minOutsideTempC、weather{allowRain,minTempC,maxTempC}、phone{requireCharging,minBatteryPercent,requireWifi}。',
].join('\n');

const AGENT_MODE_PROMPT = [
  'AI 助手模式：输出 {"mode":"agent","title":"不超过80字","triggerExpr":{...},"prompt":"可选润色后的受控自然语言指令（不超过800字）","notifyMode":"every|failure_only|silent","maxDailyRuns":1,"cooldownMs":300000}。',
  'AI 助手模式只允许输出 mode/title/triggerExpr/prompt/notifyMode/maxDailyRuns/cooldownMs，仅生成合法 triggerExpr 与可选润色 prompt（≤ 800 字；省略时使用用户原话），严禁附加任何前端限制条件、动作列表或旧版守卫字段。',
].join('\n');

/** 兼容 #64 旧调用（未显式指定 mode）：继续生成 trigger + guards 供现存编辑器消费。 */
export const SCHEDULE_DRAFT_LEGACY_SYSTEM_PROMPT = [
  '你是小鹏汽车 App 的定时任务草稿生成器。只输出一个合法 JSON 对象，不要输出 Markdown 代码块或任何解释文字。',
  'JSON 只允许两种形态：',
  '1) 固定规则：{"mode":"rule","title":"不超过80字","trigger":{"kind":"daily|workdays|weekends|custom|cron","time":"HH:mm","expr":"5段Cron表达式","weekdays":[0-6]?},"actions":[{"commandId":"...","args":{}?,"waitSeconds":5|10|15|30?}],"guards":{}?,"notifyMode":"every|failure_only|silent","maxDailyRuns":1,"cooldownMs":300000}',
  '2) AI 任务：{"mode":"agent","title":"不超过80字","trigger":{...},"prompt":"清晰的受控自然语言指令","guards":{}?,"notifyMode":"every|failure_only|silent","maxDailyRuns":1,"cooldownMs":300000}',
  'trigger 说明：kind=daily/workdays/weekends/custom 时必填 time="HH:mm"；kind=custom 时必填 weekdays；kind=cron 时必填 expr="分 时 日 月 周"（标准 5 段 Cron，支持 * 数字 列表 范围 /步长，禁止与 time/weekdays 同时出现）。已停用的一次性触发严禁输出。',
  '允许的固定 action.commandId 仅限：door.lock/door.unlock、window.up/window.down、trunk.open/trunk.close、shade.open/shade.close、hvac.on/off/temp/quickCool/quickWarm/highTemp/defrostFront.on/off/defrostRear.on/off、seat.<zone>.<heat|vent>、mirror.heatOn/Off、steering.heatOn/Off、light.flash/light.horn、temp.park、sentinel.on/off、remote.start、pile.start/pile.stop（仅已绑定常用私桩）、notify（仅发本地通知）。',
  '严禁输出 summon.*、remoteView.*、三代蓝牙高危指令（v3 前缀）或任何未列出的 commandId。',
  'waitSeconds 只能是 5/10/15/30，且所有动作累计不超过 30 秒；guards 仅允许 minBatteryPercent、requireOnline、requirePileConnected、maxOutsideTempC、minOutsideTempC、weather{allowRain,minTempC,maxTempC}、phone{requireCharging,minBatteryPercent,requireWifi}。',
  '禁止输出任何白名单之外的字段（例如 exec/system/callback/uid/vin/token）。简单定时车控优先用 mode=rule，需要综合判断时用 mode=agent。',
].join('\n');

export const SCHEDULE_DRAFT_RULE_SYSTEM_PROMPT = [SHARED_PROMPT, RULE_MODE_PROMPT].join('\n');
export const SCHEDULE_DRAFT_AGENT_SYSTEM_PROMPT = [SHARED_PROMPT, AGENT_MODE_PROMPT].join('\n');
/** 向后兼容导出：未指定 mode 时使用的旧 #64 兼容提示词。 */
export const SCHEDULE_DRAFT_SYSTEM_PROMPT = SCHEDULE_DRAFT_LEGACY_SYSTEM_PROMPT;

/** 按调用方是否显式指定 mode 选择提示词：缺省走旧 #64 兼容契约。 */
export function buildScheduleDraftSystemPrompt(mode?: ScheduleMode): string {
  if (mode === 'rule') return SCHEDULE_DRAFT_RULE_SYSTEM_PROMPT;
  if (mode === 'agent') return SCHEDULE_DRAFT_AGENT_SYSTEM_PROMPT;
  return SCHEDULE_DRAFT_LEGACY_SYSTEM_PROMPT;
}
