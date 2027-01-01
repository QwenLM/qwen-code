# Web Shell：原生数据结果（S2）

[English](web-shell-analysis-results.md) | [简体中文](web-shell-analysis-results.zh-CN.md)

## 问题与范围

工具可以返回带类型的行，但展开的 `GenericToolDetails` 只显示文本或 JSON。Managed 的 `PublicToolResult` 提供获准展示的文本摘录，不是数据集。通过工具名、Markdown、stdout 或任意 JSON 猜测会把日志、不完整记录或错误误认为结果。在既有结果门控内增加只读解释。不执行 SQL、不新增请求、数据库、分页、下载、图表或工作台，不改变公共 API 或静态导出。

## 传输契约

接入的生产者发送**单条文本结果**：字面量 `data-result/v1 `（含空格），紧接 `JSON.stringify` 形式的紧凑 JSON 对象，末尾可有一个 LF。例如：

```text
data-result/v1 {"columns":[{"name":"region","type":"text"},{"name":"units","type":"integer"}],"rows":[["North",12],["South",null]],"truncated":true,"totalRows":80,"resultId":"sales-7","source":"quarterly report","revision":"3","displaySql":"SELECT region, units FROM report"}
```

- 解析前检查前缀和 24,000 个 UTF-16 码元上限。拒绝未知键、重复键、字面量变化和畸形结构；通过浅层契约校验后才比对规范编码。不搜索包装对象、文件或文本片段。
- `columns`：1–40 个具名且有类型的列（非空白名称 ≤128，类型 ≤64）。`rows`：0–200 个等宽位置行，≤2,000 格。单元格为 null、布尔、≤2,048 的字符串或有限 JSON 数字（整数必须安全）。标识符和精确小数应传字符串。类型供展示，不做转换。
- `truncated` 必填，指数据行截断而非传输截断。可选 `totalRows` 必须是非负安全整数，截断时大于行数，否则等于行数。仅在总数已知、相等且未截断时标明返回行已完整展示。缺少总数则保留未知，不推断。计数描述本次结果，不代表数据库全量或未展示行的聚合。
- 可选非空白 `resultId`、`source`、`revision`（字符串 ≤256）仅作标签，不作链接或授权。`displaySql`（非空白字符串 ≤4,096）仅限**每个**原始结果读者均已获准查看的文本，否则省略。生产者必须在发布前脱敏：原文可能进入模型、会话记录和导出。UI 不从参数重建 SQL，不尝试在投递后隐藏秘密。

第二版本 `data-result/v2 ` 保留全部 v1 字段与规则，只新增一个可选的 `execution` 对象。`data-result/v1 ` 保持严格：包括 `execution` 在内的未知键仍会被拒绝，旧 v1 语义不变。提供执行元信息的生产者必须改用 `data-result/v2 ` 前缀；旧严格解析器会拒绝该前缀并回退到原始文本，而不会误读卡片。新解析器在同样的 24,000 UTF-16 码元上限、键白名单、浅层校验和规范编码比对下同时接受两种前缀。

- `execution`：可选非空对象，键仅限下方白名单。所有字段均可选；缺失时保持现有外观不变。
  - `status`：`success`、`error` 或 `cancelled`（仅作执行结论标签；绝不覆盖真实工具成功、取消或授权检查）。
  - `durationMs`：非负安全整数毫秒。
  - `timestamp`：UTC ISO-8601 `YYYY-MM-DDTHH:mm:ssZ` 或 `YYYY-MM-DDTHH:mm:ss.sssZ`，须为真实日历日期；仅作标签，不用于排序、新鲜度或信任判断。
  - `engine`：非空白字符串 ≤128；不可信展示标签，不代表驱动或能力声明。
- 拒绝任一层级的未知键、空 `execution`、畸形值、重复键、改写字面量或非规范 JSON。元信息不授予访问权限，也不触发任何读取。

## 接线与防护

- 普通 MCP `content: [{type: 'text', text: T}]` 经 `mcp-tool.ts`、ACP 结果发射器、SDK 会话记录和 `transcriptToMessages.ts`。`ToolGroup.tsx` 仅在交互模式、已完成且未取消的通用详情接收无歧义的单条文本。保留参数、MCP App 优先级、专用工具、托管详情投影、错误、readonly/document 和 `transcript` 构建原有路径。
- `ManagedToolResultPanel.tsx`：Java `ManagedToolResultProjector` 取首个非空流，清理后限 8,192 字节 / 200 行。`ManagedArtifactService.result` 跨流聚合权限。要求 reader/session/client/item 匹配、执行成功、进程管道完整捕获、已提交、上游与预览均未截断、已发布的 stdout 覆盖完整匹配且可用的产物、结果**和**所选产物均可读、版本及已读页面匹配。只解释 `preview.text`，不解释任意字节或托管聊天 `rawOutput`。保留已获准文本和原始流控件。不新增读取。归属改变或证明缺失不得保留卡片。
- 契约、卡片和六语文案局限于 `client/components`。使用有界原生表格，不做预览集总计或引入第二套数据引擎。提供可键盘滚动的单元格、字段类型、可选 SQL、带表头的已展示行安全 TSV 复制和纯文本原文回看。不信任内容；转义控制字符、隔离方向、展平剪贴板分隔符并防范电子表格公式注入。状态仅属当前结果，不持久缓存。
- `SqlResultPreview`（结果卡 SQL 标签与只读分析历程预览共用）在已有标签后展示所供 `execution` 字段的本地化标签；`DataResultCard` 在 SQL 预览未显示时也会在结果卡标签行展示这些标签，字段缺失时外观不变。将 `status` 映射为本地化文本，按当前语言格式化 `durationMs` 与 `timestamp`，用 `<time dateTime>` 渲染 `timestamp`，并用 `sanitizeControlChars` 与 `<bdi>` 清理 `engine`。绝不把元信息渲染为 HTML、链接或推导 SQL；不用于信任、新鲜度、权限或额外读取。
- Managed 继续使用 `approvedDataPreview` 与逐字节页面校验；获准的 `data-result/v2` 预览可在 SQL 视图中只读展示其执行元信息，不提供起草控件、不新增读取或更改权限。`resultValue` 保持 v1 编码不变并按固定字段顺序追加可选 v2 元信息；偏好身份见[结果架设计](web-shell-result-shelf.zh-CN.md)。

## 验证与交接

通过真实 SDK 回放成功工具事件并展开，覆盖畸形、过大、歧义、失败、取消、App、投影、剪贴板和权限场景，包括过期归属与空行集。覆盖 v1 严格兼容与 v2 元信息解析边界、未知键、规范编码、状态/耗时/时间/引擎的六语展示且无 HTML 或控制字符泄漏，以及获准 v2 字节的 Managed 只读预览与零额外读取。隔离回环模型协议桩和真实 stdio MCP 工具，在桌面和窄屏 Chromium 亮暗主题对照前后。检查静态导出体积和行数门禁。验收要求真实传输能抵达可操作卡片，降级保持原样且不新增读取。Managed 夹具不等于真实 Java 运行。

未标记的既有工具仍显示文本。产品侧生产者、更细授权或更大的结果传输需另行集成；这里不预设服务商。
