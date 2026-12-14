package com.logiconsole.xpcarinfo.bridge

import androidx.core.content.FileProvider

/**
 * 诊断日志分享专用的 `FileProvider`。
 *
 * 为什么必须单独一个子类，而不是与「应用内更新」共用 `androidx.core.content.FileProvider`：
 * manifest 里出现两个 `android:name` 完全相同的 `<provider>` 时，合并/安装器把它们当成
 * 同一个组件定义的两个副本处理——同组件的多个声明一旦在 authorities 上分叉，指定
 * 目标变空，`getUriForFile` 的授权查找就可能落到另一条上（表现是分享面板拿到一个
 * 读不了的 `content://`）。换一个类名，两条 provider 才是两个独立组件，各管各的路径。
 *
 * 逻辑一行都不用重写：`FileProvider` 的行为完全由 manifest 里的 authorities 与
 * `@xml/file_paths` 决定，子类只是给「日志分享」这条一条独立身份。
 */
class DiagFileProvider : FileProvider()