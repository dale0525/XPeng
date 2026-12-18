/**
 * 按车型给出 2D 车图资源。取代车控页原来写死的 P5 单图（`d55a.png`）。
 *
 * Metro 只认字面量 `require`，因此 15 张车图 + 通用剪影放在下面一张静态表里；
 * 「code / 车系名 → 车图键」的纯映射抽在 `vehicle-image-keys.ts`（可在 Node 里单测）。
 */
import type { ImageSourcePropType } from 'react-native';
import { publicModelName } from '@xpeng/protocol/src/vehicle-model';
import { seriesImageKey, type VehicleImageKey } from './vehicle-image-keys';

type AssetKey = VehicleImageKey | 'silhouette';

/**
 * 静态资产表，惰性初始化：Node 单测 import 本模块时不会触发 `require`（`require` 只在
 * 真正渲染取图时才执行），从而 `seriesImageKey` 的映射逻辑保持可测。
 */
let assets: Record<AssetKey, ImageSourcePropType> | null = null;

function carAssets(): Record<AssetKey, ImageSourcePropType> {
  if (assets === null) {
    assets = {
      p5: require('../assets/car/models/p5.webp'),
      g6: require('../assets/car/models/g6.webp'),
      g7: require('../assets/car/models/g7.webp'),
      g9: require('../assets/car/models/g9.webp'),
      g9l: require('../assets/car/models/g9l.webp'),
      gx: require('../assets/car/models/gx.webp'),
      x9: require('../assets/car/models/x9.webp'),
      m03: require('../assets/car/models/m03.webp'),
      l03: require('../assets/car/models/l03.webp'),
      l05: require('../assets/car/models/l05.webp'),
      p7plus: require('../assets/car/models/p7plus.webp'),
      p7n: require('../assets/car/models/p7n.webp'),
      p7: require('../assets/car/models/p7.webp'),
      p7i: require('../assets/car/models/p7i.webp'),
      g3i: require('../assets/car/models/g3i.webp'),
      silhouette: require('../assets/car/silhouette.webp'),
    };
  }
  return assets;
}

/**
 * 车辆 → 2D 车图。优先级：`vehicleTypeCode` 直查 → `publicModelName` 归一 → silhouette 兜底。
 * 任一环节命中即返回；全部落空时给通用剪影，绝不抛错。
 */
export function vehicleImageSource(vehicle: {
  vehicleTypeCode?: string;
  vehicleTypeName?: string;
}): ImageSourcePropType {
  const key =
    seriesImageKey(vehicle.vehicleTypeCode) ??
    seriesImageKey(publicModelName(vehicle.vehicleTypeCode)) ??
    seriesImageKey(vehicle.vehicleTypeName) ??
    seriesImageKey(publicModelName(vehicle.vehicleTypeName)) ??
    'silhouette';
  return carAssets()[key];
}
