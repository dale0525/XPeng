# rpk 签名文件

`system.interconnect` 会校验手表快应用与手机 App 的**签名证书**及包名是否一致。
因此 `sign/<mode>/` 下的两个 PEM 必须来自构建手机 APK 所用的同一把 key：

- `sign/debug/private.pem`、`sign/debug/certificate.pem`：`npm run build`（debug rpk）使用；
- `sign/release/private.pem`、`sign/release/certificate.pem`：`npm run release`（release rpk）使用。

这些文件由 `scripts/export-sign.sh` 从 Android keystore 导出，已在 `.gitignore` 中，
**不要提交**。使用的 keystore 是：

- debug：`apps/mobile/android/app/debug.keystore`（alias `androiddebugkey`，口令见 `build.gradle`）；
- release：构建正式 APK 用的那个 release keystore（`-PxpReleaseStoreFile` / CI Secrets）。

如果证书不一致，手表日志会报「签名不正确」，通信根本建立不起来。导出脚本会打印
证书 SHA-256，可用 `apksigner verify --print-certs <apk>` 对照。

参考官方文档：
- [设备通信 interconnect](https://iot.mi.com/vela/quickapp/zh/features/network/interconnect.html)
- [Vela 常见问题](https://iot.mi.com/vela/quickapp/zh/guide/other/faq.html)
