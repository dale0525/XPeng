# 息屏/后台自动解闭锁可靠性修复（P0/P1）

本文记录「自动解闭锁经常需要解锁屏幕才触发」的修复范围与评估结论。协议与判距的历史
事实以 `docs/research/xpeng-app-teardown.md` 为准，这里只记录本次改动与后续评估。

## 修复清单

- **P0-1 重试死代码**：`runProximityAction` 先置 `proximityBusy=true` 再进入
  `runProximityActionWithRetry`；失败后等 5/10/20 s 再判 `proximityBusyActive()`
  （TTL 30 s），等待结束时必然仍为 true，重试永不执行。改为按轮次 token
  （`shouldRetryRun({ run, activeRun, stale, enabled })`）判定，重试等待同时刷新忙锁
  时间戳，保证重试链不被自身忙锁挡住。
- **P0-2 后台关键路径改原生计时**：重试等待、BLE 三段握手/指令回执超时、MQTT
  `send`/`readStatus` 回执超时不再使用 JS `setTimeout`。新增原生一次性计时 API
  `XpengNet.scheduleTimer/cancelTimer`（`xpeng-timer-due` 事件）+ 纯 TS
  `NativeTimerScheduler` 路由；成功后统一取消计时，避免原生计时器泄漏。
- **P0-3 判距器失败回滚**：`ProximityTracker.markActionFailed(action)` 在动作最终失败
  时把 `unlocked` 翻回动作前状态（解锁失败→未解锁、闭锁失败→已解锁），不再依赖后台
  已过期的 MQTT 车锁状态；否则车锁缓存 90 s 过期后 `calibrate(null)` 保持错值，后续
  靠近/走远不再触发。
- **P1-1 扫描重启失败可观测**：30 s stop/start 重启扫描失败时，原生侧统一
  `reportProximityFailure()`：先拆 tick/refresh（防事件风暴），再 emit
  `xpeng-ble-proximity-failed`（带 `stage=refresh`），JS 走既有 15 s 短恢复，不再盲等
  下一个 30 s 窗口。
- **P1-2 电池优化引导**：设置页「靠近自动解闭锁」增加「后台保活设置」入口，可跳转
  系统电池优化（请求忽略电池优化，ROM 不支持时逐级回退）与应用详情/自启动页；
  `AndroidManifest.xml` 声明 `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`。
- **P1-3 保活失败可观测**：`startKeepAlive` 失败从仅 `console.warn` 改为同时写入
  `logProximity` 诊断日志（错误文本过 `redactor.text` 脱敏）。

## P1-4 评估：绕开 OEM BALANCED 扫描挂起的两种方案

### 方案 A：PendingIntent 扫描

`BluetoothLeScanner.startScan(filters, settings, PendingIntent)` 让系统在扫描有结果时
拉起广播，理论上 App 进程被冻结/被回收也能收到结果，可能绕开「长跑 BALANCED 扫描被
云控挂起」的问题。

- 优点：不需要持续前台服务；进程不在时仍可能收到广播；RSSI 结果与当前扫描态同源。
- 代价/风险：
  1. 仍受厂商蓝牙栈的 `screenState`/`balancedTimeout` 云控策略影响，是否真能避开
     挂起必须在目标 ROM（本项目为 HyperOS）真机长测，不能从文档保证；
  2. 需要独立的 `BroadcastReceiver`、PendingIntent 生命周期与去重，和现有
     `proximityCallback` 两套扫描路径并存，重复投递/切换期竞态要额外治理；
  3. 广播唤醒在 Doze 下仍可能被延迟，且每次结果都拉进程，耗电与后台限制策略相关；
  4. 不能做连接态 `readRemoteRssi`，只能继续用广播 RSSI（存在选择偏差，现有判距对
     此已有漏扫率置信度处理，但阈值标定语义要重新验证）。
- 结论：**暂不建议直接替换**。先以现有「30 s 换活跃窗口 + 失败 15 s 短恢复」观察真机
  日志；若仍频繁出现整段 `s=?` 且无 refresh 失败事件，再做一个 1–2 天的隔离 spike
  （仅后台扫描路径、可回退开关）验证 PendingIntent 在目标 ROM 的实际投递率。

