# Inbox GitHub PR 入口

[English](inbox-pr-ingress.md) | [简体中文](inbox-pr-ingress.zh-CN.md)

## 问题与范围

Wave 1 定义了 Inbox GitHub PR 任务契约，但还没有可信的观测入口。本层补充经过鉴权的投递解析、基于权威 PR 状态的对账以及一个未挂载的路由；不接入 daemon 或 server，不启动自动任务，也不依赖后续的调度、Docker 或 UI 切片。合并按终态处理，映射为 Wave 1 的 `pr_closed` 观测类型。

## 入口边界

- `registerInboxGitHubPrRoutes` 注册 `POST /inbox/github/webhooks/pull_request`，并自行安装 `express.raw` 解析器。该路径位于通用 `/channels/:channelName/webhooks/:source` 通配路由之外，必须挂载在全应用 JSON 解析器和 daemon 的应用级 bearer 鉴权闸门之前；延迟启动闸门也必须扩展以豁免该路径，否则 GitHub 不带 Authorization 的投递会被 401 或延迟启动期间被丢弃。
- 要求密钥非空白。仅接受不超过 1 MiB 的未压缩 `application/json`（`inflate: false` 拒绝 gzip、deflate 和 br）。先对原始请求字节做 `X-Hub-Signature-256` 的 HMAC-SHA256 常量时间校验，再检查事件头或解析 JSON。
- 缺少或错误签名返回 401，不支持的内容类型返回 415，超限请求体返回 413，畸形 JSON 或非法载荷返回 400。仓库不在白名单返回 403；观察器拒绝时返回 503，且不记住失败的投递，因此同一 ID 可以重试。错误响应不暴露密钥或异常文本。可选的注入 `daemonLog` 会为每个非 2xx 结果记录一行不含敏感信息的警告，只包含状态码、规范化后的投递 UUID（非法或超长时为 `<invalid>`）与分类；绝不记录请求体、签名或异常文本。
- 已通过鉴权的非 `pull_request` 事件，以及 `synchronize`、`closed`、`reopened` 之外的 `pull_request` 动作，会被忽略并返回 202，不读取权威状态也不调用观察器。
- `classifyGitHubPrWebhook` 校验投递 UUID、动作、顶层与 base 仓库一致性、PR 编号、SHA-1 或 SHA-256 对象 ID（40 或 64 位十六进制）以及 `closed`/`reopened`/`merged` 一致性规则。企业版 `html_url` 按 URL 解析：仓库身份会去掉端口和开头的 `www.`，但拒绝 userinfo、查询参数和片段。只投影 `kind`、`deliveryId`、`repository`、`prNumber` 和 `headSha`；发送方提供的 workspace、model 和 task 字段会被剥离。`synchronize` 映射为 `pr_push`，`closed`/merged 映射为 `pr_closed`，`reopened` 映射为 `pr_reopened`。

## 对账与决策

- `createGitHubPrReconciler({ repositories, read, observe })` 校验并归一化白名单条目与轮询主机（包括剥离开头的 `www.`），拒绝重复或歧义的键。`poll` 忽略畸形或不在白名单的身份；`webhook` 对白名单外仓库返回 false。
- 每次轮询和已接纳的 webhook 候选都会读取权威的 `{ state: open | closed | merged, headSha }` 快照。不可用或畸形的快照按 fail-closed 处理，不接纳事件，之后仍可重试。
- 两个缓存最多各保留 4096 项；权威读取会刷新对应 PR 条目的最近使用顺序，同时保持上界不变。投递缓存合并并发或重复的投递 ID，并移除失败的投递；投递 ID 不在签名范围内，不构成持久防重放。每个 PR 条目记录按顺序排列的进行中接纳以及序号最高的成功接纳，抑制状态与 SHA 均未变化的观测，但重开后的推送除外，即使 SHA 相同也会重新接纳。观测失败时只移除自身的进行中接纳，并回退到剩余进行中或成功接纳中序号最高者，使重试保留关闭/重开上下文；已被淘汰条目的迟来结果不会复活旧状态。两个缓存都只在内存中，重启后失效；持久防重放由下游负责。
- 读取序号为较早读取的迟到结果设置围栏。被拒的过期 webhook 候选（关闭事件读到开放状态，或 SHA 不匹配）不能接纳自身快照，也不能覆盖已接纳的较新关闭或 head；匹配的推送不会被吞掉。关闭或合并无需排队等待未完成的推送接纳或其他读取。
- 关闭或合并状态发出 `pr_closed`。一旦关闭或合并状态已成功接纳，后续非开放快照不会再发出重复的 `pr_closed`，包括已关闭 PR 的 head 变动；关闭到合并的转换会静默记录为终态，不再发出观测。若关闭观测仍挂起时即观测到 merged，则仍会接纳该 merged 观察，以免关闭失败丢失终态。关闭之后，轮询发现的重开或显式 `reopened` webhook 发出 `pr_reopened`，包括 SHA 相同的情况。显式重开后紧接同 SHA 推送发出 `pr_push`。一旦接纳合并状态，后续快照不会再发出推送或重开事件。过期的开放 webhook 候选会被忽略。轮询观测使用 `poll:<uuid>` 投递 ID。

## 风险与限制

- 使用新投递 ID 重放签名请求体会再次触发权威读取，但在状态与 SHA 未变化时不会重复接纳。本层不含限流；1 MiB 请求体上限和密钥校验约束入口。
- 重启会清空两个缓存，因此在后续层提供持久去重之前，重放的投递可能再次触发读取和观测。
- 观测契约无法区分合并与关闭。本层不提供合并或持久化专用回调。
- 路由保持未挂载且不生效；后续接线层必须在 bearer 鉴权闸门和 JSON 解析器之前挂载该路由，并扩展延迟启动路径过滤器；在此之前，延迟启动窗口内到达的投递无法进入该路由。

## 未决问题

本层没有阻塞性未决问题。持久投递重放、daemon 接线以及任何合并专用观测契约或回调，仍由负责持久化和调度的后续层决定。

## 验证与验收标准

- 在 `packages/serve` 运行 `npm test -- src/routes/inbox-github-pr.test.ts src/inbox/github-pr-reconcile.test.ts src/inbox/events.github-pr.test.ts`：验证原始字节验签、非法投递/畸形请求体/超限及真实压缩体拒绝、无敏感信息的拒绝日志、已鉴权无操作事件返回 202、企业版端口/`www.` 归一化与查询/片段拒绝、SHA-1 与 SHA-256 head SHA、字段投影、503 后重试、与渠道 webhook 在 JSON 解析前共存、活跃 PR 的 LRU 保留、关闭后 head 变动抑制，以及并发、过期、关闭、重开和同 SHA 事件对账。
- 运行 `npm run typecheck`、`npm run build`，并对改动文件执行仓库 lint/format 检查。
- 验收标准：鉴权先于解析；被拒或被忽略的请求不读取状态；只有五个观测字段逃逸；过期或乱序读取不能覆盖较新的权威状态；关闭、合并与重开语义成立；不引入 daemon 接线、自动任务或未来切片依赖。
