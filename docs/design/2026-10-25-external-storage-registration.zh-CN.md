# External Workspace 存储注册

[English](2026-10-25-external-storage-registration.md) | [简体中文](2026-10-25-external-storage-registration.zh-CN.md)

状态：已实现兼容性增量，验收等待 CI。对应
[issue #15512](https://github.com/QwenLM/qwen-code/issues/15512) 的 PR-A。

## 问题与范围

控制面需要先登记 provider 所有的存储，才能安全绑定未来的 external Workspace。
本地目录身份无法表达 provider 的持久存储：服务器无法检查远端文件系统，sandbox ID
也无法在 sandbox 更换后保持不变。

本增量只注册不可变元数据，不创建 Workspace、不启动 worker、不发远程请求、不选择
provisioner，也不授予执行权限。CLI admission、adapter、Kubernetes、退役与重新注册
均留给后续增量。现有 LOCAL/UNREGISTERED 行为保持不变。

## 契约与决策

Operator 提交 `ExternalStorageIdentity`（`providerId`、`physicalKey`、正数
`registrationRevision`）与 `StorageAlias`（`tenantWorkspaceId`、`aliasPath`、
`mountRoot`）。ID 使用 `[A-Za-z0-9._-]{1,128}`。路径必须绝对、非根目录、最多 2048
字符，由非空 `[A-Za-z0-9._-]+` 分量组成，并排除 `.` 与 `..`。这是可移植的词法
契约，不是文件系统证明；远端权限与目录存在性仍未验证。

`tenantWorkspaceId` 保留一个租户内 storage ID，不接管已有 alias、Workspace 或
Runtime binding。物理 owner key 对 provider 与 physicalKey 做 hash，不包含 revision，
使新 revision 无法绕过单租户 ownership。每个物理 owner 只对应一个不可变 alias。
External alias path 全局排他。冲突返回脱敏的 HTTP 409。

注册接口属于持久 Workspace 范围的 operator 控制面：
`POST /internal/managed-workspaces/v1/storage:register-external`。它要求显式 loopback
监听、本地与对端地址均为 loopback、现有 Broker bearer 凭据及 tenant header。
该凭据是 operator 全局凭据；Workspace grant 与 forwarded header 不授予访问权限。
输入上限为 16 KiB，拒绝重复或未知 JSON 字段，响应使用 no-store。

租户范围内的 `idempotencyKey` 使用 `[A-Za-z0-9._:-]{1,128}`，请求 digest 仅包含
registration。可选的可见 ASCII `requestId`（1–128 字符）只设置 HTTP 关联，不参与
幂等身份。同内容重试在重启后仍返回原 registration ID 与毫秒时间戳；同 key 改内容
返回 `idempotency_conflict`。新请求也不能修改已有 owner。

### 注册存储的 Runtime 放置范围

管理员可随外部存储别名登记可选的 `isolationClass`，取值为 `session` 或 `workspace`。
注册回执将该值计入幂等输入。省略时沿用当前 Broker 的放置配置。物理存储身份和
Worker boot 的 storage 描述仍使用原有字段。先升级同库所有注册服务与 Broker，再写第一条带
`isolationClass` 的注册。注册服务创建别名时会扫描已有记录。首次写入后的回退版本也须能读取该字段。

显式登记为 `workspace` 时，外部 Files 供应方及生命周期能力就绪后，列表才将该 Workspace 标记为可创建会话。
能力不可用时，属主仍可查看已登记的 Workspace。公开 API 和 WebShell 的创建入口都会规范化所选目录，
并在创建会话前拒绝父目录段。挂载根 `.` 及其下受校验的子目录均可使用；在 `workspace`
隔离的外部 Worker 上，`installContext` 会按需创建 `mountRoot` 下缺失的子目录，同时保持
严格的目录围栏与禁止符号链接穿越校验（见[共享外部工作区子目录设计](2026-12-21-external-workspace-shared-subdirectories.zh-CN.md)）。
Broker 以挂载根、Workspace 代次与能力摘要识别运行绑定，因此不同目录下的会话可以共用一台 Worker。
Worker 在安装会话上下文时从实际挂载验证目录。关闭会话仅释放自身的运行引用，其他会话可继续使用该 Worker。
退役已注册的存储绑定时，Broker 验证原 Worker 的身份并取得其停止回执。正在执行的文件操作必须完成并获确认，Worker 才能回证停止。
前台 Shell 使用会话级放置。每次获取运行绑定仍由供应方确认原挂载的实际存储身份。

宿主永久删除已登记 Workspace 的实例后，属主仍可读取会话历史。属主另行删除某个会话时，受信宿主可通过 Java 方法 `SessionLifecycleService.admitRetiredWorkspaceDelete` 提交原 Workspace ID、代次和存储围栏操作 ID。准入事务校验会话创建者、原围栏及所属代次持久的停写证据，并确认同一存储的其他运行绑定也已退役。随后沿用常规 DELETE 协调器收尾该会话的 journal 和资源、持久化操作回执。公开 HTTP 入口不接受宿主退役授权。

## 持久化与兼容性

在一个事务中写入现有 `ma_storage`、`ma_storage_owner` 与 `ma_request_receipt`。
唯一 schema 扩展是在 fresh V1 baseline 及共享 Java 契约中增加 `EXTERNAL_STORAGE`
receipt namespace。已有开发数据库需要重建；不提供升级或 repair 路径。

先获取现有 tenant placement lock，再获取共享 external-registration lock。后者使跨
租户 alias 检查串行化；元数据线性扫描是针对低频 operator 操作的明确取舍。Owner
保持 `mount_state=UNVERIFIED` 且无 holder。本地执行、恢复及 CSI 注册拒绝 EXTERNAL
alias；本地 Files 调用不会解释这些路径。

## 验证与后续工作

聚焦注册测试覆盖基于 SQL 的成功与重试、重启、身份漂移、租户及 alias 冲突、并发
注册、旧 alias 兼容性、执行拒绝、loopback/bearer admission 和脱敏错误。同一组用例
通过现有集成 profile 在 MySQL 上执行。路由 admission 与 capability 清单包含这个
operator 专用接口；CLI parity 清单明确将其排除在客户端能力之外。

本地验证仅运行新增测试、编译和 Checkstyle，共享 Java 预算为十分钟。真实 MySQL、
路由契约测试与完整 CI gate 仍是验收前置条件。未来激活必须先证明远端存储身份，
并安装 writer/generation fence，再开放工具；单纯注册永远不构成充分证明。
