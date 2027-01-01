# A9：只读 SQL 预览

[English](web-shell-a9-sql-preview.md) | [简体中文](web-shell-a9-sql-preview.zh-CN.md)

## 缺口与边界

[结果卡](web-shell-analysis-results.zh-CN.md)已支持 SQL 换行和复制，但不能切换为原行展示，也没有解释或修改草稿入口。`DataResultCard` 的 SQL 视图使用 `SqlResultPreview`。仅交互式 ACP 卡片显式接入已有 Composer，不改服务端或传输通道，不执行、不单独存储、不请求网络。客户端解析器同时接受结果契约中可选的 `data-result/v2` 执行元信息。

## 输入与决策

仅接收通过现有 ACP 或托管访问及完整性检查并校验过的 `DataResult`。生产者必须在发布前对所有读者做好脱敏。绝不从参数、行或原文推导 SQL。无 `displaySql` 时 SQL 预览不渲染；结果卡仍在标签行展示所供执行元信息。展示、复制和草稿均使用 `sanitizeControlChars` 处理后的文本。草稿额外转义 `@` 以避免触发提及路由，同时转义剩余的格式字符和 Unicode 行、段分隔符。保留制表符、换行、注释、掩码、SQL 运算符和 `$1` 等参数。软换行开关不改写 SQL。展示 `rows.length`、`truncated`、可选 `totalRows` 和已有的 `source`、`resultId`、`revision` 标签。总数未知就保留未知。`data-result/v1` 不提供执行元信息；`data-result/v2` 可按[结果契约](web-shell-analysis-results.zh-CN.md)增加可选的有界 `execution` 字段。在共用的 SQL 预览中展示所供 `status`、`durationMs`、`timestamp` 和 `engine`，并在 SQL 预览未显示时于结果卡标签行展示：将状态白名单映射为本地化文本，解析 UTC 时间并按当前语言格式化耗时与时间，用 `<time dateTime>` 渲染时间，并将引擎标签作为不可信文本清理且隔离方向。缺失字段保持现有外观不变。绝不把元信息渲染为 HTML 或链接，不从其推导 SQL，也不用于信任、新鲜度、权限、排序或额外读取。

## 接线

SQL 视图只展示一份摘要和复制操作。仅 `ToolGroup` 中已校验的交互式 ACP 路径启用起草。追加解释或修改请求前复核表格 Composer 的作用域、归属、编辑器及 Shell 或命令前缀。保留原草稿，聚焦同一编辑器，不提交。撤权后卸载，切换会话或替换载荷后重置卡片。`SqlResultPreview` 由结果卡 SQL 标签和只读分析历程预览共用，两处展示相同元信息。历史和 Managed 预览的 SQL 保持只读：Managed 缺少共享授权结果列表及精确定位契约，仅在既有 `approvedDataPreview` 逐字节校验下只读展示获准的 v2 元信息，不提供起草控件，也不新增读取。

## 验收

测试 SQL 缺失、撤权、切换会话、原样复制、换行、不含行数据的按需草稿、v1 兼容以及 v2 元信息的本地化与清理。隔离 Chromium 和模拟回放验证键盘及触屏，不验证真实后端。