### 方案 B：常驻 GATT + 周期保活

保持一条 GATT 连接，用连接态 `readRemoteRssi` 判距，彻底不依赖广播扫描，从而避开
扫描挂起。

- 优点：连接态采样零丢失、无广播选择偏差；车端连着时本来就停广播，这条路径与
  「扫描态扫到车再切连接态」的最终状态一致；现有 `BleLink` 已有重连/重鉴权框架。
- 代价/风险：
  1. 车不在附近时 GATT 建连必然失败，现有 `BleLink` 会每 10 s 退避重连，后台耗电与
     蓝牙控制器占用显著高于「只扫描」；
  2. 连接槽竞争：官方 App/其他数字钥匙可能占用车端连接槽，常驻连接会提高互踢概率；
  3. 常驻连接需要前台服务 + 唤醒锁长期存活，而 OEM 仍可能冻结/杀进程；它解决的是
     「扫描挂起」，不解决「进程被杀」，需要在设置页配合 P1-2 的白名单引导；
  4. 需要在弱信号边缘做「连接态 ↔ 扫描态」切换滞回，否则会来回建连/断开。
- 结论：**不建议作为默认行为**。可作为后续可选模式（例如仅在家里/已知地点附近开启
  常驻连接，配合现有抑制名单）做 3–5 天 spike；先验证耗电、连接槽冲突与目标 ROM 的
  后台存活，收益不足以覆盖当前 P0/P1 修复前不实施。

**总体结论**：本次只实施 P0/P1 的低风险修复；A/B 都属于需要真机长测的架构调整，
留作后续独立评估，不在本任务扩大改动面。

## 遗留风险与不确定项

- 原生计时依赖 `XpengNet` 模块已注册；模块缺失时 `NativeTimerScheduler` 有 JS 计时
  兜底（前台可用），但后台仍会停摆——这是原有限制，不在本次扩大处理。
- `markActionFailed` 只回滚最终失败；被门控/抑制挡下的动作仍按原逻辑保持判距器状态，
  避免车内每次采样都重复触发被拦的解锁。
- PendingIntent/常驻 GATT 的真实收益依赖具体 ROM 与车端连接槽策略，未在真机验证。

## 第 1 轮 Code Review 返工（2026-12 补充）

- **判距器失败冷却/连续 null 保护**：`ProximityTracker` 增加 `actionRetryCooldownMs`（默认 30 s）
  与 `missingLockSuspended`；`markActionFailed('lock')` 后连续 `rssi=null` 不再重新武装
  `missingLockMs`，必须出现真实非 null RSSI 或真值锁状态翻转才恢复。同向动作失败后冷却
  期内不再触发，`unlock` 侧持续强信号/认证失败也不会再按 4.5 s 节奏反复尝试。
- **轮次校验**：最终失败回滚仅在 `!stale() && proximityRun === run` 且非
  `BlePreconditionError` 时执行；云端兜底与重试等待前都重新核对轮次，并在 TTL 已过期时
  恢复 `proximityBusy=true`。
- **扫描会话序号**：`XpengBleModule` 用 `proximityScanSession` 守护 150 ms 重启间隙，
  `refreshGapRunnable` 在 `stopProximityLoop()`/`invalidate()` 中取消，避免 timer 泄漏与
  `SCAN_FAILED_ALREADY_STARTED`。
- **重试等待可取消**：`ble.ts` 保存 `proximityRetryWait`，`setProximityEnabled(false)` 与
  `switchVehicle()` 递增 `proximityRun`、复位忙锁并取消/唤醒等待，禁用后再启用不会复活旧链。
- **保活/计时可观测性**：`BleKeepAliveService` 在缺 `BLUETOOTH_CONNECT` 或 `promote()` 失败时
  写脱敏日志；`XpengNet.scheduleTimer` 增加 `invalidated`、串行清理、`remove(key,runnable)`、
  `isFinite` 校验与 `hasActiveReactInstance()` 守卫；`BleSession` 超时回调增加 waiter 身份守卫。
