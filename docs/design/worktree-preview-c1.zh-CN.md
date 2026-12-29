# Worktree 存储预览（C1）

[English](worktree-preview-c1.md) | [简体中文](worktree-preview-c1.zh-CN.md)

## 缺口与边界

Daemon 清单全局统计产物逻辑字节；cleanup dry-run 汇总过期 agent 整棵检出。两者均无法解释单个检出。保持两个 API 和删除策略不变。不增加 SDK、UI、调度、缓存或删除。

## 提案

`GET /workspaces/:workspace/git/worktrees/storage-preview?name=…` 只观察所选可信运行时 Git 工作树受限根下的一个直接子目录。复用工作区 Git 路由的代次守卫、环境、登记和在线保护。分别统计匹配的活跃、归档和已移除 sidecar，独立报告磁盘存在性。不得将 sidecar 路径作为文件系统扫描目标。目录缺失、未登记或证据不可用均不能认定为干净检出。

复用 `daemon-storage-inventory.ts` 遍历及产物名称。查询限制为 100,000 项、深度 8、协作式 3 秒期限，另计在途 I/O 和 Git 超时；断连停止。完整扫描报告以分配量为上限的文件占用，跳过符号链接及多硬链接文件。出错、嵌套仓库、跨设备或证据不全时不给估算。仅对无保护信号的干净检出给出 `reviewBytes`，限 `node_modules` 和 `dist`。这不是删除建议或释放空间保证，快照、压缩、并发变化及保留策略均不在观测范围内。

`history` 仅统计所选工作区记录。仓库下另有登记工作区时阻止估算，不披露兄弟路径。存在已跟踪产物时整项不给估算。`bytes` 和 `reviewBytes` 在证据不足时使用 `null` 而非零。`directory` 区分 `present`、`missing` 和 `unknown`；`dirty` 可为空。这些是观测结果，不是保留策略的资格判定。

## 验收与开放问题

用临时仓库验证真实关联检出、仅有历史、脏、共享、在用保护、未知、预算耗尽、非法名称和工作区隔离。普通列表不得触发测量。无待定发布决策；更广的存储扫描另行处理。
