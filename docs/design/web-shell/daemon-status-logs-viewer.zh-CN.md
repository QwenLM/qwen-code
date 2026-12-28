# Daemon Status 在线日志查看器（`GET /daemon/logs`）

[English](daemon-status-logs-viewer.md) | [简体中文](daemon-status-logs-viewer.zh-CN.md)

状态：已实现（本地分支 `feat/web-shell-daemon-logs-viewer`）  
日期：2026-12-18

## 问题背景

当 Daemon 上报 `daemon_log_degraded` 或运维人员在 Web Shell 的 **Daemon Status → Diagnostics** 标签页排查运行故障时，`LogsAndStartupCard` 仅展示元数据（`logHealth`、`logMode`、`logPath`、丢弃计数），无法直接查看最近日志，必须离开浏览器通过终端手动 `tail` 磁盘文件。与此同时，通过 HTTP 暴露日志文件存在三类明确风险：非主连接/未授权读取、大日志文件引发的内存峰值、以及日志中明文凭据外泄。

## 目标

1. 提供受控、只读的 `GET /daemon/logs` 端点，严格限制仅允许主 Daemon 连接与运行时凭据访问。
2. 通过固定尾部字节窗口与行数上限控制磁盘与内存开销，并拒绝符号链接与非常规文件。
3. 在服务端执行过滤与响应输出前强制完成凭据脱敏。
4. 在 **Daemon Status → Diagnostics** 中提供默认折叠、零常驻轮询的在线日志查看面板，在 `detail=full` 失败时仍可用，并对老版本 Daemon 优雅降级。

## 范围边界

- 范围内：`GET /daemon/logs` 后端路由、telemetry 路由归一化、Vite 开发代理配置、`@qwen-code/sdk` / `@qwen-code/web-shell/daemon-react-sdk` 类型与 `DaemonClient.getDaemonLogs`，以及 Diagnostics 中的 `DaemonLogsViewerCard`。
- 范围外：实时 SSE 日志流、归档轮转日志浏览、内存压力/性能/工作区卡片及诊断导出改动（由 W3-S2 负责）。

## 设计方案

### 1. 路由所有权与安全门控

- **路由**：`GET /daemon/logs`
- **所有权**：`process-global`（读取共享 Daemon 进程日志）。
- **访问控制**：复用 `createPrimaryRuntimeCredentialGate(deps.runtimeToken)`，与 `/daemon/cleanup`、`/daemon/update` 一致。非主监听器（`remote-access`、`local-control`）及缺少/错误运行时 Bearer 凭据的请求统一返回 `403` 与 `code: "logs_connection_unsupported"`。配置运行时令牌时，缺少或错误的 Bearer 凭据会先被全局认证中间件以 `401` 拒绝；Web Shell 对两种状态展示同一「需主 Daemon 连接与运行时凭据」提示。这是有意的本地/主连接边界（远端/移动端浏览器需宿主机侧访问），不是临时限制。该路由以锚定条目（`^/daemon/logs$`）加入执行沙箱 GET 允许列表，仍受同一主监听器/运行时凭据闸门约束。
- **缓存控制**：所有响应均设置 `Cache-Control: no-store`。

### 2. 查询参数与严格校验

非法参数一律返回 `400` 及明确错误码，绝不静默容错：

| 参数        | 类型 / 约束                                                       | 默认值 | 错误码               |
| ----------- | ----------------------------------------------------------------- | ------ | -------------------- |
| `tailLines` | 正十进制整数，`1 <= tailLines <= 500`                             | `200`  | `invalid_tail_lines` |
| `level`     | 枚举 `INFO` \| `WARN` \| `ERROR`（大小写不敏感）                  | 未设置 | `invalid_log_level`  |
| `search`    | 字符串，长度 `<= 200`，禁止 ASCII 控制字符（`0x00–0x1F`、`0x7F`） | 未设置 | `invalid_log_search` |

重复查询键（Express 解析为数组）按对应 `400` 错误码拒绝。`search` 仅做纯字面、大小写不敏感子串匹配（`String.prototype.includes`），绝不将用户输入编译为 `RegExp`。

### 3. 有界尾读与符号链接防护

