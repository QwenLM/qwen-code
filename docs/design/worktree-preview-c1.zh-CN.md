# Worktree 存储预览（C1）

[English](worktree-preview-c1.md) | [简体中文](worktree-preview-c1.zh-CN.md)

## 缺口与边界

Daemon 清单全局统计产物逻辑字节；cleanup dry-run 汇总过期 agent 整棵检出。两者均无法解释单个检出。保持两个 API 和删除策略不变。不增加 SDK、UI、调度、缓存或删除。

## 提案

`GET /workspaces/:workspace/git/worktrees/storage-preview?name=…` 只观察所选可信运行时 Git 工作树受限根下的一个直接子目录。复用工作区 Git 路由的代次守卫、环境、登记和在线保护。分别统计匹配的活跃、归档和已移除 sidecar，独立报告磁盘存在性。不得将 sidecar 路径作为文件系统扫描目标。目录缺失、未登记或证据不可用均不能认定为干净检出。

复用 `daemon-storage-inventory.ts` 遍历及产物名称。查询限制为 100,000 项、深度 8、协作式 3 秒期限；在途 I/O 与 Git 探测受各自超时约束，目录遍历和流式索引扫描在断连时停止。完整扫描报告以可用分配量为上限的文件占用，跳过符号链接及多硬链接文件；非空文件的分配计数不可用（为 0）时，以逻辑大小作为上界估算，而不是报告 0。出错、嵌套仓库、跨设备或证据不全时不给估算。仅对无保护信号的干净检出给出 `reviewBytes`，限 `node_modules` 和 `dist`。这不是删除建议或释放空间保证，快照、压缩、并发变化及保留策略均不在观测范围内。

`history` 仅统计所选工作区记录。仓库下另有登记工作区时阻止估算，不披露兄弟路径。存在已跟踪产物时整项不给估算。`bytes` 和 `reviewBytes` 在证据不足时使用 `null` 而非零。`directory` 区分 `present`、`missing` 和 `unknown`；`dirty` 可为空。这些是观测结果，不是保留策略的资格判定。

以所选工作区而非外层 Git 仓库为根。默认前缀解析后必须仍在该工作区内，不允许目标本身是链接，也不允许自定义根经过符号链接。无效设置返回 `400 invalid_worktree_root`。Windows Git 路径匹配仅统一分隔符，不折叠大小写，不将 POSIX 反斜杠视为分隔符。

若配置根和默认根指向同一目录，匹配历史时接受两种路径写法，且必须恰好匹配一条 Git 登记记录才能估算。流式读取的 Git 索引项计入扫描预算。若产物目录本身、上级或下级目录是 Git 子模块（gitlink），父仓库无法报告子模块中的文件，因此不给估算。

每次观测都返回 `reasons`。`active-binding` 和 `shared` 描述历史；仅在已移除路径再次出现目录时报告 `reused-path`。`in-use`、`registered-workspace`、`shared-root`、`locked`（含临时锁）、`dirty`、`operation-in-progress`、`nested-repository`（含管理目录残留的 `modules` 路径）、`tracked-artifacts` 和 `unknown` 也会阻止估算。隐藏索引位（assume-unchanged 或 skip-worktree）及不可读的索引输出会将检出视为未知。历史路径比较遵循平台路径同一性（Windows/macOS 折叠大小写，仅 macOS 归一化 Unicode 组合形式），但绝不将 sidecar 路径作为文件系统目标。目录缺失时只返回历史相关原因。空列表不代表允许删除。分离提交的可达性和强制删除决策属于删除检查，不属于检出目录的产物计量。

## 验收与开放问题

用临时仓库验证真实关联检出、仅有历史、脏、共享、在用保护、未知、预算耗尽、非法名称和工作区隔离。普通列表不得触发测量。无待定发布决策；更广的存储扫描另行处理。
