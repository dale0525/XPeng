#!/usr/bin/env bash
#
# 从 Android App 的签名 keystore 导出 Vela rpk 需要的 PEM。
#
# 关键约束：手机 App 与手表 rpk 的包名、签名证书必须一致，否则小米系统的
# system.interconnect 会以「签名不正确」拒绝通信（见官方 interconnect 文档）。
# 所以这里的输入必须是构建手机 APK 用的同一把 key。
#
# 用法：
#   ./scripts/export-sign.sh                         # 默认取仓库里的 debug.keystore（debug 构建）
#   ./scripts/export-sign.sh --mode release \
#       --keystore /path/to/release.jks --alias <alias> \
#       --storepass <store-password> --keypass <key-password>
#
# 输出：watch/vela/sign/<mode>/{private.pem,certificate.pem}
# 这些 PEM 已在 .gitignore 中，不要提交。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$ROOT/../.." && pwd)"
MODE="debug"
KEYSTORE="$REPO/apps/mobile/android/app/debug.keystore"
ALIAS="androiddebugkey"
STOREPASS="android"
KEYPASS="android"
EXPLICIT_KEYSTORE=0

usage() {
  sed -n '1,25p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --mode) MODE="${2:-}"; shift 2 ;;
    --keystore) KEYSTORE="${2:-}"; EXPLICIT_KEYSTORE=1; shift 2 ;;
    --alias) ALIAS="${2:-}"; shift 2 ;;
    --storepass) STOREPASS="${2:-}"; shift 2 ;;
    --keypass) KEYPASS="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1" >&2; usage >&2; exit 1 ;;
  esac
done

case "$MODE" in
  debug|release) ;;
  *) echo "--mode 只能是 debug 或 release" >&2; exit 1 ;;
esac

if [ "$MODE" = "release" ] && [ "$EXPLICIT_KEYSTORE" -eq 0 ]; then
  echo "release 模式必须显式传 --keystore（以及 alias/password）" >&2
  exit 1
fi
if [ ! -f "$KEYSTORE" ]; then
  echo "找不到 keystore：$KEYSTORE" >&2
  exit 1
fi
if ! command -v keytool >/dev/null 2>&1; then
  echo "找不到 keytool（需要 JDK 的 bin 在 PATH 中）" >&2
  exit 1
fi
if ! command -v openssl >/dev/null 2>&1; then
  echo "找不到 openssl" >&2
  exit 1
fi

OUT_DIR="$ROOT/sign/$MODE"
TMP_DIR="$(mktemp -d)"
P12_PASS="xpeng-vela-sign"
trap 'rm -rf "$TMP_DIR"' EXIT
mkdir -p "$OUT_DIR"

# 1) JKS -> PKCS#12
keytool -importkeystore \
  -srckeystore "$KEYSTORE" \
  -srcstorepass "$STOREPASS" \
  -srcalias "$ALIAS" \
  -srckeypass "$KEYPASS" \
  -destkeystore "$TMP_DIR/keystore.p12" \
  -deststoretype PKCS12 \
  -deststorepass "$P12_PASS" \
  -destkeypass "$P12_PASS" \
  -noprompt >/dev/null

# 2) PKCS#12 -> PEM（先输出密钥块，再输出证书链）
openssl pkcs12 -in "$TMP_DIR/keystore.p12" -nodes \
  -passin "pass:$P12_PASS" -out "$TMP_DIR/full.pem" >/dev/null 2>&1

# 3) 取第一段私钥与第一张证书。PKCS#12 里第一张证书就是该 key 对应的叶子证书。
awk '
  /BEGIN .*PRIVATE KEY/ { inkey = 1; n += 1 }
  inkey && n == 1 { print }
  /END .*PRIVATE KEY/ { if (n == 1) exit }
' "$TMP_DIR/full.pem" > "$OUT_DIR/private.pem"

awk '
  /BEGIN CERTIFICATE/ { n += 1 }
  n == 1 { print }
  /END CERTIFICATE/ { if (n == 1) exit }
' "$TMP_DIR/full.pem" > "$OUT_DIR/certificate.pem"

if [ ! -s "$OUT_DIR/private.pem" ] || [ ! -s "$OUT_DIR/certificate.pem" ]; then
  echo "导出失败：private.pem 或 certificate.pem 为空" >&2
  exit 1
fi
chmod 600 "$OUT_DIR/private.pem"

echo "已写入："
echo "  $OUT_DIR/private.pem"
echo "  $OUT_DIR/certificate.pem"
echo
echo "证书 SHA-256 指纹（应与手机 APK 签名证书一致）："
openssl x509 -in "$OUT_DIR/certificate.pem" -noout -fingerprint -sha256 | sed 's/^/  /'
echo
echo "提示：用 apksigner verify --print-certs <apk> 可对照手机包的证书指纹。"
echo "      若指纹不一致，system.interconnect 会拒绝通信并报「签名不正确」。"
