/**
 * 助手消息 Markdown 渲染组件。
 *
 * 解析交给纯 TS 的 `core/ai/markdown.ts`，这里只负责把 AST 映射成 RN 视图：
 * - 行内节点统一嵌在 `<Text>` 内，保持 `selectable` 复制/选中体验；
 * - 代码块与表格用横向 `ScrollView`，超长行不撑破气泡；
 * - 所有颜色复用现有语义 token，className 一律静态（避免 NativeWind 运行期重解析）。
 */
import { memo, useMemo, useState, type ReactNode } from 'react';
import { Clipboard, Linking, ScrollView, Text, ToastAndroid, View } from 'react-native';
import { usePalette } from '../core/theme';
import {
  TABLE_COLUMN_MIN_WIDTH,
  computeListMarkerWidth,
  computeTableColumnWidths,
  isSafeLinkUrl,
  parseMarkdown,
  type Block,
  type InlineNode,
  type TableAlign,
} from '../core/ai/markdown';

export const LINK_LONG_PRESS_GUARD_MS = 450;

export type LinkPressActions = {
  openUrl: (href: string) => void;
  copyUrl: (href: string) => void;
  showCopied: () => void;
};

export type LinkPressGuard = {
  onPressIn: (now?: number) => void;
  onPressOut: (now?: number) => void;
  onPress: (now?: number) => boolean;
  onLongPress: () => boolean;
};

export function createLinkPressGuard(
  href: string,
  actions: LinkPressActions,
  longPressThresholdMs: number = LINK_LONG_PRESS_GUARD_MS,
): LinkPressGuard {
  const safeHref = isSafeLinkUrl(href) ? href : null;
  let pressStartedAt: number | null = null;
  let longPressHandled = false;
  return {
    onPressIn(now = Date.now()) {
      pressStartedAt = now;
      longPressHandled = false;
    },
    onLongPress() {
      if (longPressHandled) return false;
      longPressHandled = true;
      if (safeHref === null) return false;
      actions.copyUrl(safeHref);
      actions.showCopied();
      return true;
    },
    onPressOut(now = Date.now()) {
      if (pressStartedAt !== null && now - pressStartedAt >= longPressThresholdMs) {
        longPressHandled = true;
      }
      pressStartedAt = null;
    },
    onPress(now = Date.now()) {
      if (longPressHandled) return false;
      if (pressStartedAt !== null && now - pressStartedAt >= longPressThresholdMs) {
        longPressHandled = true;
        return false;
      }
      if (safeHref === null) return false;
      actions.openUrl(safeHref);
      return true;
    },
  };
}

type Palette = Record<string, string>;

function openSafeLink(href: string): void {
  if (!isSafeLinkUrl(href)) return;
  Linking.openURL(href).catch(() => {
    // 外部应用不可用或链接被系统拒绝时静默失败，避免未处理 Promise 异常。
  });
}

function copyLinkToClipboard(href: string): void {
  Clipboard.setString(href);
}

function showCopiedFeedback(): void {
  ToastAndroid.show('已复制链接', ToastAndroid.SHORT);
}

function MarkdownLink({
  href,
  palette,
  children,
}: {
  href: string;
  palette: Palette;
  children: ReactNode;
}): React.JSX.Element {
  const guard = useMemo(
    () =>
      createLinkPressGuard(href, {
        openUrl: openSafeLink,
        copyUrl: copyLinkToClipboard,
        showCopied: showCopiedFeedback,
      }),
    [href],
  );
  return (
    <Text
      accessibilityRole="link"
      onPressIn={() => guard.onPressIn()}
      onPressOut={() => guard.onPressOut()}
      onLongPress={() => guard.onLongPress()}
      onPress={() => guard.onPress()}
      style={{ color: palette['accent-ink'], textDecorationLine: 'underline' }}>
      {children}
    </Text>
  );
}

