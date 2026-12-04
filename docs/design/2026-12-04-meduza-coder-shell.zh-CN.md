# Meduza Coder Web Shell

[English](2026-12-04-meduza-coder-shell.md) | [简体中文](2026-12-04-meduza-coder-shell.zh-CN.md)

## 问题与现状

Web Shell 当前使用 Qwen Code 品牌和中性黑白主题。此分支需要独立的 Meduza Coder 品牌，同时保留现有 Shell、daemon 和模型提供方行为。

## 目标与范围

- 在侧栏、浏览器标签页、安装清单和 daemon 连接页面中默认显示 Meduza Coder。
- 为深色和浅色主题提供一致的青绿色强调色和独立的 Meduza 图标。
- 保持运维人员配置的白标名称和图标可用。
- 保持模型认证和提供方选择不变。

此变更不会添加 GitHub Copilot 适配器，也不承诺无限模型用量；不会更改 CLI 品牌、daemon 协议或模型提供方条款。

## 方案

复用现有 Web Shell 品牌解析器，将 `Meduza Coder` 设为内置默认名称。更新独立浏览器元数据、PWA 清单和公共图标，以及侧栏的默认图标。为 Shell 和其 portal 对话框应用蓝绿色深色表面与青绿色主强调色；浅色主题仍保持浅色，同时使用相同的强调色。

## 决策与约束

- 复用现有 `ui.brand` 设置和 `WebShellBrand` 属性，不引入第二套品牌系统。
- 为兼容性保留产品标识符和 daemon 存储键。
- 不访问 Copilot 私有接口，不在支持的流程之外复用凭据，也不绕过账号或用量限制。
- 使用原创的抽象水母图标，不复制第三方商标。

## 风险

当前视觉方案是 Meduza Coder 的初始方向，并非对某个参考图的像素级复刻（用户未提供参考图）。现有自定义提供方凭据和套餐用量限制保持不变。

## 验证计划

- 运行 Web Shell 品牌、独立认证、标题和 PWA 资源相关的定向单元测试。
- 运行 Web Shell 格式与类型检查。
- 在 Web Shell 中检查深浅主题配色以及浏览器/PWA 品牌显示。
- 基线检查时未找到全局 `qwen` CLI，因此无法执行仓库要求的 CLI 试运行。

## 验收标准

- 未配置品牌的 Web Shell 显示 Meduza Coder，并使用 Meduza 图标。
- 深浅主题均使用 Meduza 青绿色强调色，且现有白标品牌覆盖能力正常。
- 模型提供方行为保持不变；不会声称提供无限 Copilot 访问权限。
