# Event Inbox：隔离式 PR 评审

[English](inbox-pr-docker.md) | [简体中文](inbox-pr-docker.zh-CN.md)

## 边界

仅靠 Flash 中继无法隔离不可信的 PR 文件。`packages/serve/src/inbox/github-pr-isolation.ts` 为每次评审租用独立私有 ACP 桥（初始化 60 秒）。在抓取前拒绝 `verify-pr` 和发布。调用方必须授权来源、镜像、CLI 包及 Flash 路由，并在接受结果前复核时效性。

## 执行

通过 `gh pr view` 固定开放 PR 的 head 和目标（`baseRefName`、`baseRefOid`）。抓取前以合成局部克隆探测 `GIT_NO_LAZY_FETCH` 能力；不支持或无法验证时失败关闭并报出发现的 git。在传输任何 pack 前，用 `git ls-remote` 查询来源的协议 v2 `fetch` 能力。仅当协议跟踪中明确声明 `filter` 时才继续抓取。能力缺失或无法读取时停止评审。按 32/128/512/2048 的深度以 1 MiB blob 过滤将两个引用原子抓取到临时裸仓，每轮核对两端提交；拒绝被过滤省略的变更 blob、任何报告尺寸超过过滤上限的 blob，以及总量超过快照上限的情形。要求唯一 merge-base，且其自身和祖先之外不得存在浅历史边界，否则拒绝。以该 `baseSha` 到 `headSha` 生成上限 4 MiB 的差异。按这两个端点和改动行校验报告，写入前复核开放状态、head 和目标，私有回执同时记录两个目标字段和 `patchSha256`（对写入 `review.diff` 的原始字节计算）。拒绝被 Git 判为二进制的差异。仅针对差异涉及的路径批量展开普通文件，并将单射转义后的树清单写入 `/trusted/tree.txt`；每个路径以 `ignoreBOM` 解码，使前导 BOM 被转义而非丢弃，从而保持不同名称彼此可区分，并阻止带 BOM 前缀的配置名伪装成被排除的名称。按原始字节排除项目与代理配置路径（`.qwen`、`.claude`、`.agents`、`.env`、`AGENTS.md`、`QWEN.md`、`.mcp.json`）。`github-pr-docker.ts` 向 Docker 客户端传递已按来源移除全部文件来源键的守护进程环境，并在非 root、禁用网络、使用临时家目录的容器中只读挂载快照、受信目录（差异和树清单）、CLI 和短路径 Unix 套接字。只开放 `read_file`、`grep_search` 和 `glob`，输出上限为 4096 tokens，关闭后续建议。仅宿主持有上游凭证。

## 验收

`end_turn` 不代表评审成功。调用方收集报告，必须等待宿主依据补丁及固定 SHA 校验。始终释放租约；预算拒绝会中断通道，并在清理后抛出注入的错误。用量保留在临时目录之外。执行器、报告格式、存储及发布不在范围内。

用本地 Git 引用运行相邻测试，将 `PR_DOCKER_TEST_IMAGE` 设为 `docker inspect --format '{{.Id}}'` 输出的完整 `sha256:<64 hex>` 镜像摘要（容器配置守卫只接受该摘要形式）。使用可信 CLI 包和模拟上游，核对真实差异与源码工具结果、请求限制、无尾请求、拒绝及清理。测试不证明模型质量。