function renderInlines(nodes: InlineNode[], palette: Palette, prefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${prefix}-${index}`;
    if (node.type === 'text') {
      return <Text key={key}>{node.text}</Text>;
    }
    if (node.type === 'break') {
      return <Text key={key}>{'\n'}</Text>;
    }
    if (node.type === 'code') {
      return (
        <Text
          key={key}
          className="font-mono text-[12px] text-on-surface"
          style={{
            backgroundColor: palette['surface-container-high'],
            borderRadius: 3,
            paddingHorizontal: 3,
          }}>
          {node.text}
        </Text>
      );
    }
    if (node.type === 'bold') {
      return (
        <Text key={key} className="font-bold">
          {renderInlines(node.children, palette, key)}
        </Text>
      );
    }
    if (node.type === 'italic') {
      return (
        <Text key={key} style={{ fontStyle: 'italic' }}>
          {renderInlines(node.children, palette, key)}
        </Text>
      );
    }
    if (node.type === 'strike') {
      return (
        <Text key={key} style={{ textDecorationLine: 'line-through' }}>
          {renderInlines(node.children, palette, key)}
        </Text>
      );
    }
    if (node.type === 'link') {
      return (
        <MarkdownLink key={key} href={node.href} palette={palette}>
          {renderInlines(node.children, palette, key)}
        </MarkdownLink>
      );
    }
    return null;
  });
}

function BlockList({
  blocks,
  palette,
  compact,
}: {
  blocks: Block[];
  palette: Palette;
  compact?: boolean;
}): React.JSX.Element {
  return (
    <View style={{ gap: compact ? 6 : 8, minWidth: 0 }}>
      {blocks.map((block, index) => (
        <BlockView key={index} block={block} palette={palette} />
      ))}
    </View>
  );
}

export function resolveTableColumnWidths(
  rawWidths: readonly number[],
  containerWidth: number,
): number[] {
  const widths = rawWidths.map((width) => Math.round(width));
  if (containerWidth <= 0 || widths.length === 0) return widths;
  const rawSum = widths.reduce((sum, width) => sum + width, 0);
  if (rawSum <= 0) return widths;
  if (rawSum < containerWidth) {
    const scaled = widths.map((width) => Math.floor((width * containerWidth) / rawSum));
    const scaledSum = scaled.reduce((sum, width) => sum + width, 0);
    const last = scaled.length - 1;
    scaled[last] = (scaled[last] ?? 0) + (containerWidth - scaledSum);
    return scaled;
  }
  if (widths.length === 2 && rawSum > containerWidth && containerWidth >= 160) {
    let left = Math.floor((widths[0]! * containerWidth) / rawSum);
    let right = containerWidth - left;
    if (left < TABLE_COLUMN_MIN_WIDTH) {
      left = TABLE_COLUMN_MIN_WIDTH;
      right = containerWidth - left;
    } else if (right < TABLE_COLUMN_MIN_WIDTH) {
      right = TABLE_COLUMN_MIN_WIDTH;
      left = containerWidth - right;
    }
    return [left, right];
  }
  return widths;
}

function TableCell({
  inlines,
  palette,
  align,
  header,
  last,
  width,
}: {
  inlines: InlineNode[];
  palette: Palette;
  align: TableAlign;
  header: boolean;
  last: boolean;
  width: number;
}): React.JSX.Element {
  return (
    <View
      style={{
        width: width,
        flexGrow: 0,
        flexShrink: 0,
        paddingHorizontal: 8,
        paddingVertical: 6,
        justifyContent: 'center',
        ...(last
          ? {}
          : { borderRightWidth: 1, borderRightColor: palette['on-surface-variant'] }),
      }}>
      <Text
        selectable
        className="text-[12px] font-body text-on-surface"
        style={{
          width: '100%',
          lineHeight: 17,
          fontWeight: header ? '700' : '400',
          textAlign: align ?? 'left',
          flexShrink: 1,
        }}>
        {renderInlines(inlines, palette, `cell-${header ? 'h' : 'r'}`)}
      </Text>
    </View>
  );
}

function TableBlock({
  block,
  palette,
}: {
  block: Extract<Block, { type: 'table' }>;
  palette: Palette;
}): React.JSX.Element {
  const rawColumnWidths = useMemo(
    () => computeTableColumnWidths(block.header, block.rows),
    [block.header, block.rows],
  );
  const [containerWidth, setContainerWidth] = useState(0);
  const columnWidths = useMemo(
    () => resolveTableColumnWidths(rawColumnWidths, containerWidth),
    [rawColumnWidths, containerWidth],
  );
  const totalWidth = columnWidths.reduce((sum, width) => sum + width, 0);
  return (
    <View
      onLayout={(event) => {
        const innerWidth = Math.floor(event.nativeEvent.layout.width - 2);
        setContainerWidth((prev) =>
          innerWidth > 0 && innerWidth !== prev ? innerWidth : prev,
        );
      }}
      style={{
        maxWidth: '100%',
        minWidth: 0,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: palette['on-surface-variant'],
        overflow: 'hidden',
      }}>
      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator={false}
        style={{ maxWidth: '100%' }}>
        <View style={{ width: totalWidth }}>
          <View
            style={{
              flexDirection: 'row',
              width: totalWidth,
              backgroundColor: palette['surface-container-high'],
            }}>
            {block.header.map((cell, cellIndex) => (
              <TableCell
                key={cellIndex}
                inlines={cell}
                palette={palette}
                align={block.align[cellIndex] ?? null}
                header
                last={cellIndex === columnWidths.length - 1}
                width={columnWidths[cellIndex] ?? TABLE_COLUMN_MIN_WIDTH}
              />
            ))}
          </View>
          {block.rows.map((row, rowIndex) => (
            <View
              key={rowIndex}
              style={{
                flexDirection: 'row',
                width: totalWidth,
                borderTopWidth: 1,
                borderTopColor: palette['on-surface-variant'],
              }}>
              {row.map((cell, cellIndex) => (
                <TableCell
                  key={cellIndex}
                  inlines={cell}
                  palette={palette}
                  align={block.align[cellIndex] ?? null}
                  header={false}
                  last={cellIndex === columnWidths.length - 1}
                  width={columnWidths[cellIndex] ?? TABLE_COLUMN_MIN_WIDTH}
                />
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

function BlockView({
  block,
  palette,
}: {
  block: Block;
  palette: Palette;
}): React.JSX.Element {
  if (block.type === 'paragraph') {
    return (
      <Text
        selectable
        className="text-[13px] font-body text-on-surface"
        style={{ lineHeight: 19, flexShrink: 1 }}>
        {renderInlines(block.inlines, palette, 'p')}
      </Text>
    );
  }

  if (block.type === 'heading') {
    const fontSize = block.level === 1 ? 17 : block.level === 2 ? 16 : block.level === 3 ? 15 : block.level === 4 ? 14 : block.level === 5 ? 13.5 : 13;
    const lineHeight = block.level === 1 ? 23 : block.level === 2 ? 22 : block.level === 3 ? 21 : block.level === 4 ? 20 : 19;
    return (
      <Text
        selectable
        className="font-body font-bold text-on-surface"
        style={{ fontSize, lineHeight, flexShrink: 1 }}>
        {renderInlines(block.inlines, palette, `h${block.level}`)}
      </Text>
    );
  }

  if (block.type === 'code') {
    return (
      <View
        style={{
          maxWidth: '100%',
          minWidth: 0,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: palette['outline-variant'],
          backgroundColor: palette['surface-container-high'],
          overflow: 'hidden',
        }}>
        {block.language ? (
          <View style={{ paddingHorizontal: 10, paddingTop: 6 }}>
            <Text
              className="text-[10px] font-label text-on-surface-variant tracking-wider"
              style={{ lineHeight: 13 }}>
              {block.language}
            </Text>
          </View>
        ) : null}
        <ScrollView
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator={false}
          style={{ maxWidth: '100%' }}
          contentContainerStyle={{ paddingHorizontal: 10, paddingVertical: 8 }}>
          <Text
            selectable
            className="font-mono text-[12px] text-on-surface"
            style={{ lineHeight: 17, flexShrink: 0 }}>
            {block.text.length > 0 ? block.text : ' '}
          </Text>
        </ScrollView>
      </View>
    );
  }

  if (block.type === 'blockquote') {
    return (
      <View
        style={{
          borderLeftWidth: 2,
          borderLeftColor: palette['on-surface-variant'],
          paddingLeft: 10,
          minWidth: 0,
        }}>
        <BlockList blocks={block.blocks} palette={palette} compact />
      </View>
    );
  }

  if (block.type === 'hr') {
    return (
      <View
        style={{
          height: 1,
          backgroundColor: palette['on-surface-variant'],
          marginVertical: 2,
        }}
      />
    );
  }

  if (block.type === 'list') {
    const markerWidth = computeListMarkerWidth(block.ordered, block.start, block.items.length);
    return (
      <View style={{ gap: 5, minWidth: 0 }}>
        {block.items.map((item, index) => (
          <View
            key={index}
            style={{ flexDirection: 'row', alignItems: 'flex-start', minWidth: 0 }}>
            <Text
              className="text-[13px] font-body text-on-surface-variant"
              style={{
                minWidth: markerWidth,
                flexShrink: 0,
                marginRight: 6,
                textAlign: 'right',
                lineHeight: 19,
              }}>
              {block.ordered ? `${block.start + index}.` : '•'}
            </Text>
            <View style={{ flex: 1, minWidth: 0 }}>
              <BlockList blocks={item.blocks} palette={palette} compact />
            </View>
          </View>
        ))}
      </View>
    );
  }

  if (block.type === 'table') {
    return <TableBlock block={block} palette={palette} />;
  }

  return <View />;
}

export const AssistantMarkdown = memo(function AssistantMarkdown({
  content,
}: {
  content: string;
}): React.JSX.Element | null {
  const palette = usePalette();
  const blocks = useMemo(() => parseMarkdown(content), [content]);
  if (blocks.length === 0) return null;
  return (
    <View testID="ai-markdown" style={{ minWidth: 0, maxWidth: '100%' }}>
      <BlockList blocks={blocks} palette={palette} />
    </View>
  );
});
