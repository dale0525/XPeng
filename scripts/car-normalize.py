#!/usr/bin/env python3
"""多车型 2D 车图归一化流水线（XPeng Issue #15）。

下载官方侧视透明 PNG → 去阴影/杂边 → alpha 裁剪 → 按车轮底边基线与统一视觉车长
归一 → 放入统一 2.34:1 透明画布 → 导出 900px 宽 WebP（保留完整 alpha）。

可复现命令（本仓库用 pixi `rev` 环境，已含 pillow / numpy；cwebp 在 PATH）：

    # 在主检出的 pixi 环境里跑（工作树里没有自己的 .pixi 时，直接指定解释器最稳）：
    pixi run -e rev python scripts/car-normalize.py
    #   —— 或等价地：
    /Volumes/LogicExt/Git/XPeng/.pixi/envs/rev/bin/python scripts/car-normalize.py

脚本用 ``cwebp -q 82 -alpha_q 100`` 导出，保留完整 alpha。重复运行会复用
``scripts/.car-src/`` 里的下载缓存；缓存删掉则自动重新下载。

原始下载图缓存在 ``scripts/.car-src/``（不提交），脚本会复用缓存、缺失时自动下载。
仅产出 ``apps/mobile/src/assets/car/`` 下的最终 webp，不触碰任何 UI / 协议代码。

归一化几何（与已存在的 d55a.png 构图一致，保证车控页 contain 下切车无尺寸跳动）：
  * 画布：900 × 385（≈2.34:1）
  * 统一视觉车长 = 画布宽的 83%（747px），各车型车长一致
  * 车轮底边基线固定在画布高度的 91.7%（y=353），各车型地面线一致
"""

from __future__ import annotations

import subprocess
import sys
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

# ---------------------------------------------------------------------------
# 几何参数
# ---------------------------------------------------------------------------
CANVAS_W = 900
CANVAS_H = 385                      # 900 / 385 ≈ 2.337 ≈ 2.34:1
CAR_LEN_FRAC = 0.83                 # 统一视觉车长 / 画布宽
CAR_LEN = round(CANVAS_W * CAR_LEN_FRAC)   # 747
BASELINE_Y = round(CANVAS_H * 0.917)       # 353，车轮底边所在行

WEBP_QUALITY = "82"
ALPHA_QUALITY = "100"

HERE = Path(__file__).resolve().parent
SRC_DIR = HERE / ".car-src"
OUT_DIR = HERE.parent / "apps" / "mobile" / "src" / "assets" / "car"
MODELS_DIR = OUT_DIR / "models"

UA = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
    )
}

# ---------------------------------------------------------------------------
# 图源
# ---------------------------------------------------------------------------
# 现售 10 款：1824×1026 纯侧视透明 PNG，车头朝左。
CURRENT_SOURCES = {
    "g6": "https://xps01.xiaopeng.com/cms/material/pic/2026/03-04/pic_20260304092926_94562.png",
    "g7": "https://xps01.xiaopeng.com/cms/material/pic/2025/12-30/pic_20251230091852_17752.png",
    "g9": "https://xps01.xiaopeng.com/cms/material/pic/2026/01-04/pic_20260104152925_13764.png",
    "g9l": "https://xps01.xiaopeng.com/cms/material/pic/2026/08-07/pic_20260807111822_19116.png",
    "gx": "https://xps01.xiaopeng.com/cms/material/pic/2026/04-12/pic_20260412171627_13076.png",
    "x9": "https://xps01.xiaopeng.com/cms/material/pic/2026/08-20/pic_20260820154420_18667.png",
    "m03": "https://xps01.xiaopeng.com/cms/material/pic/2026/03-26/pic_20260326093307_34487.png",
    "l03": "https://xps01.xiaopeng.com/cms/material/pic/2026/06-29/pic_20260629171652_67653.png",
    "l05": "https://xps01.xiaopeng.com/cms/material/pic/2026/10-12/pic_20261012093802_60465.png",
    "p7n": "https://xps01.xiaopeng.com/cms/material/pic/2026/03-17/pic_20260317114119_44045.png",
}

