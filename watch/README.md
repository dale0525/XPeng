# 小米 Vela 手表/手环 Watch Gateway（实验性 / 开发者自建）

把小米 Vela 手表/手环（当前目标：小米 Watch S4 手表）当作「小鹏友」手机的遥控界面。

> **实验性 / 开发者自建功能**：XMS Wearable SDK AAR 不入库，官方 Release APK
> 不包含手表通信能力，普通用户下载官方包不能直接使用。需要自行获取 SDK，并使用
> 与手机 APK **同包名、同签名**的 rpk；功能默认关闭，在 App 设置里手动开启。

手机继续持有唯一的小鹏登录态、MQTT 连接和车控路由；手表运行一个 Vela 快应用，
通过小米系统的 `system.interconnect`（底层是手机 ↔ 手表的 BLE 通道）把一组很小的
JSON 请求发给手机。手表上没有 token、没有小鹏云连接，不涉及单会话/滑块/验证码。

```
[小米 Vela 手表/手环 QuickApp]
  SOC / 续航 / 门锁 / 状态文本
  [解锁] [空调] [闪灯] [通风] [刷新]
          │  system.interconnect (JSON)
          ▼
[小鹏友 Android App]
  XpengWatchModule + XmsWatchTransport (XMS Wearable SDK)
  XpengWatchService（前台服务；保持进程）
  watch-gateway.ts
          │
          ├─ runWidgetCommand(动作 + 显式方向) → 现有车控（BLE 准备、云端回退）
          └─ carLink / bleLink 当前状态 → 删减成 WatchState
```

## 当前范围

- 状态：SOC、续航、门锁、空调、五门（含尾门）是否全关、车云/BLE 在线状态。协议和
  手机端仍带充电/预计充满字段；手表主界面为放大触控目标与字号，当前不单独显示充电行。
- 同一份 rpk 同时面向 Vela 手表和手环：启动时用 `device.getInfo()` 的 `deviceType` /
  `screenShape` / 长宽比判断；手环或窄长屏自动切成紧凑布局（锁/空调、闪灯/通风、
  整行刷新）；普通手表是两行 3+2 的大按钮布局。`minPlatformVersion` 1200；
  `deviceTypeList` 仍写 `watch`，因为 Vela manifest 目前只支持 watch/tv/car/phone，
  手环沿用 watch。
- 动作：`lock`（锁车）、`unlock`（解锁）、`acOn`/`acOff`（开关空调）、`flash`（闪灯）、`windowVent`（车窗通风）。
  - 手机端按手表发来的**显式方向**下发，不再做「按实时状态取反」的切换语义；因此
    手表上旧几秒的状态也不会把「锁车」执行成一次解锁。
  - 状态未知时手表不发送指令；「已锁」状态下解锁需要**再点一次确认**。
- 手机 App 的「设置 → 小米手表」提供开关（默认关闭）。开启时申请 Android 12+ 的
  「附近设备」权限并拉起前台服务；关闭后立即停止原生监听。设置页同时显示 XMS 回调
  带来的连接状态（已连接 / 等待手表 / 正在启动 / 错误）。
- 手表动作复用 `runWidgetCommand()`：桌面小组件会同步收到同一条指令的最后执行反馈；
  这不是独立的事件通道。
- 只控制手机当前选中的车辆；多车时手表界面不显示车名（后续可加）。
- 不做 BLE-only 的尾门、直线召唤、私桩等；这些仍只能在手机 App 里使用。
- 不做主动推送：手表打开或再次回到前台时，若本地状态已超过 60 秒会主动 `get`，手机
  才会读一次车况；页面持续打开时不会轮询。这样可以避免后台反复刷 BLE，代价是手表
  界面不是实时流式更新。
- **实验性 / 开发者自建功能，已在 Xiaomi Watch S4（466×466）上端到端验证**
  （2026-12-16）：安装/图标、interconnect、状态刷新、`acOn`/`acOff`、手机 App 前台和
  退到桌面（前台服务保活）均实测通过。手表遥控默认关闭，需要在 App 的「设置 → 小米手表」
  中手动开启；使用前请确认车辆状态，解锁已有手表端二次确认。

## 本地验证状态

已在开发机（Linux、Node 24、JDK 17、Android SDK 37 / NDK 27.1）验证：

- `pnpm --filter @xpeng/mobile typecheck` 通过；
- `node --test scripts/*.test.mts` 322 项通过；
- `watch/vela` 的 `npm run build` / `npm run release` 可生成 rpk；
- 放入 XMS SDK 后，Gradle `:app:compileDebugKotlin` 与 `:app:assembleRelease` 通过，
  `XmsWatchTransport` 被编进 APK，release 包在本机无 release keystore 时按构建脚本回退到
  debug 签名；该 APK 的签名证书 SHA-256 与 `sign/debug/certificate.pem` 一致。

