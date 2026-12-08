# 桌面端会话目录设置

[English](2026-12-08-desktop-conversations-directory.md) | [简体中文](2026-12-08-desktop-conversations-directory.zh-CN.md)

## 状态与问题

本文是 [#19428](https://github.com/QwenLM/qwen-code/issues/19428) 的实现设计，
基于 main `ffdf1f5ef4903`。triage 已接受进入探索；daemon 侧的根目录选择契约来自
[#15298](https://github.com/QwenLM/qwen-code/issues/15298)
（[会话工作目录根](conversations-working-directory-root.zh-CN.md)）。

Qwen Code Desktop 启动内置 `qwen serve` 时不传 `--conversations-dir`，也不设
`QWEN_CONVERSATIONS_DIR`，因此独立会话始终使用 daemon 默认根目录
`~/Documents/Qwen Code/Conversations`。在 macOS 上开启“桌面与文档”同步后，
该位置会占用 iCloud 存储空间并同步生成的工作文件。从 Finder/Dock 启动时，
用户无法设置环境变量，而 daemon 选项在其他情况下只能从 shell 触达。

## 设计

桌面壳持久化一个会话根目录选择，并映射到已有的 daemon 选项；core 不新增存储策略。

- `DesktopSettings` 在 `desktop-state.json` 中于 `workspace` 旁新增可选
  `conversations_dir`。缺失或损坏的设置保持原有行为（daemon 默认根目录）。
- Web Shell 设置面板仅在打包桌面壳内（`isDesktopShell()`）显示
  **桌面 → 会话文件夹** 区块；由于这是壳级选择而非 daemon 的工作区/用户设置，
  两个作用域标签页下都显示。区块展示持久化的选择（未选择时显示中性的"守护进程默认"标签）、原生文件夹
  选择器和“使用默认位置”重置。该区块是已发布的呈现项
  `builtin:desktop-conversations`。
- 三个 Tauri 命令支撑该区块：`conversations_dir_state`（读取）、
  `choose_conversations_dir`（原生选择器 + 持久化 + 重启）、
  `reset_conversations_dir`（清除 + 重启）。它们同时授权给 bootstrap 页面和
  daemon 提供的 loopback Web Shell 来源，且每个命令额外校验调用 webview 属于
  这两个来源之一。工作区、更新器和日志命令仍仅限 bootstrap。
- 运行时启动参数构造器仅在存在持久化选择时追加 `--conversations-dir <path>`。
  每次运行时启动都在启动任务内读取持久化值，因此重启总是使用最新选择。
- 更换或重置文件夹会重启运行时，因为 #15298 将根目录固定为 daemon 生命周期内
  不变。选择在重启前持久化，启动失败不会丢失选择。

## 数据安全与默认值

- 不移动、不删除任何数据。已有会话保留在旧根目录下；只有新会话使用新根目录。
  UI 明确说明这一点，daemon 的不迁移契约（#15298）不变。
- 对已有和全新安装，macOS 默认值保持 `~/Documents/Qwen Code/Conversations`；
  本次改动新增的是选择权，而不是静默搬迁。
- 壳不预创建所选文件夹；daemon 保持首次使用时的惰性创建与身份/权限验收。
  无法被接受的文件夹会沿用 daemon 既有的首次使用错误。
- 未持久化桌面选择时，启动环境中的 `QWEN_CONVERSATIONS_DIR` 仍然生效；
  持久化的桌面选择是显式 CLI 选项，优先级更高，与 #15298 的选择顺序一致。

## 验证

- Rust 单测：`conversations_dir` 的设置往返/向后兼容；带与不带该标志的启动参数。
- Web Shell 单测：区块仅在桌面壳内渲染、展示"守护进程默认"标签与不迁移警告、
  持久化选择、取消选择器与失败时保留当前文件夹、重置为默认、遵循呈现排除；
  App 仅在 `isDesktopShell()` 时传入该区块。
- `packages/desktop` 发布测试钉住命令/能力清单，已注册但未授权的命令无法发布。
- 手动：启动 Desktop，打开 设置 → 桌面，选择一个非 iCloud 文件夹，确认运行时
  重启、新独立会话写入新根目录，而旧会话仍留在旧目录。

## 范围边界

不迁移已有会话、不支持按会话选择、不改变 daemon 根目录契约、不引入新的默认
位置。转录、删除恢复日志与 Live 发现保持 #15298 文档中既有的基于 home 的位置。
