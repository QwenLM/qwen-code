# D12b · 独立托管 Git 引用工作器

[English](managed-git-d12b-refs.md) | [简体中文](managed-git-d12b-refs.zh-CN.md)

## 范围

基线尚无独立引用预演能力。仅迁移 `packages/serve/src/managed-git/refs/` 下的工作器和测试。依赖 Node 以及宿主 `PATH`（Windows 另加 `SYSTEMROOT`）下的 Git，不依赖 D12a。子进程环境剔除凭据与 Git 配置，与同级 `changes.ts` 保持一致。不注册启动入口，不开放生产写入，不访问网络，不改变授权。后续调用方必须校验检出身份、隔离并发写入并监督执行直至确认退出。

## 条件与证据

`run` 读取本地分支、占用、分叉计数及脱敏的远端信息（已知上游的分支分叉计数按 32 个一组的并发 `rev-list` 批次计算，使 1,000 个分支的快照远低于 15 秒期限）。每次变更绑定 `expectedHead` 与 `refsVersion`，涵盖标签等其他非分支引用、工作树和配置原始字节。非法请求返回 400，状态不可用或过期返回 409，并用 `createDebugLogger` 记录底层失败原因。请求必须是普通原型或 null 原型的对象，且只能包含预期的自有可枚举数据属性。读取字段前拒绝代理对象和访问器属性，返回 400。工作器在首次异步操作前复制已校验的请求，调用方复用请求对象不会改变已提交的操作。分支名限定为安全 refname 字符集，并前置到 `validate` 检查 Git refname 语法规则，无论预演阶段或版本是否过期均统一返回 400。

`plan` 支持 `createBranch`、`addRemote`、`setRemote` 和 `removeRemote`。`prepare` 仅预测排序后引用摘要或配置摘要的变化，并要求 HEAD 处于附加分支。`actual` 在原版本已过期或 HEAD 已 detach 后仍独立观察 HEAD、符号分支（`symbolicRef` 哈希自 `symbolic-ref --quiet HEAD`，detached 时为 `HEAD`，同名标签不会干扰分支识别）、索引、空的选中文件集、引用和配置。`prepare` 和 `actual` 用于计算证据的引用列表上限为 1 MiB。当引用证据列表超过该上限时，`prepare` 和直接执行的 `run` 都会在写入前拒绝所有支持预演的变更操作（`createBranch` 检查预测后的列表）；只读 `refs` 在 64 MiB 缓冲列表上限内仍正常可用。流式读取索引和文件树。需要缓冲的 Git 命令输出上限为 64 MiB，配置文件上限仍为 1 MiB。证据比对不等于事务：若非合作进程恰在写入瞬间并发改动 HEAD、引用或工作树，已提交写入可能被报为 409 或随后出现漂移，调用方必须隔离并发写入，不能把 409 当作无副作用的证明。

`run` 的写操作（`createBranch`、`switchBranch` 和远端写入）也要求附加分支检出，detached HEAD 返回 409。本地切换不属于预演契约，拒绝已暂存或未暂存的跟踪文件改动、未合并项及非忽略未跟踪文件。无害的忽略文件（如 `node_modules` 或 `.env`）可以保留，而 `git switch --no-overwrite-ignore` 会拒绝覆盖目标树中的同名忽略文件。在 macOS 和 Windows 上，创建分支还会拒绝磁盘上大小写不一致的同名父目录或松散条目（例如已有 `Feature` 目录时拒绝 `feature/two`，避免实际产生 `refs/heads/Feature/two`），大小写一致的兄弟分支正常放行。

## 决策与约束

- 创建分支要求 files 存储。复检后扫描共享引用以及主工作树和每个关联工作树的松散引用。由所属工作树分别枚举 `refs/worktree/`、`refs/bisect/` 和 `refs/rewritten/`，拒绝未枚举的松散文件，包括可能因创建分支而生效的悬空符号引用。也检查 `refs/worktree` 等裸根文件。保留工作树未出生分支的占用，仅在目标不存在时从 HEAD 创建，不切换、不解引用。
- 编辑配置私有副本，精确核对配置项，仅持有自己的 `config.lock` 且原始字节不变时发布。接受远端 `url`/`fetch` 键（允许多值 `fetch` refspec 并原样保留；每个 `remote.<name>.url` 必须唯一）以及 `tagopt`、`prune` 等常见的单段 `remote.<name>.<key>` 配置和收窄的单分支 fetch refspec（包括浅单分支克隆），`setRemote` 原样保留这些键。候选副本通过排序后 `key\nvalue` 条目多重集精确相等来核对。`company.com` 这类含点远端名可在 `refs` 中读取；远端写操作仅接受严格的 `remoteName`（不含点），否则返回 400。`removeRemote` 仅删除指定名称的子节（删除 `origin` 不影响含点前缀兄弟 `origin.dev`），拒绝存在依赖分支、`branch.*.remote`/`pushremote`/`remote.pushdefault` 引用、被配置的 fetch 目标映射命中的跟踪引用（无法求值的映射也返回 409），或 `refs/remotes/<name>` 下残留的松散文件/符号链接（如悬空的 `HEAD` 符号引用，无论 `for-each-ref` 是否列出）。支持顶层 `remote.pushDefault` 配置。拒绝无变化的替换。写入仅接受通过校验的 GitHub HTTPS URL，绝不连接远端。子进程通过宿主 `PATH`（Windows 加 `SYSTEMROOT`）解析 Git，列入 `process-env-guard` 白名单并设置 `windowsHide`。
- 所有操作均拒绝配置包含指令和 `extensions.worktreeConfig`，因为工作器只读取共享仓库配置并记录其摘要，无法核实其他文件中的远端设置。重复的 `remote.<name>.url` 或格式错误的 `remote.*` 子节也会被拒绝。只读查询允许本地 `filter.*`、`credential.*`、`submodule.*`、URL 重写和忽略文件路径等设置，写入仍拒绝这些设置。

## 验收

四种操作均使用全新临时 Git 仓库。预演不得修改仓库；实测应符合预测，HEAD 和检出保持不变。验证过期输入、占用、符号引用（含 linked worktree 私有命名空间）、他人锁、原型或信封构造绕过及并发字节变更不会破坏无关状态。测试在 macOS 与 Linux（含 `--network none` 容器）上运行。生产接线和不确定结果的恢复另行处理。