- 仅读取 `daemonLog.getLogPath()` 指向的活跃日志文件。
- 当 `daemonLog` 缺失、`mode === 'stderr-only'`、`logPath` 为空或文件 `ENOENT` 时，返回 `200` 结构化响应（`available: false`、`reason: 'stderr_only' | 'log_unavailable'`），不返回 `500`。
- 打开前用 `lstat` 校验目标为普通文件而非符号链接；打开时传入 `O_RDONLY | O_NOFOLLOW`（原子拒绝软链返回 `ELOOP`），打开后再对句柄执行 `handle.stat()` 确认仍是普通文件。违规路径返回 `403` 与 `code: "log_path_rejected"`，绝不读取目标内容。
- 最多读取文件尾部 `512 KiB`（`MAX_DAEMON_LOG_READ_BYTES = 524288`）。当 `fileSizeBytes > 512 KiB` 时窗口 fail-closed：先丢弃首个 `\n` 及之前的不完整残片，再丢弃首个完整 `ISO-8601 [LEVEL] [DAEMON]` 记录头之前的所有前导行，并保留该完整记录头作为解析锚点，因此从记录中间开始的窗口（例如切进 PEM 私钥块、`BEGIN` 头已被截掉）绝不会输出私钥正文残片；窗口内无换行的单条超长行返回空文本。首个记录头之前遇到的无锚点 PEM 块会被跳过直至其 `END` 标记，块内形似日志头的行绝不会被当作起点。在已保留记录头的 `END` 前瞻扫描中，任意后续行出现 `BEGIN` 都会保留该记录头作为锚点；只有记录头与该 `END` 之间从未出现 `BEGIN` 时才丢弃该锚点。
- 按 `daemon-logger.ts` 标准头（`ISO-8601 [LEVEL] [DAEMON] ...`）切分条目，将后续缩进堆栈或续行合并到上一条记录，使 `ERROR` 级别过滤与堆栈帧检索都能保留完整上下文。

### 4. 服务端凭据脱敏

服务路径在 `?search=` 过滤**之前**通过 `parseDaemonLogEntries` → `redactPemAwareLine`（与导出的 `redactDaemonLogText` 测试辅助共享 `redactSingleLogLine`）逐行脱敏，彻底封堵通过搜索侧信道探测明文凭据的路径。全部规则均采用无嵌套量词的线性时间模式（无 ReDoS 风险）：