# 经典 4 款：2240×956 官方 CDN color/ 纯侧视透明 PNG。
# 每款给一组候选色（中性、明暗对比好），按顺序取第一个可下载的。
CLASSIC_SOURCES = {
    "g3i": [
        "https://s.xiaopeng.com/xp-fe/mainsite/2023/g3i/color/grey.png",
        "https://s.xiaopeng.com/xp-fe/mainsite/2023/g3i/color/white.png",
    ],
    "p5": [
        "https://s.xiaopeng.com/xp-fe/mainsite/2023/p52024/v2/k7zhyd353nB2/color/silver.png",
        "https://s.xiaopeng.com/xp-fe/mainsite/2023/p52024/v2/k7zhyd353nB2/color/grey.png",
    ],
    "p7": [
        "https://s.xiaopeng.com/xp-fe/mainsite/2023/p7/color/silver.png",
        "https://s.xiaopeng.com/xp-fe/mainsite/2023/p7/color/grey.png",
    ],
    "p7i": [
        "https://s.xiaopeng.com/xp-fe/mainsite/2023/p7i-v2/color/sliver.png",
        "https://s.xiaopeng.com/xp-fe/mainsite/2023/p7i-v2/color/grey.png",
    ],
}

# P7+：360° 透明雪碧图，取正左侧视单帧（单帧 1200 宽）。F19 为最正左侧视帧，
# 但车头朝右，导出前水平翻转以与其它车型统一朝左。
SPRITE_URL = "https://s.xiaopeng.com/xp-fe/mainsite/2026/0105/360_P7_PLUS/sprite_pc_p7_plus.png"
SPRITE_FRAME = 19
SPRITE_FRAME_W = 1200


# ---------------------------------------------------------------------------
# 下载
# ---------------------------------------------------------------------------
def download(url: str, dest: Path) -> Path:
    if dest.exists() and dest.stat().st_size > 0:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=120) as r:
        data = r.read()
    dest.write_bytes(data)
    print(f"  ↓ {dest.name} ({len(data)} bytes)  {url}")
    return dest


# ---------------------------------------------------------------------------
# 清理：去地面阴影 / 杂边
# ---------------------------------------------------------------------------
def load_clean_image(img: Image.Image) -> Image.Image:
    """保留原图完整柔滑 alpha，仅**柔和衰减**地面阴影 / 杂边噪点，返回清理后的 RGBA 图。

    历史踩坑（2026-12-18 视觉验收打回）：早期版本用「硬阈值二值化」删「近黑低饱和」
    像素，会把**半透明车窗反光**与**柔边地面阴影**撕裂成白点/棋盘格噪点与锯齿颗粒。
    正确做法：绝不对半透明区域做硬切，完整保留车体/车窗/车轮的原生 alpha 通道，
    只对「近黑低饱和的地面阴影」按 alpha 做平滑衰减：

      * 轮胎胶是纯黑(alpha~255)、车轮轮辐是金属亮色，二者都**保留**；
      * 地面阴影是纯黑低饱和、alpha 从约 200 平滑降到 0 —— 对 alpha 越低的越狠衰减，
        让柔边阴影淡出而不产生硬边/颗粒；
      * 近零 alpha 噪点（如 gx 整幅 alpha≈1 的鬼影）清零。
    """
    arr = np.array(img.convert("RGBA")).astype(np.float32)
    r, g, b, a = arr[..., 0], arr[..., 1], arr[..., 2], arr[..., 3]
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    sat = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)

    blacklow = (lum < 20) & (sat < 20)          # 近黑低饱和：地面阴影（轮胎也在此列，按 alpha 区分）
    a2 = a.copy()
    # 对近黑低饱和像素按 alpha 平滑衰减：越淡（阴影边缘）衰减越狠；越实（轮胎/接触阴影）越保留
    faint = blacklow & (a < 150)
    a2[faint] = a[faint] * 0.10
    a2[blacklow & (a >= 150) & (a < 220)] = a[blacklow & (a >= 150) & (a < 220)] * 0.55
    a2[a2 < 8] = 0                               # 近零 alpha 噪点清零

    out = arr.copy()
    out[..., 3] = np.clip(a2, 0, 255)
    return Image.fromarray(out.astype(np.uint8), "RGBA")


def load_clean(path: Path) -> Image.Image:
    return load_clean_image(Image.open(path))


def trim(img: Image.Image) -> Image.Image:
    bbox = img.split()[-1].getbbox()
    if bbox is None:
        raise RuntimeError("纯透明图，无法裁剪")
    return img.crop(bbox)


