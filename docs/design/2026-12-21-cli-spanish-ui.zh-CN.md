# CLI 西班牙语界面语言

[English](2026-12-21-cli-spanish-ui.md) | [简体中文](2026-12-21-cli-spanish-ui.zh-CN.md)

状态：已实现（2026-12-21）

## 问题

CLI 目前内置英语、简体中文、繁体中文、俄语、德语、日语、韩语、葡萄牙语、法语、加泰罗尼亚语和阿拉伯语界面目录。西班牙语已经作为用户文档中的自定义语言包示例，但 `/language ui es-ES` 会被拒绝，西班牙语系统区域设置会回退到英语。加泰罗尼亚语（`ca-ES`）已经是内置界面语言，因此只提供加泰罗尼亚语而不提供西班牙语，会让 CLI 缺少西班牙的官方语言。

## 目标

- 将西班牙语注册为内置 CLI 界面语言，代码为 `es`，设置 ID 为 `es-ES`。
- 提供覆盖全部英语键的西班牙语 CLI 目录。
- 让 `/language ui es-ES`、`/language ui es`、自动检测和设置选项接受西班牙语。
- 让 Goal verifier 的输出语言标识与共享语言表保持同步。

## 非目标

- Web Shell 和 Desktop 的西班牙语目录。这些界面目前提供 `en`、`zh-CN`、`zh-TW`、`ru` 和 `ar`。`general.language=es` 时，Web Shell 继续显示英语，与日语、韩语、加泰罗尼亚语等仅 CLI 支持的语言一致。
- 显示翻译目标。`general.displayLanguage` 仍只支持 `zh-CN` 或 `en`。
- 其他伊比利亚语言，例如巴斯克语或加利西亚语。
- 西班牙语的严格键对齐 CI。本次变更会提供完整覆盖，但西班牙语沿用日语/德语/韩语的维护方式，不进入 `zh` / `zh-TW` / `ar` 的严格对齐集合。

## 现状

内置语言来自 core 中的 `OUTPUT_LANGUAGE_TABLE`。CLI 加载 `packages/serve/src/support/i18n/locales/{code}.js`。`/language ui` 子命令、设置选项、自动检测和 `check-i18n` 都读取这张表。韩语是最接近的先例：它有 CLI 目录，但没有 Web Shell 目录。用户文档目前把 `~/.qwen/locales/es.js` 当作自定义语言包示例，因为西班牙语尚未内置。

## 方案

1. 在共享输出语言表中加入 `{ code: 'es', id: 'es-ES', fullName: 'Spanish', nativeName: 'Español' }`。
2. 在 settings 的 `SupportedLanguage` 联合类型中加入 `'es'`。
3. 新增 `packages/serve/src/support/i18n/locales/es.js`，为每个英语键提供西班牙语译文，并保留 `{{placeholders}}` 和命令名。
4. 重新生成 VS Code settings schema，使 `general.language` 包含 `es`。
5. 更新用户文档，以及语言解析、`/language ui es-ES` 和 Goal verifier 标识的针对性测试。自定义语言包示例改为仍然需要自定义包的语言。

## 设计决策

- 使用 `es` / `es-ES`，与现有 `ca` / `ca-ES`、`fr` / `fr-FR` 模式一致。`es-MX` 等地区西班牙语标签会通过现有前缀匹配解析为 `es`。
- 西班牙语仅用于 CLI，与日语、德语、法语、葡萄牙语、韩语和加泰罗尼亚语一致。
- 翻译完整英语目录，避免西班牙语用户在普通 CLI 文案中看到中英混排回退。
- 本次不把西班牙语加入 `STRICT_PARITY_CODES`。`check-i18n` 仍会要求 must-translate 键。

## 验证

- `npm run check-i18n` 能加载 `es.js`，且没有缺失的必译键。
- 单元测试将 `es`、`es-ES` 和 `es_ES.UTF-8` 解析为西班牙语，并加载西班牙语界面字符串。
- `/language ui es-ES` 将 CLI 语言设为 `es`。

## 验收标准

- 西班牙语出现在 CLI 语言设置和 `/language ui` 帮助中。
- 必译键和命令描述会显示内置西班牙语文案。
- Web Shell 语言支持保持不变。

## 待决问题

无。