- `Bearer` / `Basic` 令牌及 `Authorization` / `Proxy-Authorization` 请求头（含多参数 `Digest` 请求头及带反斜杠转义的引号值，值可紧跟 `:`/`=`，也可位于 `Bearer`/`Basic`/`Token`/`Digest` scheme 词之后；引号未闭合时脱敏持续到行尾，包括行尾孤立的未配对反斜杠）。其他任意 RFC 7235 scheme（`Negotiate`、`AWS4-HMAC-SHA256`、`OAuth`、`SCRAM-SHA-256` 等）的未加引号 `Authorization` / `Proxy-Authorization` 值会整段脱敏到行尾（或位于带引号日志消息内时只到该字段闭合引号；scheme 与凭据之间的分隔接受字面空白或控制字符（含 C0/C1 控制字符）或 writer 转义 `\b`/`\t`/`\n`/`\r`/`\f`/`\v`/`\a`/`\e`、任意 `\uXXXX`、`\u{…}`、`\xHH`、`\x{…}` 及八进制 `\0NN` 拼写，任意反斜杠深度，包括与字面空白及头名分隔符后转义空白的混合形态，已知与未知 scheme 一致），避免 scheme 参数泄漏且保留周围字段；只有紧跟在 `=`、`:`、`(`、`[`、`{`、`,` 或行首之后的引号才开启字段，被忽略的正文引号会与下一个同类引号配对，其闭合引号不会伪装成新的字段开头；紧跟字母数字后的撇号视为所有格/缩写，正文引号内的反类字段起点仅在其闭合引号之后全部为 `key=value` 字段时才生效（否则脱敏保持 fail-closed 到行尾）；字段引号跨度每行只收集一次、后缀字段尾校验按起点记忆化且 scheme 取值匹配使用惰性量词，因此大量重复的带引号提及与大量失败字段尾候选仍保持线性耗时。scheme token 接受完整 RFC 7235 `tchar` 集合（数字及 `_ - . ~` 等可以开头），带 `authorization`/`proxy-authorization` 提及的行上，已知 `Bearer`/`Basic`/`Token`/`Digest` scheme 后跟带引号凭据时会保留 scheme 词并脱敏为 `Bearer "[REDACTED]"` 形态，scheme 与带引号凭据之间多一个未加引号 token 时同样脱敏；`Authorization`/`Proxy-Authorization` 前缀之后同一行上的带引号值都会脱敏（普通引号或转义引号形态），但诊断日志字段（`message`、`note`、`error`、`status`、`host` 等）的带引号值保持可读（直接紧跟在 scheme 后作为凭据槽位的字段除外，如 `authorization: Basic message="…"` 仍会脱敏）；行尾未加引号的非敏感 `key=value` 字段保留。带引号 JSON 键形态的请求头名（`"authorization":`、`\"authorization\":`，任意反斜杠层数，或 `\u0022`/`\u0027` 拼写引号形态）视为同一提及：其值以及之后已知 scheme 的带引号凭据都会脱敏，同时 JSON 诊断兄弟字段保持可读——转义兄弟字段按 token 配对，而普通 JSON 对象中位于对象/数组/逗号位置的可保留诊断键及其逗号分隔的带引号兄弟值按原样复制。复合前缀/后缀拼写的头名（如 `X-Authorization`、`x_authorization` 或以 `authorization` 结尾的词）在带引号、未加引号、Digest 与未知 scheme 各通道都视为同一提及；带引号请求头规则借助预计算的引号与异类空白位置从每个提及直接跳到下一个引号，而不是逐提及重扫未加引号 token 至行尾，因此含大量提及的行仍保持线性耗时。外层普通引号字段的首个未转义引号后不是合法结构化字段尾、且紧跟嵌套带引号文本（如 `message="authorization: OAuth realm="Photos" oauth_signature=…" status=502`）时，fail-closed 脱敏到第一个后接合法结构化字段的引号，保留尾部字段；未知 scheme 通道使用同一安全尾引号查找并以原跨度闭合引号为回退。位于外层带引号日志字段内部的 `authorization:` 提及不会吞掉该字段的闭合引号与行尾字段（字段内的转义凭据与反类引号值仍会脱敏，紧贴字段闭合引号之后的任意非分隔符粘连片段——无论是否含引号——都按 fail-closed 脱敏，未配对的反类引号（如正文撇号）只脱敏到该字段闭合引号以保留行尾字段，同一行后续的真实请求头也照常处理）；扫描以分块方式拼装输出（每次转义闭合时截断分块数组），因此含大量转义凭据的行仍是线性耗时。位于普通引号或 JSON 转义引号日志字段（`message="… \"authorization: …\" …"`）内时，脱敏收束到匹配的闭合引号（取最内层引号跨度，保留闭合转义引号，其后的同级转义字段保留——同级转义 JSON 字符串起止引号会被配对，因此同级字符串值里的普通词（如 `token`、`Bearer`）不会开启凭据跨度（同签名闭合引号后接 JSON 结构分隔符时关闭该同级字符串；位于 `Bearer`/`Basic`/`Token`/`Digest` 凭据槽位中的同级开引号不会开启同级字符串，凭据仍会脱敏）；位于 `Bearer`/`Basic`/`Token`/`Digest` 凭据槽位中的转义引号凭据仅对非闭合 token 检测，槽位检查从相邻转义 token 之间片段的末尾线性回溯，因此引号前任意数量的额外 token（任意非空白字符，含 `;`、`}`、`)` 与逗号）仍会脱敏，scheme 词可与前文粘连（`xBearer`）、与凭据引号直接相邻（`Bearer\"…\"`），或以一个或多个连续 JSON 转义空白（`\t`/`\n`/`\r`/`\f`，每个可为单反斜杠或 writer 双重编码上下文产生的多反斜杠形态；连续转义之间可夹字面空格/制表符，多反斜杠形态仅当该转义串与凭据间无字面空格时剥离）与凭据分隔），闭合引号后紧贴的非分隔符粘连块按 fail-closed 脱敏；已脱敏的引号凭据或敏感值（`Bearer "[REDACTED]"glued`、`password="[REDACTED]"glued`，含任意深度转义闭合引号）后紧贴的 token 状粘连块（token 内可含 `.`、`_`、`-`、`/`，其后可跟任意标点）同样脱敏，而以标点开头的后缀（`.`、`:`、`-`）、URL（`scheme://`）与 `key=value` 字段保持可读。独立 `Bearer`/`Basic` 凭据在同上字面/转义空白与控制字符分隔（`Bearer\t…`、`Bearer\n…`、`Bearer\u0009…`、`Bearer\u000b…`、`Basic\u0020…`）下同样脱敏；带引号凭据形态（`Bearer "…"`、`Bearer \"…\"`、`Bearer\u0022…`、直接相邻的 `Bearer\"…\"`）保留开闭引号并替换引号内内容（未闭合时 fail-closed 至行尾），而 JSON 兄弟字符串中的 `"Bearer"` 后接结构标点保持可读；`authorization:`/`proxy-authorization:` 头名前出现 `\n`/`\r`/`\t` 转义拼写时与 Cookie 头一样视为头边界。
- 带引号（支持反斜杠转义）与不带引号的敏感键值对：`secret_key` 及其驼峰、`aws` 前缀与 `*_base` 拼写（`secretKey`、`awsSecretKey`、`secret_key_base`、`secretKeyBase`、`awsSecretKeyBase`）、`aws_secret_access_key`、`secret_access_key`、`access_key`、`api_key`、`access_token`、`refresh_token`、`id_token`、`auth_token`、`runtime_token`、`session_token`、`bearer_token`、`csrf_token`、`token`、`session`、`sid`、`password`、`passphrase`、`passwd`、`pwd`、`secret`、`client_secret`、`private_key`、`cookie`、`set-cookie`、`x-api-key`、`x-auth-token`，以及带引号的 HTTP `Cookie` / `Set-Cookie` 对。含转义引号 token（即 daemon writer 产生的形态）的 `Cookie`/`Set-Cookie` 头值会从头名起脱敏至该头结束：位于带引号的日志字段（引号紧跟在 `=`、`:`、`(`、`[`、`{`、`,` 或行首之后开启，单双引号均可）内时只脱敏该字段，直连头在其 `;` 分隔 cookie 对结束处、后续已知诊断 `key=` 日志字段开始前截断（`status`、`note`、`message`、`marker`、`host`、`route` 等；其余空格分隔的 `key=value` 留在头内 fail-closed 脱敏——不在已知名单内的诊断字段会有意被吞掉，这是既定的 fail-closed 代价，例如 `Cookie: sid=abc user=bob` 变为 `Cookie: [REDACTED]`（转义引号 token 跨度内的 `key=` 候选不算边界），无法确定边界时才保守脱敏至行尾，因此后续 `note`/`status` 字段与消息保持完整。紧贴带引号字段闭合引号之后的非分隔符粘连片段按 fail-closed 脱敏，直连头或带引号字段的 Cookie 值内出现裸引号或真实制表符时整头/整字段脱敏；同种引号前为 `=` 且其后为空白、行尾或 JSON 结构分隔符（`,`、`}`、`]`）时按闭合外层字段跨度处理（因此以 `=` 填充或空值的带引号 Cookie 值会保留闭合引号与后续 JSON 字段），位于引号字段内且值以 `=` 结尾的 Cookie 头在定界通道整头脱敏，直连头遇到连续空白时（无论后续是普通文字还是 `key=…;` 续行分支）都跳过整段空格/tab 空白后重试，因此超长空白仍线性解析；含逗号+空格的 HTTP 日期 `Expires` 值与 `Path` cookie 属性都留在头内 fail-closed 脱敏，而跟在无值属性后的已知诊断 `key=` 字段（`HttpOnly status=200`）会在该字段前定界并保留它；转义引号存在性检查不做回溯，未转义引号位置每行只收集一次并构建按起点配对的同种引号字段跨度（每次 Cookie 匹配对跨度二分查找），转义引号 token 同样每行只收集一次并用二分查找，因此超长反斜杠串与含多个 Cookie 头的行仍是线性耗时。Cookie pair 名称在头内可包含任意多个空格分隔单词（`api key`、`x api key` 及更长）；含此类 pair 的头一律 fail-closed 整头脱敏，不留下后续 pair；`=` 前带空格的 pair 名（`sid =abc`）同样视为空格键并整头脱敏；`=` 后经空白分隔的未加引号值（`session= sess`）也在下一个字段/头边界前 fail-closed 脱敏：包括空白后的已知诊断 `key=` 日志字段（其 `=` 后不是空白，如 `status=200`；其余空格分隔的 `key=value` 留在头内 fail-closed 脱敏，`=` 后为空白分隔值的 `key=` 也不算日志字段边界，因此 `Cookie: a=1 session= SECRET_K` 会整头脱敏），或与前文由 `[A-Za-z0-9]` 之外任意字符（任意空白含 Unicode 空格、逗号或含 `_` 的标点，如 `Cookie: a="v" Set-Cookie:`、`Cookie: a= x.Set-Cookie:`、`Cookie: a=1.Set-Cookie:`、`Cookie: a=x_Cookie:`；该边界与头名保留给下一轮匹配继续脱敏第二个头）分隔的后续 `Cookie:`/`Set-Cookie:` token，或位于带引号字段内、头名前出现 writer 转义换行/制表符（`\n`、`\r`、`\t`）的 `Cookie:` 头；带引号字段内若在已有 pair 之后出现空格分隔的 `key=` pair（`headers="Cookie: a=1 session=…"`），同样按头的一部分处理并 fail-closed 整字段脱敏；writer 的带引号字段形态（`headers="Cookie: …"`）内若出现任意第二个 `Cookie:`/`Set-Cookie:` token（含 `a=x0Cookie:`/`a=xaCookie:` 这类标识符粘连形态），则整字段 fail-closed 脱敏（保留字段闭合引号及后续 `note`/`status` 字段）；未加引号 Cookie 值内若在同行后续还有位于引号外且后接另一个 `name=` pair（RFC 6265 token 名，含前导数字与 `$`）的 `;` 时出现「空格+`key=`」，按 Cookie 值的一部分处理并 fail-closed 脱敏至该头结束（带引号消息字段内或普通尾随文本中的分号不会导致吞掉后续日志字段）。键内单词之间除 `_`/`-` 外也允许空格分隔（`api key`、`x api key`、`client secret`），普通通道与转义通道一致。`Cookie:` 头同样保留这类键：敏感键值通道不再把头名当成自己的键，因此 `Cookie: api key=…` 会脱敏其值而不是吞掉键的首个单词。键匹配不设左侧词边界，因此复合键从敏感后缀起匹配、前缀仍保留在键名中（`dbPassword`、`userPassword`、`dbPwd`、`apiToken`、`xAuthToken`、`webhookSecret`、`signingSecret`、`jwtSecretKey`、`appSecretKey`、`accessKeySecret`、`privateKeyPassphrase`，以及任意长前缀）。JSON 转义键值对由「按转义深度扫描」的专用一遍处理：先收集转义引号 token（`\"`、更深的 `\\\"`、`\u0022`/`\u0027`），键按敏感后缀匹配且允许任意前缀（`auth/api_key`、`api key`、`user@password`、`用户password`、`$password`、`\"authorization\"`），分隔符接受 `:`/`=` 及任意反斜杠串深度的 `\:`/`\=`/`\u003a`/`\u003d`/`\x3a`/`\x3d`/`\x{3a}`/`\x{3d}`/`\072`/`\075`/`\u{3a}`/`\u{3d}` 转义拼写，取值在下一个**反斜杠串长度与起始 token 的转义深度按层间倍增取模同余**的 token 处收尾；所有更深的反斜杠串（任意引号种类，不限于闭合余类，含内层引号类）在「尾随反斜杠收尾」与「内层引号」之间存在歧义：其后是结构边界时，只有行尾剩余内容仅为行尾、收尾标点或经过校验的 `; status=<3 位数字>` 尾注才在此收尾（任意 `key=value` 尾一律 fail-closed，避免被截断凭据尾部泄漏）；逗号后紧跟同深度兄弟键时，只有该兄弟键本身敏感（两种解读都会脱敏其值）才在此收尾。其余任何结构续写或不敏感的兄弟字段模式——包括单转义 raw run-3 形态 `abc\\\"`——一律 fail-closed，脱敏至行尾；紧贴被推迟更深 token 的同层引号 token 也留在脱敏范围内。因此以字面反斜杠结尾的值仍能在自己的引号处收尾，而紧挨内层引号前的字面反斜杠——包括后跟 `}`/`;`/更多文本或兄弟字段模式的更深 token——仍留在脱敏范围内。更深层的内层引号仍落在脱敏范围内（含 `abc \\\"def ghij` 这类值），无歧义的同深度兄弟字段与同行后续普通字段都得以保留，替换也保留原有转义引号写法。转义键后不带引号的取值会一直脱敏到下一个 `,`/`}`/空白，即使该行再没有其它引号 token；转义键后的普通单/双引号值整体脱敏，空转义引号值后若跟非结构内容则 fail-closed 脱敏至下一个引号 token 或行尾，裸键转义开引号在奇偶判定为闭合时，只要与下一 token 之间存在内容且下一 token 不是紧跟结构分隔符的另一个转义键开头就仍被接受（值内分隔符与嵌入的 `\"key\":` 片段不会拒绝开引号），结构化尾部的带引号对象键可含空格（`"api key":`），带引号的 `authorization` 键（`"authorization":`、`'authorization':`、`"x_authorization":`）会进入未加引号头通道；键名以字面反斜杠结尾时，只要其后紧跟分隔符即承认该更深拼写的闭合引号；双重转义的 unicode 引号（`\\u0022`/`\\u0027`）按其完整反斜杠串识别，转义冒号分隔符同样接受任意反斜杠串深度。裸敏感键后紧跟转义引号值（JSON 编码字段里的 `password=\"v\"`，或 `authorization=\"v\"` / `proxy-authorization=\"v\"`，可带可选的 `Bearer`/`Basic`/`Token`/`Digest` scheme 词）复用同一套 token 扫描：在首个同层引号处收尾，保留同一文本中后续字段（`host=\"…\" status=503`）不变；找不到闭合引号时脱敏至行尾（例如在 256 KiB 写入上限处被截断的记录）。每段反斜杠串在一次从左到右的扫描中被整体消费，因此后面没有引号的长反斜杠串仍是线性耗时，不会卡住 daemon 事件循环
- 独立令牌前缀（`sk-...`、`ghp_...`/`gho_...`/`ghu_...`/`ghs_...`/`ghr_...`、`github_pat_...`、`AKIA`/`ASIA` AWS Key ID、三段式 JWT）、任意 RFC 3986 scheme 的 URI userinfo 凭据（`user@`、`user:pass@`、`user:@`、`:pass@`，如 `https://`、`postgres://`、`mysql://`、`redis://`；仅用户名形态如 `ssh://git@host` 脱敏为 `ssh://[REDACTED]@host`，带密码形态（含 `https://token:@host` 这类空密码）脱敏为 `scheme://[REDACTED]:[REDACTED]@`；用户名或密码内含原始 `@` 时以主机路径/空白前的最后一个 `@` 收尾，匹配保持线性；scheme 分隔符也接受转义拼写（`https\://`、`https:\/\/`、`\u003a`/`\u002f`），userinfo 字段接受 `\/`，替换结果保留原转义 scheme 分隔符），以及有状态的多行 PEM/PGP 私钥块（`-----BEGIN ... PRIVATE KEY[ BLOCK]-----` 至 `-----END ... PRIVATE KEY[ BLOCK]-----`）与 RFC 4716 SSH2 私钥装甲（`---- BEGIN SSH2 [ENCRYPTED ]PRIVATE KEY ----` 至对应 `END` 标记），含同一行内多个块、以及同行 `END` 之后紧接新块的续扫；已闭合块在形似日志头的行上保持脱敏状态，未闭合块仅当窗口内不再存在闭合 `END` 标记时才在遇到下一条带时间戳的 daemon 日志头时复位。公钥装甲（`SSH2 PUBLIC KEY`、`PGP PUBLIC KEY BLOCK`）与证书保持原样，形近的非敏感键（如 `secret_keyboard`、`secret_key_base_count`、`awsSecretKeyId`、`client_secret_id`）同样不被误杀。