# ---------------------------------------------------------------------------
# 归一化到统一画布
# ---------------------------------------------------------------------------
def normalize(car: Image.Image, flip: bool = False, rotate_deg: float = 0.0) -> Image.Image:
    if flip:
        car = car.transpose(Image.FLIP_LEFT_RIGHT)
    if rotate_deg:
        car = car.rotate(rotate_deg, resample=Image.BICUBIC, expand=True)
    car = trim(car)

    scale = CAR_LEN / car.width
    new_h = max(1, round(car.height * scale))
    car = car.resize((CAR_LEN, new_h), Image.LANCZOS)

    canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    x = (CANVAS_W - CAR_LEN) // 2
    y = BASELINE_Y - new_h
    if y < 0:  # 理论上不会：最高的 g3i 归一后 ~286px < 353
        car = car.crop((0, -y, CAR_LEN, new_h))
        y = 0
    canvas.alpha_composite(car, (x, y))
    return canvas


# ---------------------------------------------------------------------------
# 剪影：取一款代表性官方侧视图的 alpha 外形，填充中性灰、去细节
# ---------------------------------------------------------------------------
def build_silhouette(src_key: str = "g9") -> Image.Image:
    clean = load_clean(SRC_DIR / f"{src_key}.png")
    car = trim(clean)
    mask = car.split()[-1]
    # 二值化到实心外形（a>=128），排除淡阴影，避免剪影底缘浅色毛边
    mask = Image.fromarray((np.array(mask) >= 128).astype(np.uint8) * 255, "L")

    # 填掉被车体包住的透明小孔（如前挡/侧窗之间真实镂空的三角区），得到干净的
    # 实心外形；与外界连通的透明区（如前后轮之间的车底空隙）不受影响。
    ma = np.array(mask)
    free = ma == 0
    outside = np.zeros_like(free)
    outside[0, :] = free[0, :]; outside[-1, :] = free[-1, :]
    outside[:, 0] = free[:, 0]; outside[:, -1] = free[:, -1]
    while True:  # 从四边向内做连通扩张，标出与外界连通的透明区
        grew = outside.copy()
        grew[1:, :] |= outside[:-1, :]; grew[:-1, :] |= outside[1:, :]
        grew[:, 1:] |= outside[:, :-1]; grew[:, :-1] |= outside[:, 1:]
        grew &= free
        if grew.sum() == outside.sum():
            break
        outside = grew
    holes = free & ~outside
    ma = ma.copy()
    ma[holes] = 255
    mask = Image.fromarray(ma, "L")
    # 形态学闭运算桥接前后轮间的底缘细碎缺口 + 轻高斯柔边，消除浅色毛边/锜齿
    mask = mask.filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.MinFilter(9)).filter(ImageFilter.GaussianBlur(1.4))

    base = np.array([0x8C, 0x89, 0x81], dtype=np.float32)  # #8C8981
    w, h = car.size
    # 轻微竖向明暗：顶部略亮 ~+7，底部略暗 ~-7，保留一点体积感但仍属中性剪影
    t = np.linspace(0.0, 1.0, h, dtype=np.float32)
    shade = (0.5 - t) * 14.0  # +7 → -7
    rgb = np.clip(base[None, None, :] + shade[:, None, None], 0, 255).astype(np.uint8)
    rgb = np.repeat(rgb, w, axis=1)

    arr = np.dstack([rgb, np.array(mask, dtype=np.uint8)])
    silhouette = Image.fromarray(arr, "RGBA")
    # 外形平滑一点点
    return silhouette


# ---------------------------------------------------------------------------
# 光晕：2.34:1 画布上居中的柔和椭圆径向渐变（暖白，中心亮边缘透明）
# ---------------------------------------------------------------------------
def build_glow() -> Image.Image:
    yy, xx = np.mgrid[0:CANVAS_H, 0:CANVAS_W].astype(np.float32)
    cx, cy = CANVAS_W / 2.0, CANVAS_H / 2.0
    rx, ry = CANVAS_W * 0.46, CANVAS_H * 0.46
    d = np.sqrt(((xx - cx) / rx) ** 2 + ((yy - cy) / ry) ** 2)
    d = np.clip(d, 0.0, 1.0)
    # 余弦缓降：中心最亮，到椭圆边缘降为 0，过渡柔和
    alpha = (0.5 + 0.5 * np.cos(np.pi * d)) ** 1.4
    max_alpha = 150.0
    alpha = (alpha * max_alpha).astype(np.uint8)

    warm = np.array([255, 246, 235], dtype=np.uint8)  # 暖白
    rgb = np.empty((CANVAS_H, CANVAS_W, 3), dtype=np.uint8)
    rgb[...] = warm
    return Image.fromarray(np.dstack([rgb, alpha]), "RGBA")