**S4 真机验收（2026-12-16 至 2026-12-17，Xiaomi Watch S4 + Android 测试手机，XMS Wearable SDK 1.4）**：

- 用 AstroBox 侧载对应 rpk 后，系统桌面图标可见；
- 与同包名、同 debug 签名的手机测试 App 建立 `system.interconnect` 并双向收发
  （`get` 刷新、`acOn`/`acOff` 端到端成功；手机 → 手表的状态/ACK 回包也确认到达，
  手表界面会显示“已同步”/“已发送”并更新空调按钮）；
- 手机 App 退到桌面（显示别的 App）、进程/前台服务存活时仍能收发；S4 上的
  `conn.send` 按官方文档传 Object；
- 2026-12-17 在包含样式修复和 `XpengWatchService` wake lock 的构建上补测：
  `lock` / `unlock`（含 4 秒二次确认）、`windowVent` 真机成功；
- 已知小问题：刚安装/重装手机 App 后第一次自动 `get` 偶发 `send` 失败 `1006`（连接尚未
  就绪），点一次“刷新”即恢复。手表端保留真实错误码显示；S4 这版 interconnect 没有
  `diagnosis()`，失败时会显示“失败<code> 无诊断”。

**尚未验证**：手环紧凑布局、`flash`、手机锁屏/深度休眠（服务已加 partial wake lock，
仍需实机息屏验证）、其它 Vela 手表/手环和其它手机型号。当前结论不等于全矩阵验收。

## 关键约束