非敏感统计字段（如 `tokens=1500`、`max_tokens=4096`、`maxTokens=4096`、`token_type=opaque`、`password_policy=strict`、`secret_key_base_count=7`）保持原样不被误杀，因为敏感词后必须紧跟 `:`/`=` 才触发脱敏。无词边界匹配的既定取舍：仅以敏感词结尾的键（如 `mytoken=abc`、`nextPageToken=abc`）其值也会被脱敏——宁可多脱敏，不可漏脱敏。已知边界：无引号 `key=value` 规则在空白处（或合法结构化兄弟字段尾之前）终止，以保留同行后续的非敏感日志字段（包含空格的凭据应以引号或 JSON 形式记录才能完整脱敏）；除此之外无引号敏感值会消费整个非空白 token——包括 `&`、`;`、`,`、`}`、`]`、引号以及外层闭合引号，除非其后是合法结构化字段尾——因此 ASCII 符号无法把秘密截断在脱敏之外，而 `status=200` 或 JSON `"code":401` 这类结构化兄弟字段仍可读。敏感键的值以授权 scheme 词开头时（`dbPassword: OAuth …`、`token: Bearer …`）整行脱敏至行尾——scheme 凭据可能包含空白分隔的多个参数，因此行尾后续字段会有意按 fail-closed 丢弃。以 `{` 或 `[` 开头的敏感值在普通通道与转义 JSON 通道都会按平衡 JSON 容器整体消费（含内部空白）；未闭合容器则 fail-closed 脱敏至行尾。当 `512 KiB` 尾部窗口从记录中间截入（例如切进 `BEGIN` 已被截掉的 PEM 私钥块）时窗口 fail-closed：丢弃前导残行直至首个完整记录头，窗口内没有记录头时返回空条目。转义 JSON 键值扫描会跳过闭合已开跨度的转义引号上的裸键候选，但若与下一 token 之间存在内容且下一 token 不是结构分隔符后的转义键开头则仍接受为裸键开引号（值内分隔符与嵌入键片段允许），并把 `\u0022`/`\u0027` token 字符归一为对应引号类型；Cookie 头名分隔符接受 `:` 或任意反斜杠串的 `\:`/`\u003a`/`\x3a`/`\072`/`\u{3a}`，接受 `\u0022`/`\u0027` 拼写引号边界，并在后接 `,`/`}`/`]`/`)`/行尾的外层转义闭合引号 token 处收尾。歧义更深 token 后跟非敏感兄弟键（包括单转义 raw run-3 `abc\\\"` 形态）时一律 fail-closed 脱敏至行尾，该歧义场景下有意丢弃兄弟字段——相同字节也可解读为内层引号后跟含凭据的兄弟字段值。已知局部歧义：值在嵌入的转义键片段前立即放置结构分隔符（`password=\"S, \"token\":y\"`）时，在 token 扫描层面与兄弟字段尾部逐字节相同，仍可能被直接输出；消除该残留需要 writer 侧遮盖或按渲染 JSON 解析，而非再加局部子句。同一保守遮盖也适用于带内层引号的转义授权值：`{\u0022message\u0022:\u0022authorization: OAuth fixture\u0022,\u0022status\u0022:409}` 与 `msg=\\"authorization: OAuth fixture\\" status=409` 会连同后续兄弟 `status` 一并脱敏，而等价的普通双引号 JSON 形态仍保留 `,"status":409`。第五轮类别：CLI 参数（`--password value`、`--token value`）脱敏其后取值，转义引号形态（`--password \"v\"`、`\'v\'`、`\u0022v\u0022` 及多反斜杠）同样保留开闭引号、仅替换引号内内容，未闭合时脱敏至行尾，字面或转义空白分隔（`--password\tv`、标志前转义换行）同样生效；普通键值通道接受 `\:`/`\=`/`\u003a`/`\u003d` 转义分隔符与混合普通/转义引号拼写（`{"password"\u003a"…"}`、`{"password\":"…"}`）；`[REDACTED]` 标记后紧贴 token 或非字段 prose（`password=[REDACTED]S…`、`client_secret=[REDACTED] long secret value`）按 fail-closed 处理，同时保留后续 `key=`/头字段可读；Cookie 对链跳过空 `;` 属性（`Cookie: a=1;;b=2`）；带引号 authorization JSON 键不再截短未知 scheme 值跨度，转义 scheme 槽位允许带尾随空格的多反斜杠转义空白，字面反斜杠 `Bearer\\t "…"` fixture 也会脱敏；已知 scheme 后经转义空白加字面空格分隔的未加引号凭据（`Bearer\t SECRET`）也会脱敏至字段/行边界。未闭合 PEM 块内出现形似记录头的行仍会输出该记录头，但后续续行保持 PEM 脱敏直至真正 `END`；每条日志行对连续闭括号串终点及其归一化尾部结果按串内每个位置记忆一次，因此长 `}`/`]`/`)` 串后接长无效键尾部也保持线性。以 JSON argv 数组（`["--token","v"]`）、括号参数转储（`args=(--token v)`）或短标志（`-t v`）记录的 CLI 凭据不在行级 CLI 通道覆盖范围内，仍需 writer 侧遮盖或按渲染 argv 解析。路径中含 `@` 的良性转义斜杠 URL（`https:\/\/api.example.com\/v1\/users\/alice@example.com`）会被保守地按 userinfo 解析并脱敏至最后一个 `@`（`https:\/\/[REDACTED]@example.com`），这是可能丢弃路径文本但绝不泄露凭据的 fail-closed 放宽。

