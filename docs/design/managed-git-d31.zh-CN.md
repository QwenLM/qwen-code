# D31：受监督的公开 GitHub Clone

[English](managed-git-d31.md) | [简体中文](managed-git-d31.zh-CN.md)

## 边界

`WorkspaceGitClone` 已创建私有目录并核验发布，但此前缺少执行器。`WorkspaceGitCloneJobs` 扫描获授权的排队任务；只有单一 clone-capable 副本拥有创建根时，SQL 认领才足以仲裁副本。工厂及 Bean 注册归 D30。不使用普通 probe、凭据、私库或回退。

## 限制

副本崩溃会留下没有见证的 `running`/`cancelling` 任务，须由运维对账。`failed` 与 `blocked` 任务的检出都会留在磁盘，容量需监控。每个副本用一个调度线程串行执行 clone，排队任务会等在一个慢任务之后；每个获授权的租户与操作者各运行一个实例。

## 执行

`LinuxGitCloneSupervisor` 在有容量硬上限的专用文件系统上绑定既有空目录和父目录身份。要求固定只读镜像、隔离网络、运维证明的 GitHub 专属出口及一次性 cgroup。`esbuild.config.js` 将 `packages/serve/src/managed-git/clone/worker.ts` 独立打包为 `dist/clone.mjs`。仅接受匿名 GitHub HTTPS。worker 用 `ls-remote --symref` 解析默认分支，只抓该分支，写入 `refs/remotes/origin/HEAD` 与单分支 `remote.origin.fetch`，并在检出前锁定抓取到的提交；仓库沙箱镜像的 Debian bookworm git 2.39 没有 `followRemoteHEAD`。该提交通过版本化回复的 `data.head` 返回。`WorkspaceGitCloneChannel` 在派发前绑定隔离域，仅在核实退出后向 Runner 返回预期 HEAD。进度不代表发布。停止未知则阻止复用。

## 验收与待落实依赖

本地合成 TLS 夹具须证明 HEAD 一致、取消、目标校验及拒绝重定向、认证和不安全树。git 输出上限为 8 MiB，超出的大树按失败关闭。Java 测试覆盖目标绑定、帧、调度与发布；部署证明与真实启动归 D30 和 D34。启用前 D30 须核验部署隔离、出口目的地和容量硬上限，接入 Clone 专属证明校验并在 Linux 验证；套接字身份本身不能证明路由。
