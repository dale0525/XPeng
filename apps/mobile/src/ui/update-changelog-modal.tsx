/**
 * 跨版本更新日志底部抽屉（Issue #10 · 屏 1/2/4 定稿还原）。
 *
 * 设计唯一依据：`docs/design/{d8f63345,50da4360,e5c14fa0}.html`。结构照稿子搬，
 * 颜色全部落 `src/core/colors.ts` 的语义 token（明暗共用一份结构，暗色不另写）。
 *
 * NativeWind 铁律：className 一律静态，随状态变化的宽度/透明度/展开态走 style。
 * 进度、折叠、下载/安装/失败态都只切「渲染分支」，绝不拼 className 字符串。
 */
import type * as React from 'react';
import { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  computeFoldState,
  isEmptyOrAutoNotes,
  parseChangelogMarkdown,
  type ChangelogBlock,
  type ChangelogRelease,
  type InlineSpan,
  type ReleasesWindow,
} from '../core/changelog-types';
import { themeVars, usePalette, useScheme } from '../core/theme';
import { SpinnerIcon } from './atoms';
import { Icon } from './icons';

/** 弹窗底栏的四种形态，由 App 用真实 updater.state 或本地 debug 模拟推导。 */
export type ChangelogPhase =
  | { kind: 'ready' }
  | { kind: 'downloading'; done: number; total: number }
  | { kind: 'installing' }
  | { kind: 'failed'; message: string };

/** debugSeams 可注入的 5 种确定性更新数据（供 bot:UX 审计师，release 不可见）。 */
export type DebugUpdateName = 'single' | 'folding' | 'empty-old' | 'downloading' | 'failed';

const MB = 1024 * 1024;

function rel(
  version: string,
  date: string | null,
  notes: string,
  isLatest = false,
): ChangelogRelease {
  return { version, tag: `v${version}`, date, notes, isLatest };
}

const SAMPLE_SECTIONS =
  '## 新增\n- 新增 **跨版本更新日志弹窗**，支持按 `CHANGELOG.md` 自动解析多版本变更。\n\n' +
  '## 优化\n- 优化 **蓝牙钥匙靠近解闭锁** 采样阈值算法，降低地下车库误触发率。\n\n' +
  '## 修复\n- 修复 **远程查看** 在弱网切换视角时的偶发断流问题。';

const FOLD_LATEST = rel('0.16.0', '2026-12-18', SAMPLE_SECTIONS, true);
const FOLD_15 = rel(
  '0.15.0',
  '2026-12-17',
  '- 优化 **远程启动倒计时状态条** 与临期琥珀警示态视觉对比度。\n' +
    '- 完善 **确认远程启动** 底部抽屉安全提示与防误触热区。',
);
const FOLD_14 = rel('0.14.0', '2026-12-16', '- 新增车辆胎压四轮独立数值实时卡片。');
const FOLD_131 = rel('0.13.1', '2026-12-12', '- 修复部分机型在深浅色切换时的状态栏图标反色异常。');
const FOLD_130 = rel('0.13.0', '2026-12-09', '1. 优化首页加载速度\n2. 修复若干崩溃');

/**
 * 预置 fixture：覆盖①单版本 ②跨 4+ 折叠 ③含空/仅 Compare 旧版 ④下载中 ⑤下载失败。
 * 每个 fixture 自带初始 phase，注入后即驱动对应渲染态。
 */
export const DEBUG_UPDATE_FIXTURES: Record<
  DebugUpdateName,
  { window: ReleasesWindow; phase: ChangelogPhase }