### 5. SDK 契约

- 新建 `packages/sdk-typescript/src/daemon/logs-types.ts`，定义 `DaemonLogLevelFilter`、`DaemonLogEntryLevel`、`DaemonLogsUnavailableReason`、`DaemonLogEntry`、`DaemonLogsQuery` 与 `DaemonLogsResponse`，并从 `@qwen-code/sdk/daemon`、`@qwen-code/sdk` 和 `@qwen-code/web-shell/daemon-react-sdk` 统一再导出。
- 在 `DaemonClient` 新增 `getDaemonLogs(query?, signal?)`，通过 `daemonLogsQuerySuffix(query)` 经 REST 通道请求 `GET /daemon/logs`。

### 6. Web Shell 界面与优雅降级

- `DaemonLogsViewerCard` 挂载于 `data-daemon-section="logs"` 内 `LogsAndStartupCard` 下方，且位于 `fullReport?.full` 门控之外，确保 `detail=full` 超时或失败时依然能在线查看日志。
- **默认折叠、零常驻轮询**：仅在用户点击「查看最近日志」展开后才发请求；收起或卸载时中止在途请求。
- **工具栏交互**：窄屏单行横向可滚的级别芯片（`All` / `INFO` / `WARN` / `ERROR`）、防抖且支持回车提交的关键词搜索框（带清空按钮）、手动「刷新」按钮，以及「复制当前日志」按钮（复用 `writeClipboardText` + `useCopiedFlash`）；请求在途或当前可见条目与当前筛选不一致时禁用复制，避免筛选切换期间复制到旧级别的日志。
- **并发与竞态守卫**：每次新请求先 `abort()` 前一个 `AbortController` 并递增请求序号，防止旧响应覆盖新筛选结果。
- **优雅降级**：
  - 老版本 Daemon 返回 `404`、客户端缺失该方法，或执行沙箱以 `code: unsupported_operation` 返回 `400` 拒绝 → 展示升级/本地查看提示（不崩溃、不无限重试）；沙箱允许列表同时放行需鉴权的 `GET /daemon/logs` 路由本身。
  - `403 logs_connection_unsupported`，或配置运行时令牌后由全局认证中间件返回的 `401` → 提示需主 Daemon 连接与运行时凭据。
  - `403 log_path_rejected` → 提示日志路径安全校验未通过。
  - `200 { available: false, reason: 'stderr_only' | 'log_unavailable' }` → 清晰展示对应状态说明。