# ---------------------------------------------------------------------------
# 导出 WebP
# ---------------------------------------------------------------------------
def export_webp(img: Image.Image, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".tmp.png")
    img.save(tmp, "PNG")
    cmd = [
        "cwebp", "-q", WEBP_QUALITY, "-alpha_q", ALPHA_QUALITY,
        "-m", "6", "-metadata", "none", "-quiet", str(tmp), "-o", str(dest),
    ]
    subprocess.run(cmd, check=True)
    tmp.unlink()


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
def resolve_classic(key: str) -> Path:
    last_err: Exception | None = None
    for i, url in enumerate(CLASSIC_SOURCES[key]):
        dest = SRC_DIR / f"{key}_{i}.png"
        try:
            return download(url, dest)
        except Exception as e:  # noqa: BLE001
            last_err = e
            print(f"  ! {key} 候选 {i} 下载失败：{e}")
    raise RuntimeError(f"{key} 全部候选下载失败：{last_err}")


def main() -> int:
    SRC_DIR.mkdir(parents=True, exist_ok=True)
    MODELS_DIR.mkdir(parents=True, exist_ok=True)

    print("== 下载现售 10 款 ==")
    current_paths = {k: download(u, SRC_DIR / f"{k}.png") for k, u in CURRENT_SOURCES.items()}

    print("== 下载经典 4 款 ==")
    classic_paths = {k: resolve_classic(k) for k in CLASSIC_SOURCES}

    print("== 下载 P7+ 雪碧图 ==")
    sprite_path = download(SPRITE_URL, SRC_DIR / "sprite.png")

    print("== 归一化导出车型 webp ==")
    # 车型 -> (源路径, 是否翻转)
    jobs: dict[str, tuple[Path, bool]] = {}
    for k, p in current_paths.items():
        jobs[k] = (p, False)
    for k, p in classic_paths.items():
        jobs[k] = (p, False)
    jobs["p7plus"] = (sprite_path, False)  # 特殊处理见下

    written: list[Path] = []
    for model in ["p5", "g6", "g7", "g9", "g9l", "gx", "x9", "m03", "l03", "l05",
                  "p7plus", "p7n", "p7", "p7i", "g3i"]:
        if model == "p7plus":
            sprite = Image.open(sprite_path).convert("RGBA")
            frame = sprite.crop((SPRITE_FRAME * SPRITE_FRAME_W, 0,
                                 (SPRITE_FRAME + 1) * SPRITE_FRAME_W, sprite.height))
            car = load_clean_image(frame)
            canvas = normalize(car, flip=True, rotate_deg=-0.7)
            dest = MODELS_DIR / "p7plus.webp"
        else:
            path, flip = jobs[model]
            car = load_clean(path)
            canvas = normalize(car, flip=flip)
            dest = MODELS_DIR / f"{model}.webp"
        export_webp(canvas, dest)
        written.append(dest)
        print(f"  ✓ {dest.name}  {canvas.size[0]}×{canvas.size[1]}  {dest.stat().st_size} bytes")

    print("== 生成 silhouette.webp ==")
    sil = build_silhouette("g9")
    sil_canvas = normalize(sil, flip=False)
    export_webp(sil_canvas, OUT_DIR / "silhouette.webp")
    written.append(OUT_DIR / "silhouette.webp")
    print(f"  ✓ silhouette.webp  {sil_canvas.size[0]}×{sil_canvas.size[1]}  "
          f"{(OUT_DIR / 'silhouette.webp').stat().st_size} bytes")

    print("== 生成 car-glow.webp ==")
    glow = build_glow()
    export_webp(glow, OUT_DIR / "car-glow.webp")
    written.append(OUT_DIR / "car-glow.webp")
    print(f"  ✓ car-glow.webp  {glow.size[0]}×{glow.size[1]}  "
          f"{(OUT_DIR / 'car-glow.webp').stat().st_size} bytes")

    total_models = sum((MODELS_DIR / f"{m}.webp").stat().st_size for m in
                       ["p5", "g6", "g7", "g9", "g9l", "gx", "x9", "m03", "l03",
                        "l05", "p7plus", "p7n", "p7", "p7i", "g3i"])
    print(f"\n15 款车型图合计：{total_models} bytes ({total_models/1024:.1f} KB)")
    print(f"共写出 {len(written)} 个文件")
    return 0


if __name__ == "__main__":
    sys.exit(main())
