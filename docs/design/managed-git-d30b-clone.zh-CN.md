# D30b-2：可选托管 Clone

[English](managed-git-d30b-clone.md) | [简体中文](managed-git-d30b-clone.zh-CN.md)

## 边界

仅通过[本地装配](managed-git-d30b-local-wiring.zh-CN.md)的作业接口接入 [D31](managed-git-d31.zh-CN.md)。两类功能互不依赖。不新增路由、凭据、表结构、会话授权或检出操作。仅允许匿名公开 GitHub HTTPS 克隆到新预留目录。

## 准入与执行

要求独占 Linux `local-process`、Broker 的 `cgroup-root`、与之分离的 Git 专用 `git-cgroup-root`、只读 `private-rootfs` 和专用创建根。在 `provider-options` 精确指定 `git-clone-tenant`、`git-clone-actor`、`git-clone-version`（打包 Worker 版本）、`git-clone-relay`（绝对 Unix 套接字路径）、`git-clone-relay-id`（十进制设备号:inode）、`git-clone-sha256`（64 位小写十六进制）及 `git-clone-max-bytes`（1–18 位十进制正数，无前导零）。

可信部署 Bean 须分别确认调用者在仅通 `github.com:443` 的指定中继上仍有授权，以及该物理根强制执行硬限额。无默认实现。套接字身份和剩余空间不足为证。即使在发布事务内，检查也须本地且有时限。启动装配时若可信检查未通过，本进程内 Clone 保持关闭，恢复后须重启服务。轮询间持续强制执行，变更部署前撤销旧授权。在准入、扫描、认领、取消轮询及发布时复查。撤权请求取消，不证明退出。

cgroup shell 在 exec 前消费 `start\n`。Worker 在 stderr 发出 `workspaceGitClone:1\n` 后读取 JSON，不读取第二道门。作业执行和 Journal 验证共用同一通道。禁止替用本地检出证明，未证实退出或 HEAD 不符不得发布。

## 验收（待执行）

覆盖两类均未开、任一单开和双开。证明缺失、过期或异常时拒绝；执行中撤权不得发布。用合成 TLS 检查隔离 Linux 启动与 MySQL 恢复，不连接公网。无可信部署 Bean 时 Clone 保持关闭。