> = {
  single: {
    window: {
      latest: rel('0.16.0', '2026-12-18', SAMPLE_SECTIONS, true),
      releases: [rel('0.16.0', '2026-12-18', SAMPLE_SECTIONS, true)],
      truncated: false,
    },
    phase: { kind: 'ready' },
  },
  folding: {
    window: {
      latest: FOLD_LATEST,
      releases: [FOLD_LATEST, FOLD_15, FOLD_14, FOLD_131, FOLD_130],
      truncated: true,
    },
    phase: { kind: 'ready' },
  },
  'empty-old': {
    window: {
      latest: rel('0.16.0', '2026-12-18', SAMPLE_SECTIONS, true),
      releases: [
        rel('0.16.0', '2026-12-18', SAMPLE_SECTIONS, true),
        rel('0.15.0', '2026-12-17', ''),
        rel(
          '0.14.0',
          '2026-12-16',
          '**Full Changelog**: https://github.com/example/XPeng/compare/v0.13.0...v0.14.0',
        ),
      ],
      truncated: false,
    },
    phase: { kind: 'ready' },
  },
  downloading: {
    window: {
      latest: rel('0.16.0', '2026-12-18', SAMPLE_SECTIONS, true),
      releases: [
        rel('0.16.0', '2026-12-18', SAMPLE_SECTIONS, true),
        rel('0.15.0', '2026-12-17', '- 优化 **远程启动倒计时状态条** 的对比度。'),
      ],
      truncated: false,
    },
    phase: { kind: 'downloading', done: Math.round(18.4 * MB), total: Math.round(28.6 * MB) },
  },
  failed: {
    window: {
      latest: rel('0.16.0', '2026-12-18', SAMPLE_SECTIONS, true),
      releases: [
        rel('0.16.0', '2026-12-18', SAMPLE_SECTIONS, true),
        rel('0.15.0', '2026-12-17', '- 优化 **远程启动倒计时状态条** 的对比度。'),
      ],
      truncated: false,
    },
    phase: { kind: 'failed', message: '网络不可达，检查连接后重试' },
  },
};

