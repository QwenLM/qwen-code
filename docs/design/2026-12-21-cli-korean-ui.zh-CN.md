# CLI 韩语界面语言

[English](2026-12-21-cli-korean-ui.md) | [简体中文](2026-12-21-cli-korean-ui.zh-CN.md)

状态：已实现（2026-12-21）

## 问题

CLI 目前内置英语、简体中文、繁体中文、俄语、德语、日语、葡萄牙语、法语、加泰罗尼亚语和阿拉伯语界面目录。韩语已经用于文档语言，也可以作为自由填写的模型输出语言，但 `/language ui ko-KR` 会被拒绝，韩语系统区域设置会回退到英语。

## 目标

- 将韩语注册为内置 CLI 界面语言，代码为 `ko`，设置 ID 为 `ko-KR`。
- 提供覆盖全部英语键的韩语 CLI 目录。
- 让 `/language ui ko-KR`、`/language ui ko`、自动检测和设置选项接受韩语。
- 让 Goal verifier 的输出语言标识与共享语言表保持同步。

## 非目标

- Web Shell 和 Desktop 的韩语目录。这些界面目前提供 `en`、`zh-CN`、`zh-TW`、`ru` 和 `ar`。`general.language=ko` 时，Web Shell 继续显示英语，与日语、德语等仅 CLI 支持的语言一致。
- 显示翻译目标。`general.displayLanguage` 仍只支持 `zh-CN` 或 `en`。
- 韩语的严格键对齐 CI。本次变更会提供完整覆盖，但韩语沿用日语/德语的维护方式，不进入 `zh` / `zh-TW` / `ar` 的严格对齐集合。

## 现状

内置语言来自 core 中的 `OUTPUT_LANGUAGE_TABLE`。CLI 加载 `packages/serve/src/support/i18n/locales/{code}.js`。`/language ui` 子命令、设置选项、自动检测和 `check-i18n` 都读取这张表。日语是最接近的先例：它有 CLI 目录，但没有 Web Shell 目录。

## 方案

1. 在共享输出语言表中加入 `{ code: 'ko', id: 'ko-KR', fullName: 'Korean', nativeName: '한국어' }`。
2. 在 settings 的 `SupportedLanguage` 联合类型中加入 `'ko'`。
3. 新增 `packages/serve/src/support/i18n/locales/ko.js`，为每个英语键提供韩语译文，并保留 `{{placeholders}}` 和命令名。
4. 重新生成 VS Code settings schema，使 `general.language` 包含 `ko`。
5. 更新用户文档，以及语言解析、`/language ui ko-KR` 和 Goal verifier 标识的针对性测试。

## 设计决策

- 使用 `ko` / `ko-KR`，与现有 `ja` / `ja-JP` 模式一致。
- 韩语仅用于 CLI，与日语、德语、法语、葡萄牙语和加泰罗尼亚语一致。
- 翻译完整英语目录，避免韩语用户在普通 CLI 文案中看到中英混排回退。
- 本次不把韩语加入 `STRICT_PARITY_CODES`。`check-i18n` 仍会要求 must-translate 键。

## 验证

- `npm run check-i18n` 能加载 `ko.js`，且没有缺失的必译键。
- 单元测试将 `ko`、`ko-KR` 和 `ko_KR.UTF-8` 解析为韩语，并加载韩语界面字符串。
- `/language ui ko-KR` 将 CLI 语言设为 `ko`。

## 验收标准

- 韩语出现在 CLI 语言设置和 `/language ui` 帮助中。
- 必译键和命令描述会显示内置韩语文案。
- Web Shell 语言支持保持不变。

## 待决问题

无。
