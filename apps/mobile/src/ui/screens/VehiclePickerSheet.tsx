/**
 * 车辆选择弹层：账号下所有车辆，点一下就切。
 *
 * 只在 `vehicles.length > 1` 时有入口（单车用户零打扰），因此这里不再做数量判断，
 * 由 App 决定是否打开。每行必须给出三样信息，缺一都会让多车用户选错：
 *
 * 1. **车型名**（`vehicleModelLabel`，公开车型名如 P5）——两辆车同型号时靠它区分不了，
 *    所以还要第 2 项；
 * 2. **车牌**（没车牌时是 VIN 尾 6 位，见 `vehiclePlateLabel`）——日常识别靠它；
 * 3. **车型代码 + 当前选中徽标**——代码用于核对「是不是 DF（能走 BLE V2）的那辆」。
 *
 * className 一律静态，动态部分只走 `style`：NativeWind 在运行时重新解析变化的 class
 * 字符串会把 JS 线程拖进死循环（见 `.agents/skills/mobile-ui`）。
 */
import { Pressable, ScrollView, Text, View } from 'react-native';
import type { Vehicle } from '@xpeng/protocol/src/vehicles';
import {
  vehicleCodeLabel,
  vehiclePlateLabel,
} from '@xpeng/protocol/src/vehicle-selection';
import { vehicleModelLabel } from '@xpeng/protocol/src/vehicle-model';
import { usePalette } from '../../core/theme';
import { Icon } from '../icons';
import { SheetShell } from '../components';

export function VehiclePickerSheet({
  visible,
  vehicles,
  activeVin,
  onCancel,
  onSelect,
}: {
  visible: boolean;
  vehicles: readonly Vehicle[];
  activeVin: string | null;
  onCancel: () => void;
  onSelect: (vehicle: Vehicle) => void;
}): React.JSX.Element {
  const palette = usePalette();
  return (
    <SheetShell visible={visible} onClose={onCancel} title="选择车辆" titleAccent height="60%">
      <ScrollView
        className="flex-1"
        contentContainerClassName="px-4 pt-3 pb-4 gap-2"
        showsVerticalScrollIndicator={false}>
        {vehicles.map((vehicle) => {
          const active = vehicle.vin === activeVin;
          const model = vehicleModelLabel(vehicle) || '小鹏汽车';
          const code = vehicleCodeLabel(vehicle);
          return (
            <Pressable
              key={vehicle.vin}
              onPress={() => onSelect(vehicle)}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              accessibilityLabel={`${model} ${vehiclePlateLabel(vehicle)}${active ? '（当前）' : ''}`}
              className="min-h-[56px] flex-row items-center justify-between gap-2 border px-3 py-2.5 active:translate-y-[1px]"
              style={{
                backgroundColor: active ? palette['surface-container-highest'] : palette['surface-container-low'],
                borderColor: active ? palette.primary : palette['outline-variant'],
              }}>
              <View className="flex-shrink">
                <Text
                  className="text-[15px] font-body font-bold"
                  style={{ color: palette['on-surface'] }}
                  numberOfLines={1}
                  ellipsizeMode="tail">
                  {model}
                </Text>
                <Text
                  className="text-[11px] font-label mt-0.5"
                  style={{ color: palette['on-surface-variant'] }}
                  numberOfLines={1}
                  ellipsizeMode="middle">
                  {`${vehiclePlateLabel(vehicle)}${code ? ` · ${code}` : ''}`}
                </Text>
              </View>
              {active ? (
                <View className="flex-row items-center gap-1 flex-shrink">
                  <Text className="text-[13px] font-icon" style={{ color: palette.primary }}>
                    {Icon.check_circle}
                  </Text>
                  <Text className="text-[10px] font-label" style={{ color: palette.primary }}>
                    当前
                  </Text>
                </View>
              ) : (
                <Text className="text-[16px] font-icon flex-shrink" style={{ color: palette['on-surface-variant'] }}>
                  {Icon.chevron_right}
                </Text>
              )}
            </Pressable>
          );
        })}
      </ScrollView>
    </SheetShell>
  );
}