function clampPercent(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

function toMB(bytes: number): string {
  return (bytes / MB).toFixed(1);
}

/** 行内 span：加粗 / 行内代码 / 普通文字。全部嵌在同一个 Text 里，保证自然换行。 */
function renderSpans(spans: InlineSpan[], palette: Record<string, string>): React.ReactNode[] {
  return spans.map((span, index) => {
    if (span.type === 'bold') {
      return (
        <Text key={index} className="font-semibold text-on-surface">
          {span.text}
        </Text>
      );
    }
    if (span.type === 'code') {
      return (
        <Text
          key={index}
          className="text-[10px] leading-[12px] font-label text-on-surface"
          style={{
            backgroundColor: palette.inset,
            borderWidth: 1,
            borderColor: palette['outline-variant'],
            borderRadius: 4,
            paddingHorizontal: 6,
            paddingVertical: 2,
          }}>
          {span.text}
        </Text>
      );
    }
    return (
      <Text key={index} className="text-on-surface">
        {span.text}
      </Text>
    );
  });
}

/** Markdown 块渲染：分组标题 / 无序 / 有序 / 段落。未识别语法已在解析层降级为段落。 */
function ChangelogBlocks({
  blocks,
  palette,
  markerColor,
}: {
  blocks: ChangelogBlock[];
  palette: Record<string, string>;
  markerColor: string;
}): React.JSX.Element {
  let orderedCounter = 0;
  return (
    <View style={{ gap: 8 }}>
      {blocks.map((block, index) => {
        if (block.type !== 'ordered') orderedCounter = 0;
        if (block.type === 'heading') {
          return (
            <Text
              key={index}
              className="text-[11px] leading-[14px] font-label font-semibold text-on-surface-variant"
              style={{ marginTop: index > 0 ? 2 : 0 }}>
              {renderSpans(block.spans, palette)}
            </Text>
          );
        }
        if (block.type === 'bullet') {
          return (
            <View key={index} className="flex-row pl-3.5" style={{ gap: 6 }}>
              <Text
                className="text-[12px] leading-[18px] font-body"
                style={{ color: markerColor }}>
                {'•'}
              </Text>
              <Text className="flex-1 text-[12px] leading-[18px] font-body text-on-surface">
                {renderSpans(block.spans, palette)}
              </Text>
            </View>
          );
        }
        if (block.type === 'ordered') {
          orderedCounter += 1;
          return (
            <View key={index} className="flex-row pl-3.5" style={{ gap: 6 }}>
              <Text
                className="text-[12px] leading-[18px] font-label"
                style={{ color: markerColor }}>
                {`${orderedCounter}.`}
              </Text>
              <Text className="flex-1 text-[12px] leading-[18px] font-body text-on-surface">
                {renderSpans(block.spans, palette)}
              </Text>
            </View>
          );
        }
        return (
          <Text
            key={index}
            className="text-[12px] leading-[18px] font-body text-on-surface"
            style={{ marginTop: index > 0 ? 2 : 0 }}>
            {renderSpans(block.spans, palette)}
          </Text>
        );
      })}
    </View>
  );
}

function VersionBody({
  release,
  palette,
}: {
  release: ChangelogRelease;
  palette: Record<string, string>;
}): React.JSX.Element {
  if (isEmptyOrAutoNotes(release.notes)) {
    return (
      <Text
        testID={`update-changelog-empty-${release.version}`}
        className="text-[12px] leading-[16px] font-body text-on-surface-variant">
        该版本未提供详细更新说明
      </Text>
    );
  }
  return (
    <ChangelogBlocks
      blocks={parseChangelogMarkdown(release.notes)}
      palette={palette}
      markerColor={release.isLatest ? palette.primary : palette['on-surface-variant']}
    />
  );
}

/** 展开的版本卡片（最新版带「最新」徽章）。 */
function VersionArticle({
  release,
  palette,
}: {
  release: ChangelogRelease;
  palette: Record<string, string>;
}): React.JSX.Element {
  return (
    <View
      testID={`update-changelog-version-${release.version}`}
      className="bg-surface-container-high border border-outline-variant rounded-lg p-3.5"
      style={{ gap: 12 }}>
      <View className="flex-row items-center justify-between" style={{ gap: 8 }}>
        <View className="flex-row items-center" style={{ gap: 8 }}>
          <Text className="text-[13px] leading-[16px] font-label font-bold text-on-surface tabular-nums">
            {`v${release.version}`}
          </Text>
          {release.isLatest ? (
            <Text className="bg-primary text-on-primary text-[10px] leading-[12px] font-label px-2 py-0.5 rounded">
              最新
            </Text>
          ) : null}
        </View>
        {release.date ? (
          <Text className="text-[10px] leading-[12px] font-label text-on-surface-variant tabular-nums">
            {release.date}
          </Text>
        ) : null}
      </View>
      <VersionBody release={release} palette={palette} />
    </View>
  );
}

/** 折叠的单行摘要栏：点击展开/收起，右侧 expand_more / expand_less。 */
function CollapsedRow({
  release,
  expanded,
  onToggle,
  palette,
}: {
  release: ChangelogRelease;
  expanded: boolean;
  onToggle: () => void;
  palette: Record<string, string>;
}): React.JSX.Element {
  return (
    <View
      testID={`update-changelog-version-${release.version}`}
      className="bg-inset border border-outline-variant rounded-lg overflow-hidden">
      <Pressable
        testID={`update-changelog-toggle-${release.version}`}
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityLabel={`${expanded ? '收起' : '展开'} v${release.version} 更新说明`}
        accessibilityState={{ expanded }}
        className="w-full px-3.5 flex-row items-center justify-between min-h-[48px] py-3">
        <View className="flex-row items-center" style={{ gap: 10 }}>
          <Text className="text-[13px] leading-[16px] font-label font-semibold text-on-surface tabular-nums">
            {`v${release.version}`}
          </Text>
          {release.date ? (
            <Text className="text-[10px] leading-[12px] font-label text-on-surface-variant tabular-nums">
              {release.date}
            </Text>
          ) : null}
        </View>
        <Text className="text-[20px] font-icon text-on-surface-variant">
          {expanded ? Icon.expand_less : Icon.expand_more}
        </Text>
      </Pressable>
      {expanded ? (
        <View className="px-3.5 pb-3 pt-2 border-t border-outline-variant">
          <VersionBody release={release} palette={palette} />
        </View>
      ) : null}
    </View>
  );
}

export function UpdateChangelogModal({
  visible,
  window,
  phase,
  onClose,
  onDownload,
}: {
  visible: boolean;
  window: ReleasesWindow | null;
  phase: ChangelogPhase;
  onClose: () => void;
  onDownload: () => void;
}): React.JSX.Element {
  const palette = usePalette();
  const scheme = useScheme();
  const insets = useSafeAreaInsets();

  // 折叠态：window 变化时按 computeFoldState 重置（≤3 全展开；>3 最新 3 展开，其余收进摘要栏）。
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!window) {
      setExpanded(new Set());
      return;
    }
    setExpanded(new Set(computeFoldState(window.releases).expanded));
  }, [window]);

  const toggle = (version: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(version)) next.delete(version);
      else next.add(version);
      return next;
    });
  };

  const releases = window?.releases ?? [];
  const latest = window?.latest ?? null;
  const collapsible = window ? new Set(computeFoldState(releases).collapsible) : new Set<string>();

  const isSingle = releases.length === 1;
  const oldest = releases.length > 0 ? releases[releases.length - 1] : null;
  const spanLeft =
    latest === null
      ? ''
      : isSingle
        ? latest.date
          ? `v${latest.version} · 发布于 ${latest.date}`
          : `v${latest.version}`
        : oldest
          ? `v${oldest.version} → v${latest.version}`
          : `v${latest.version}`;
  const spanCount = isSingle ? '' : `包含 ${releases.length} 个版本更新`;
  const spanDate = latest?.date ?? '';

  return (
    <Modal
      visible={visible && window !== null}
      transparent
      animationType="slide"
      onRequestClose={onClose}>
      {/* Modal 独立根节点，取不到页面根节点的 --c-*，必须自注入变量。 */}
      <View style={themeVars(scheme)} className="flex-1 justify-end">
        <Pressable
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="关闭更新日志"
          className="absolute inset-0"
          style={{ backgroundColor: 'rgba(23,23,23,0.55)' }}
        />
        <View
          testID="update-changelog-modal"
          className="w-full bg-surface-container-lowest rounded-t-xl border-t border-outline-variant"
          style={{ maxHeight: '86%' }}>
          {/* 拖拽条 */}
          <View className="w-full items-center pt-2.5 pb-1">
            <View className="w-9 h-1 rounded-full bg-outline-variant" />
          </View>
          {/* 固定头部 */}
          <View className="px-4 pt-1 pb-3 border-b border-outline-variant">
            <View className="flex-row items-center justify-between" style={{ gap: 12 }}>
              <View className="flex-row items-center" style={{ gap: 12 }}>
                <View
                  className="w-10 h-10 rounded-lg items-center justify-center border border-outline-variant"
                  style={{ backgroundColor: palette['primary-container'] }}>
                  <Text className="text-[22px] font-icon text-on-primary-container">
                    {Icon.update}
                  </Text>
                </View>
                <Text
                  className="text-[20px] leading-[24px] font-headline font-semibold tracking-tight text-on-surface"
                  numberOfLines={1}>
                  发现新版本
                </Text>
              </View>
              <Pressable
                testID="update-changelog-close"
                onPress={onClose}
                accessibilityRole="button"
                accessibilityLabel="关闭"
                className="w-11 h-11 items-center justify-center rounded-[6px]">
                <Text className="text-[22px] font-icon text-on-surface-variant">{Icon.close}</Text>
              </Pressable>
            </View>
            {/* 版本跨度凹槽条 */}
            <View
              className="mt-3 rounded-lg px-3 py-2 flex-row items-center justify-between"
              style={{
                gap: 8,
                backgroundColor: palette.inset,
                borderWidth: 1,
                borderColor: palette['outline-variant'],
              }}>
              <Text className="text-[11px] leading-[14px] font-label font-semibold text-on-surface tabular-nums">
                {spanLeft}
              </Text>
              {!isSingle ? (
                <View className="flex-row items-center shrink-0" style={{ gap: 8 }}>
                  <Text className="text-[12px] leading-[16px] font-body text-on-surface-variant">
                    {spanCount}
                  </Text>
                  {spanDate ? (
                    <>
                      <Text className="text-[12px] leading-[16px] font-body text-on-surface-variant">
                        ·
                      </Text>
                      <Text className="text-[10px] leading-[12px] font-label text-on-surface-variant tabular-nums">
                        {spanDate}
                      </Text>
                    </>
                  ) : null}
                </View>
              ) : null}
            </View>
          </View>

          {/* 独立滚动正文：flexShrink 1 让其在 maxHeight 封顶时收缩可滚，内容少时又按内容高度收缩 */}
          <ScrollView
            style={{ flexShrink: 1 }}
            showsVerticalScrollIndicator={false}
            contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 14, gap: 12 }}>
            {releases.map((release) => {
              if (collapsible.has(release.version)) {
                return (
                  <CollapsedRow
                    key={release.version}
                    release={release}
                    expanded={expanded.has(release.version)}
                    onToggle={() => toggle(release.version)}
                    palette={palette}
                  />
                );
              }
              return <VersionArticle key={release.version} release={release} palette={palette} />;
            })}
            {window?.truncated ? (
              <Text
                testID="update-changelog-truncated-tip"
                className="text-[12px] leading-[16px] font-body text-on-surface-variant text-center pt-1 pb-2">
                更早版本记录请前往 GitHub Releases 查看
              </Text>
            ) : null}
          </ScrollView>

          {/* 固定底栏 */}
          <View
            className="border-t border-outline-variant bg-surface-container"
            style={{
              paddingHorizontal: 16,
              paddingTop: 14,
              paddingBottom: Math.max(insets.bottom, 14),
            }}>
            <ChangelogFooter phase={phase} palette={palette} onClose={onClose} onDownload={onDownload} />
          </View>
        </View>
      </View>
    </Modal>
  );
}

