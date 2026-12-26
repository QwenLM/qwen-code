# 在本机打开工作区媒体

[English](web-shell-local-artifact-open.md) | [简体中文](web-shell-local-artifact-open.zh-CN.md)

## 问题

文件原件已在本机，预览面板仍只提供下载。页面策略也拦截了视频播放器使用的 Blob 地址。

## 设计

- 在 Web Shell 的 ArtifactPanel 保留预览和下载，为工作区图片、音频、视频、PDF 和 Office 文件提供带下拉菜单的打开按钮。另存为调用浏览器文件选择器，不支持时回退到下载。web-shell-static 允许加载 Blob 媒体。
- WorkspaceDaemonClient 调用 POST `/workspaces/:workspace/open-file`。CLI 只在有图形界面的本机环境声明 `workspace_local_file_open`。仅限回环主监听器、操作者权限和选定的可信工作区。按该工作区的读取策略解析普通文件，拒绝链接、路径穿越和不支持的扩展名。
- 默认调用系统打开方式，或在文件夹中定位文件。macOS 用 NSWorkspace 列出兼容应用，启动时重新核验应用标识，避免客户端指定可执行路径。

## 范围与验收

远程连接、没有本地文件的预览、旧服务端和沙箱环境保留网页操作。Windows 和 Linux 支持默认应用与文件夹操作。验证播放、取消另存、下载、选择应用、拒绝路径及工作区隔离。没有待定问题。
