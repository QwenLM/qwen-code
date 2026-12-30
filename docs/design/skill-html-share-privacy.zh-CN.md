# S13：分享 HTML 中的技能隐私

[English](skill-html-share-privacy.md) | [简体中文](skill-html-share-privacy.zh-CN.md)

## 问题与边界

daemon 下载的只读 HTML 内嵌会话文档。折叠或过滤技能卡片不会从文档中删除参数、路径或指令正文。它不是 `qwen backup restore` 使用的目录。录制、备份、非 HTML 导出和交互回放保持原样。不对任意会话文本或无关工具做脱敏保证。

## 决策

在 `packages/serve/src/support/ui/utils/export/` 的 `export-transcript-document.ts` 中，于文档计量和转义前最小化技能块。保留结构关联、状态和固定 Skill 标签，不信任标题、预览、结果或权限文案。`formatters/html.ts` 对已构造文档执行相同策略。有意舍弃详情，避免额外原始副本，无需改动模式、组件或渲染器体积门。

`skill-share.ts` 去除首尾空白后不区分大小写地精确匹配工具名 `skill`，按调用 ID 关联工具和权限块，不依赖先后顺序。两种信号都没有时不从文本猜测。因有意省略详情，文档显示 `Partial export`。

## 验收

离线 Chromium 从本地取得匹配的 JS 和 CSS，不改 HTML 或完整性检查。将录制原件与本地 `backup create --include-sessions` 和 `backup restore` 的结果比较。

用重复合成标记覆盖同步、异步、流式导出及直接渲染。检查完整文件、解码文档、离线 Chromium 文本和属性。验证普通消息和状态保留，原始 JSONL 字节不变。若要用于可恢复格式，须先重新讨论默认行为；本次不涉及。