function PrimaryButton({
  testID,
  label,
  onPress,
  palette,
}: {
  testID: string;
  label: string;
  onPress: () => void;
  palette: Record<string, string>;
}): React.JSX.Element {
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      className="flex-1 h-11 rounded-lg items-center justify-center"
      style={{
        backgroundColor: palette.primary,
        borderWidth: 1,
        borderColor: palette['on-surface'],
        borderBottomWidth: 3,
        borderBottomColor: palette['on-surface'],
      }}>
      <Text className="text-[14px] leading-[20px] font-label font-semibold text-on-primary">
        {label}
      </Text>
    </Pressable>
  );
}

function SecondaryButton({
  testID,
  label,
  onPress,
  palette,
}: {
  testID: string;
  label: string;
  onPress: () => void;
  palette: Record<string, string>;
}): React.JSX.Element {
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      className="flex-1 h-11 rounded-lg items-center justify-center"
      style={{
        backgroundColor: palette['surface-container-high'],
        borderWidth: 1,
        borderColor: palette['on-surface'],
        borderBottomWidth: 3,
        borderBottomColor: palette['on-surface'],
      }}>
      <Text className="text-[14px] leading-[20px] font-label font-semibold text-on-surface">
        {label}
      </Text>
    </Pressable>
  );
}

