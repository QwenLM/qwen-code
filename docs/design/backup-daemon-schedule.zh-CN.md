# 本地守护进程定时目录与 OSS 备份

[English](backup-daemon-schedule.md) | [简体中文](backup-daemon-schedule.zh-CN.md)

## 问题与范围

本地调度原本只支持目录。混合调度复用 #22559 的 OSS 适配器、#22560 的加密快照引擎以及 #22594（`db318759ee`）合入的采集器与恢复路径规则。不包含仓库初始化、删除、HTTP 管理、界面、宿主注入任务或 Managed 数据库采集。

## 私有启动配置

仅显式指定 `qwen serve --backup-config /private/schedule.json` 才在无沙箱、绑定本机回环的守护进程上启用调度。本地 `--managed` 双模式转交参数，但保护其数据目录。自动更新不透传路径，需携带参数手动重启。示例：

```json
{
  "targets": [
    {
      "type": "directory",
      "id": "disk",
      "name": "Disk",
      "intervalMinutes": 60,
      "directory": "/mnt/backup",
      "repositoryId": "0123456789abcdef0123456789abcdef",
      "keyFile": "/private/key",
      "includeSessions": false
    }
  ]
}
```

使用规范绝对路径。配置与 32 字节原始密钥必须是当前用户独占、无链接的普通文件，位于启动工作区、数据根和仓库之外。依赖 POSIX `geteuid`。启动时只读一次严格 JSON（最多 64 KiB），结构无效则拒绝启动。重复 ID 和调度元数据无效的目标会跳过并告警。ID 会写入日志，请勿使用敏感信息。

启动时按从 1 开始的序号和固定原因提示跳过的调度，不输出被拒绝的值。读取配置、密钥或 STS 凭据时，祖先目录须归当前用户或 root 所有，组或其他用户可写时须有 sticky 位。核对打开前后的文件身份。错误原因仅保留固定诊断类别。

## OSS 目标

在数组中追加目标，使用独立 `id`、`type: "oss"` 和相同的公共字段。将 `directory` 换成 `region`（如 `cn-hangzhou`）、`bucket`、`prefix` 和 `credentialsFile`。启动时要求 CLI 可寻址的 `oss://bucket/prefix`：前缀须为 1–906 个 ASCII 字节，以 `/` 分隔，每段非空且匹配 `[a-zA-Z0-9_-][a-zA-Z0-9_.-]*`。这样在对象名 1,023 字节的限制内可为最长块后缀预留 117 字节。使用独立私有 JSON 文件，路径和权限规则与 `keyFile` 相同，包含非空字符串 `accessKeyId`、`accessKeySecret` 和 `securityToken`。外部负责轮换，每轮重新读取。拒绝内联凭据和 `endpoint`，仅使用 `https://<bucket>.oss-<region>.aliyuncs.com`，禁止重定向。

使用从未启用版本控制且配置稳定的私有桶，STS 授权范围须受限，包含 GetBucketVersioning，不含删除权限。适配器每次 PUT 均检查版本控制并禁止覆盖。断网模拟 OSS，验证轮换、取消、告警脱敏和目录独立运行。元数据缺失、密钥错误、启用版本控制或来源异常减少时不得发布快照。

## 生命周期与限制

运行时就绪后等待一个周期再首次执行。各目标跳过重叠触发，独立重试。每次重读密钥并认证已初始化的仓库，再流式采集普通来源和可选会话，启用异常减少保护。日志仅记录校验过的 ID 与固定失败类别。停机时停表，1 秒后请求取消，2 秒后停止等待。阻塞的 I/O 仍可能继续。

## 验收与后续

用隔离夹具验证默认关闭与回环限制、私有文件拒绝、错误密钥替换拒绝（仓库初始化后恢复密钥不可轮换）、快照恢复、异常减少告警和有界停机。启动时读取全局 `context.fileName`，忽略非字符串与空白项。若无剩余项，默认使用 `QWEN.md` 和 `AGENTS.md`。接受 Markdown 裸文件名（`.md` 不区分大小写，不限 16 项）。只要有一个不支持的名称，就在调度前拒绝，避免发布不完整快照。验证首分钟内无快照，首次触发后可按配置的名称恢复。

## 来源和路径校验

启动时以主会话运行基准目录解析运行根和会话根（与守护进程会话的 `QWEN_RUNTIME_DIR` 一致），记忆相对路径以主工作区为基准。活动来源根（`qwenHome`、`memoryRoot` 及启用会话时的 `sessionRoot`）必须在启动时存在且为规范目录；可选根经最近存在的祖先规范化。私有文件须避开所有启动工作区、Conversations 根与 OpenAI 日志目录。`memories` 的物理目标也不得放置私有文件或与仓库重叠，每次任务重新校验链接。用第二工作区与链接记忆目录验证：恢复隐藏的 Markdown 文件，跳过内部链接与顶层归档。会话仍需显式启用，由 PR4 采集器过滤 Managed 会话。
