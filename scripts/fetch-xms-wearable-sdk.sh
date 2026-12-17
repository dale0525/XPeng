#!/usr/bin/env bash
#
# 下载小米官方的 XMS Wearable SDK（从 AIoT 文档附带的 interconnect 示例包里取）。
#
# 该 AAR 是厂商二进制，不入版本库；只有需要小米手表遥控功能的构建才要执行本脚本。
# 下载后放在 apps/mobile/android/app/libs/，Gradle 会自动把 src/xms/java 编进来。
# 不执行它时其它功能照常构建，XpengWatch 模块只会报告「不可用」。
#
# 参考：https://iot.mi.com/vela/quickapp/zh/features/network/interconnect.html
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST_DIR="$ROOT/apps/mobile/android/app/libs"
AAR_NAME="xms-wearable-lib_1.4_release.aar"
DEST="$DEST_DIR/$AAR_NAME"
URL="https://cdn.cnbj3-fusion.fds.api.mi-img.com/quickapp-vela/interconnect_dev_test_demo.zip"
EXPECTED_SHA256="9c40fd1c5409bb948523d503af71e2978ae522c35636afe7d64f474c0f6bc195"

if [ -f "$DEST" ]; then
  echo "已存在：$DEST"
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "下载官方 interconnect 示例包…"
curl -fsSL "$URL" -o "$TMP_DIR/interconnect_demo.zip"

echo "提取 $AAR_NAME…"
mkdir -p "$DEST_DIR"
unzip -p "$TMP_DIR/interconnect_demo.zip" "interconnect_dev_test_demo/libs/$AAR_NAME" > "$DEST"

ACTUAL_SHA256="$(sha256sum "$DEST" | awk '{print $1}')"
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "校验失败：$AAR_NAME 的 SHA-256 与预期不符" >&2
  echo "  expected: $EXPECTED_SHA256" >&2
  echo "  actual:   $ACTUAL_SHA256" >&2
  rm -f "$DEST"
  exit 1
fi

echo "完成：$DEST"
echo "下一步：按 watch/README.md 用与 Android App 相同的签名密钥生成 rpk。"