function ProgressBar({
  widthPercent,
  palette,
}: {
  widthPercent: string;
  palette: Record<string, string>;
}): React.JSX.Element {
  return (
    <View
      className="w-full h-1.5 rounded overflow-hidden"
      style={{
        backgroundColor: palette['surface-container-highest'],
        borderWidth: 1,
        borderColor: palette['outline-variant'],
      }}>
      <View className="h-full rounded" style={{ width: widthPercent, backgroundColor: palette.primary }} />
    </View>
  );
}

function DisabledPrimary({
  testID,
  label,
  palette,
}: {
  testID: string;
  label: string;
  palette: Record<string, string>;
}): React.JSX.Element {
  return (
    <View
      testID={testID}
      className="flex-1 h-11 rounded-lg flex-row items-center justify-center"
      style={{
        gap: 6,
        backgroundColor: palette['primary-container'],
        borderWidth: 1,
        borderColor: palette.primary,
        borderBottomWidth: 2,
        borderBottomColor: palette['outline'],
        opacity: 0.8,
      }}>
      <SpinnerIcon size={16} color={palette['on-primary-container']} />
      <Text className="text-[14px] leading-[20px] font-label font-semibold text-on-primary-container">
        {label}
      </Text>
    </View>
  );
}

function ChangelogFooter({
  phase,
  palette,
  onClose,
  onDownload,
}: {
  phase: ChangelogPhase;
  palette: Record<string, string>;
  onClose: () => void;
  onDownload: () => void;
}): React.JSX.Element {
  if (phase.kind === 'ready') {
    return (
      <View className="flex-row items-center" style={{ gap: 12 }}>
        <SecondaryButton
          testID="update-changelog-later"
          label="稍后再说"
          onPress={onClose}
          palette={palette}
        />
        <PrimaryButton
          testID="update-changelog-primary"
          label="立即更新"
          onPress={onDownload}
          palette={palette}
        />
      </View>
    );
  }

  if (phase.kind === 'failed') {
    return (
      <View style={{ gap: 12 }}>
        <View
          testID="update-changelog-error"
          className="flex-row items-start rounded-lg px-3 py-2.5"
          style={{
            gap: 8,
            backgroundColor: palette['error-container'],
            borderWidth: 1,
            borderColor: palette.error,
          }}>
          <Text className="text-[16px] font-icon text-on-error-container">{Icon.priority_high}</Text>
          <Text className="flex-1 text-[13px] leading-[18px] font-body text-on-error-container">
            {phase.message}
          </Text>
        </View>
        <View className="flex-row items-center" style={{ gap: 12 }}>
          <SecondaryButton
            testID="update-changelog-later"
            label="稍后再说"
            onPress={onClose}
            palette={palette}
          />
          <PrimaryButton
            testID="update-changelog-primary"
            label="重试下载"
            onPress={onDownload}
            palette={palette}
          />
        </View>
      </View>
    );
  }

  const installing = phase.kind === 'installing';
  const done = installing ? 0 : phase.done;
  const total = installing ? 0 : phase.total;
  const percent = installing ? 100 : clampPercent(done, total);
  const barWidth = installing ? '100%' : total > 0 ? `${percent}%` : '30%';
  const progressText =
    total > 0
      ? `${percent}% · ${toMB(done)} / ${toMB(total)} MB`
      : `下载中 ${toMB(done)} MB`;

  return (
    <View style={{ gap: 12 }}>
      <View className="flex-row items-center justify-between" style={{ gap: 8 }}>
        <View className="flex-row items-center" style={{ gap: 8 }}>
          <SpinnerIcon size={18} color={palette.primary} />
          <Text className="text-[13px] leading-[18px] font-body font-medium text-on-surface">
            {installing ? '正在唤起系统安装器…' : '正在下载安装包…'}
          </Text>
        </View>
        <Text className="text-[11px] leading-[14px] font-label text-on-surface-variant tabular-nums">
          {installing ? '100%' : progressText}
        </Text>
      </View>
      <ProgressBar widthPercent={barWidth} palette={palette} />
      <View className="flex-row items-center" style={{ gap: 12 }}>
        <SecondaryButton
          testID="update-changelog-later"
          label="后台下载"
          onPress={onClose}
          palette={palette}
        />
        <DisabledPrimary
          testID="update-changelog-primary"
          label={installing ? '正在安装…' : `下载中 ${percent}%`}
          palette={palette}
        />
      </View>
    </View>
  );
}
