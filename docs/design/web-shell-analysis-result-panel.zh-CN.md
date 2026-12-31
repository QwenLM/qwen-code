# Web Shell：分析结果预览（S9）

[English](web-shell-analysis-result-panel.md) | [简体中文](web-shell-analysis-result-panel.zh-CN.md)

## 范围

[结果卡](web-shell-analysis-results.zh-CN.md)展示已验证的行，但看趋势需要先复制。在数据工具栏增加一个图表入口，不新建表格或常驻面板。保留 SQL、原文、TSV 和宿主权限检查。不增加供应商依赖、读取、请求、执行、自动发送或持久结果身份。

## 设计

- 只把已授权的 `DataResultCard` 预览适配为 `TableSelection`。正文行从 1 开始编号，不代表数据库偏移。样本和选点标签保留 null、空文本、零和 false 的类型。NULL 与空白文本分开统计，两者都不进入数值比例分母。
- 复用 `TableSelectionAction` 和[图表与侧栏](web-shell-analysis-panel.zh-CN.md)，包括触屏抽屉、统计与显式添加两列到草稿。显示返回的行列数、已知或未知总量、生产方截断以及分析样本进一步省略的数量（前 100 行 × 20 列）。不推断未见数据。
- 按内容而非尺寸或生产方标签重置本地状态。来源移除、失权或切换会话时关闭视图。没有行或没有启用的交互目的地时隐藏入口；插入前复核编辑器。

## 验收

验证同尺寸替换、Managed 拒绝夹具、ACP 门控、剪贴板、类型统计、采样上限与只写草稿。用合成 stdio MCP 和 Chromium 桌面及触屏亮暗模式对比全局和构建后的 CLI。没有待决协议问题；稳定引用留给 S11。