- **样式与多语言**：独立 CSS Module 全部采用 `--web-shell-text-*` 字号缩放 token（零裸 `px` 字号），日志等宽视口独立横纵滚动（`max-height: 360px`），在 `390px` 移动端无外层横向溢出。视口为可聚焦的 `role="region"` 并带本地化可访问名称（`daemon.logsViewer.viewportLabel`），日志行保留 `role="list"`，芯片/视口焦点环内嵌避免被芯片条带裁切，按钮与芯片在 `@media (pointer: coarse)` 下提升至 `44px` 触控目标；日志区背景使用已定义的 `--code-block-bg` token。文案独立存放于 `daemon-logs-messages.ts`（覆盖 `en` / `zh-CN` / `zh-TW` / `ru` / `ar` / `ja` 6 套语言），并在 `vite.lib.config.ts` 注册 transcript stub。

## 验证计划与验收标准

- 后端单测（`packages/serve/src/routes/daemon-logs.test.ts`）：主连接与凭据 `403`、参数校验 `400`、`stderr-only`/缺失文件 `200`、软链与目录 `403`、`512 KiB` UTF-8 尾读截断、多行堆栈解析、级别与字面搜索、凭据脱敏正负断言/防侧信道/线性耗时断言。
- SDK 单测（`packages/sdk-typescript/test/unit/DaemonClient.logs.test.ts`）：REST 通道、参数编码、`AbortSignal` 与 HTTP 错误码透传。
- Web Shell 单测（`DaemonLogsViewerCard.test.tsx`、`daemon-logs-contracts.test.ts`、`raw-px-font-size-ratchet.test.ts`）：默认折叠零请求、展开/过滤/中止竞态、复制日志、404/403/`stderr-only` 降级、非英语 locale 渲染、6 语言与 transcript stub 一致性、零裸 `px` 字号违规。
- 全仓构建、typecheck、Prettier、Oxlint/ESLint，以及隔离真实 `qwen serve` + Chromium 桌面/移动（`390px`）端到端验证。