1. **必须同包名、同签名**。Vela `system.interconnect` 要求手表快应用的
   `manifest.json → package` 与 Android App 的 applicationId 一致（本仓库是
   `com.logiconsole.xpcarinfo`），且 rpk 与 APK 使用同一张签名证书。不同则报
   「签名不正确」，完全无法通信。官方说明见
   [设备通信 interconnect](https://iot.mi.com/vela/quickapp/zh/features/network/interconnect.html)。
2. **需要 XMS Wearable SDK**。它在 `app/libs/xms-wearable-lib_1.4_release.aar`，
   是小米的厂商二进制，**不入仓库**。没有它时 App 照常构建，但手表模块报告不可用。
   用 `scripts/fetch-xms-wearable-sdk.sh` 下载，或自己从官方 interconnect demo 中取。
3. **手机要活着**。XMS 的消息监听在 App 进程内；`XpengWatchService` 通过前台服务
   与 partial wake lock 降低被回收概率、让息屏后 CPU 仍能执行回调，但厂商省电策略
   仍可能打断；进程被强停/手机重启后需要重新打开一次「小鹏友」。手机与手表还要
   保持蓝牙连接（由「小米运动健康」/ Mi Fitness 维护）。
4. **需要 `BLUETOOTH_CONNECT`**。前台服务类型是 `connectedDevice`，Android 12+ 要求
   这个运行时权限；App 里开启过蓝牙相关功能一般已经授予。没有它时手表仍可能在
   App 打开时工作，但后台保活起不来。
5. **只能配一个手机**。XMS 同时只连接一个穿戴节点；多台小米手表/手环的切换行为
   以小米系统为准，本模块取 `connectedNodes.firstOrNull()`。
6. **手表端安装方式受限**。第三方 Vela 快应用目前没有面向普通用户的公开安装入口：
   官方流程需要通过小米开发者/商务渠道获得调试版「小米运动健康」，社区工具
   （如 AstroBox）可以侧载，但不属于官方支持。详见小米
   [Vela 常见问题](https://iot.mi.com/vela/quickapp/zh/guide/other/faq.html)。

## 构建

### 前置

- 手机端：Node.js ≥ 22、pnpm、JDK 21、Android SDK（仓库 README 的常规要求）。
- 手表端：Node.js ≥ 18（`aiot-toolkit` 2.0.5 可用 Node 24，实测可用）。
- 命令行有 `keytool`（JDK）和 `openssl`（导出 rpk 签名）。

### 1. 取 SDK

```bash
bash scripts/fetch-xms-wearable-sdk.sh
# → apps/mobile/android/app/libs/xms-wearable-lib_1.4_release.aar
```

AAR 已被 `.gitignore` 忽略。`-PxpWatchSdk=false` 可以显式关闭适配层编译。

### 2. 构建并安装手机 App

```bash
pnpm install --frozen-lockfile
pnpm --filter @xpeng/mobile android
# 或只构建 APK：cd apps/mobile/android && ./gradlew assembleDebug
```

这会用仓库里的 `apps/mobile/android/app/debug.keystore` 打 debug 包。因为 SDK 文件
存在，`src/xms/java` 会被自动编进来。**务必使用这个 fork 构建的 APK**：上游预编译包
不含 `XpengWatch` 模块，装上去也无法与手表通信。

> debug APK 与 GitHub Release / 正式版 APK 的签名不同，不能覆盖安装。测试时如果手机
> 上已经装了 release 版，需要先退出登录、卸载，再装 debug 包（或用自己的 release
> keystore 同时构建 release APK 和 release rpk）。否则装不上，或者签名与手表端不一致
> 会导致 interconnect 拒绝通信。


### 3. 导出 rpk 签名并构建手表端

```bash
cd watch/vela
./scripts/export-sign.sh             # debug 模式，默认取上面的 debug.keystore
npm install
npm run build
# → dist/com.logiconsole.xpcarinfo.debug.0.1.rpk
```

`export-sign.sh` 的默认输入与 App debug 构建的签名完全一致；证书指纹会打印出来。
用正式 release keystore 时：

```bash
./scripts/export-sign.sh --mode release \
  --keystore /path/to/release.jks \
  --alias <alias> --storepass <store-password> --keypass <key-password>
npm run release
```

正式包必须与 release APK 的签名一致。**不要把 `sign/` 下的 PEM 提交进仓库**（已在
`.gitignore` 里）。

### 4. 装到手表 / 手环

1. 把同一份 rpk 安装到手表或手环。官方开发流程是：用小米开发者渠道的调试版「小米运动健康」→
   我的 → 关于 → Debug → 第三方应用 → 安装 rpk；社区侧载工具（AstroBox 等）也支持
   S4 系列。
2. 手机端安装上面构建的 APK，登录并保持「小米运动健康」与手表连接。
3. 在 App 的「设置 → 小米手表」里打开「手表遥控」。首次开启时会申请「附近设备」
   （`BLUETOOTH_CONNECT`）权限；手机端可能还会拉起手表通信权限授权。
4. 打开手表上的「小鹏友手表」；手机端会显示「手表遥控已开启」的前台通知。
5. 手表首次读取状态时手机端会读一次车况，之后按操作/刷新更新。

> 开关默认关闭，持久化在本地（`ui.watchGateway`）；退出登录会停止原生监听，重新
> 登录后如果开关仍是开的会自动恢复。手机 App 被强停或手机重启后，需要重新打开一次
> App（或再次进入设置页）。

## 协议

UTF-8 JSON，经 `system.interconnect` 传输；手表每次请求带自增 `id`。

手表 → 手机：

```json
{"v":1,"id":1,"op":"get"}
{"v":1,"id":2,"op":"cmd","cmd":"lock"}
```

`cmd` 当前只允许 `lock` / `unlock` / `acOn` / `acOff` / `flash` / `windowVent`。手机端不接收原始
`service_type` / `cmd_type`，而是映射到已有的快捷指令，并把方向显式传给车控管线。

手机 → 手表：

```json
{"v":1,"id":1,"op":"state","state":{...}}
{"v":1,"id":2,"op":"ack","ok":true,"cmd":"lock","state":{...}}
{"v":1,"op":"state","state":{...}}
{"v":1,"id":3,"op":"error","error":"指令不支持"}
```

带 `id` 的 `state` 是对 `get` 的回复；不带 `id` 的 `state` 预留为后续主动推送。
`state` 字段：

```json
{
  "soc": 78,
  "rangeKm": 412,
  "chargeRemainMin": null,
  "charging": false,
  "lock": 1,
  "doorsClosed": 1,
  "ac": 0,
  "online": true,
  "bleConnected": false,
  "updatedAt": 1760000000000
}
```

`lock` / `ac` / `doorsClosed` 使用 `1` / `0` / `-1`（-1 表示未知，绝不能被读成 0）。
协议与校验在 [`apps/mobile/src/core/watch-protocol.ts`](../apps/mobile/src/core/watch-protocol.ts)，
手表端有一份等价的 JS 实现（[`watch/vela/src/pages/index/index.ux`](vela/src/pages/index/index.ux)）。

## 手表/手环端 UI 与兼容性

- Vela 快应用；manifest 的 `minPlatformVersion` 为 1200，`deviceTypeList` 为
  `["watch"]`（Vela manifest 没有 band 类型；小米手环的 Vela 项目同样声明 `watch`）。
- 普通手表布局用 `designWidth: 480`，内容区约 318×344 设计单位，居中放在圆屏安全区
  内（按[Vela 多屏设计](https://iot.mi.com/vela/quickapp/zh/guide/design/multi-screens.html)
  ／安全区示意，S4 466×466 圆屏的中央安全区约 343 设计单位见方）。按钮 100×90、字号
  16–68，主界面两行 3+2；表盘内不依赖图片。其余型号与真机实际安全区还需要确认。
- 应用图标使用手机端 `mipmap-xxxhdpi/ic_launcher.png`（浅灰底黑色 X），避免透明底黑
  图形在暗色 launcher 上“全黑”；主界面仍不依赖图片。
- 运行时用 `device.getInfo()` 识别手环：`deviceType === "band"`、`screenShape ===
  "pill-shaped"` 或高宽比 > 1.35 时，切到手环紧凑布局（宽度 440 设计单位、按钮 3 行、
  SOC/按钮字体放大到窄屏可读）；普通手表保持原布局。`system.device` 是普通接口，不需要
  `DEVICE_INFO` 权限（只有取设备 ID/序列号才需要）。
- 没有使用路由，只有一页；`onShow` 在状态超过 60 秒时重新 `get`；`interconnect` 初始化失败后回到页面或点“刷新”会重试。
- `system.interconnect` 的 `conn.send({ data: ... })` 按官方文档传 **Object**；手机 SDK
  收到的仍是 UTF-8 JSON 字节，手机端解析器兼顾额外的字符串层。真机首次自动发送若在
  连接稳定前发生，会异步失败 `1006`；连接稳定后同样的 Object 可正常回包。
- 蓝牙名、连接、互传等由系统管理；页面只关心 `@system.interconnect` 的
  `onopen/onmessage/onclose/onerror`。

## 排障

| 现象 | 排查 |
| --- | --- |
| 手表提示「签名不正确」/无法通信 | APK 与 rpk 证书不一致。用 `apksigner verify --print-certs` 对比 `sign/*/certificate.pem` 的 SHA-256；重新 `export-sign.sh` 并重建 rpk。 |
| 手表显示「手机未连接」 | 手机与手表蓝牙未连接、Mi Fitness 未运行、手机 App 被强停，或后台被省电策略冻结。打开手机 App。 |
| 从 AstroBox 打开时显示「无法连接手机」/刷新失败 | 这时手表由 AstroBox 持有，不是 Mi Fitness/手机互联状态，`system.interconnect` 不可用。停掉 AstroBox，把手表切回小米运动健康并连上手机后再打开手表 App；手机端「设置 → 小米手表」应显示已连接。 |
| 安装成功但手表 launcher 没有新图标 | 本版本的图标是浅灰底黑色 X，若看到纯黑图标说明运行的不是这份 rpk；确认侧载的是构建产物且包名正确。 |
| 手机通知没有「手表遥控已开启」 | 没有编入 XMS SDK（先跑 `fetch-xms-wearable-sdk.sh` 并重建 APK）、没有 `BLUETOOTH_CONNECT`、或系统拒绝了前台服务启动。设置页会显示网关状态或错误。 |
| 手表提示「手机未响应」 | 手机 App 进程被系统冻结/强停、前台服务权限没授予，或刚重连；先把手机 App 打开到前台再试。仅退到后台（前台服务存活）已实测可用。 |
| 刚打开手表 App 就显示 `失败1006`/`无诊断` | 首次自动请求早于 interconnect 稳定；点一次“刷新”即可。这是当前保留的诊断信息；S4 固件没有 `diagnosis()`，所以会显示“无诊断”。 |
| 车况一直「—」 | 手机尚未读到车况，或当前没有可用车辆。打开手机 App、确认已登录并有车辆。 |
| 解锁按钮点一次没反应 | 已锁状态下第一次点击是二次确认；4 秒内再点一次才会下发，这是故意的。 |
| 手表应用列表里没有 | 没安装 rpk。确认用小米开发者调试版 Mi Fitness/侧载工具安装成功，且 rpk 的包名与手机 App 一致。 |

## 后续

- 更多快捷指令（鸣笛、遮阳帘、尾门等）。
- 更多小米 Vela 手表/手环型号的真机兼容矩阵；手环紧凑布局尚未实机验证。
- 状态主动推送（仅在手表页面活跃时）。
- 应用层配对 token/撤销、丢失手表保护（首版依赖小米系统的同包名+同签名校验）。
- 非小米手表的传输适配（Wear OS Data Layer / 通用 BLE GATT），复用同一个
  `WatchTransport` 接口和 JSON 协议。
