# 压缩 CLI 发布产物

[English](2026-12-29-cli-bundle-minification.md) | [简体中文](2026-12-29-cli-bundle-minification.zh-CN.md)

## 目标与范围

目前 CLI 主依赖图只移除空白，独立 worker 还包含未压缩的 TypeScript 编译器等依赖。
目标是同时减小压缩包和解包体积，保留离线使用能力和 `npm run dev` 的源码调试体验。

## 设计

在 `esbuild.config.js` 中，对 CLI 和执行 worker、搜索与 mod worker、Code Mode
宿主、mem0 和 worker gateway 使用 esbuild 完整压缩及 `keepNames`。保留函数名和类名，
以支持 AskUserQuestion 工具构造函数名称等运行时判断。保持属性键、独立 worker
边界、分块命名及依赖清单不变。较小的沙箱和 GitHub 身份工具保持原样。

`DEV=true` 生成元数据时使用相同的压缩设置，让启动依赖检查覆盖真实发布产物。
生成代码的堆栈中局部变量名可能变短，开发命令仍提供可读的源码路径。

## 验收

在相同工具链和锁文件下比较 `npm pack --json`，两项体积都应下降。
验证启动导入检查、CLI 帮助和版本、移出仓库后运行的 TypeScript mod、独立宿主，
以及安装后包含代码高亮的交互会话。出现回归时保留原配置。
