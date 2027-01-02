# Managed 影子运行

[English](managed-dogfood.md) | [简体中文](managed-dogfood.zh-CN.md)

## 范围

D4.1 替代单次验证脚本，不替换 GitHub CI。在可信检出中使用 Node 22+、已认证的 `gh` 和运行中的本地 Managed 服务，设置 `QWEN_DOGFOOD_PORT`、`QWEN_SERVER_TOKEN`、`QWEN_DOGFOOD_NODE` 和 `QWEN_DOGFOOD_ROOT`。使用配对到该私有临时根目录的专用本机 `--no-shell` Worker。凭据和报告放在根目录之外。文件模式不等于只读，须使用没有高权限扩展的隔离测试环境。公开输入会提交给所配置的模型，消耗 Token。

## 执行

运行 `node scripts/managed-dogfood.mjs review 23214`、`node scripts/managed-dogfood.mjs triage 23324`（Issue 或 PR），或 `node scripts/managed-dogfood.mjs verify-pr 23214 <round-dir>`。宿主读取 QwenLM/qwen-code 元数据和 PR 差异，复核 Head，只放入数据和可信技能参考文件。验证要求轮次上下文匹配，仅复核已有报告和断言记录，不重新执行测试。静态评审不提供完整检出。不发布、不审批。

每轮注册全新会话隔离目录，绑定一个技能并提交一个回合。工具状态、用量和回复保存在启动时打印的私有临时目录。生成内容视为不可信。服务端撤回流式文本（`stream.reconciled`）时，之前收到的片段可能已失效，本轮按失败处理且不保存草稿。超时或中断时取消，确认会话关闭。网关注册和临时输入保留以便检查，由操作者在会话关闭后回收。不配对、不调度、不重试回合。仅会话创建响应不明确时，用同一幂等键重放一次。事件流限时十分钟。保存报告不代表清理成功，须确认退出码为零且输出 `Session closed`。

## 运行记录

D4.2 单独保存 `run.json`，失败时也记录。每个有效任务区分准备、回合和清理结果，关闭失败不抹去成功的执行结果。诊断只保留阶段、状态码和工具计数，不保存异常正文。`node scripts/managed-dogfood.mjs summary <output-dir> ...` 离线读取指定运行目录，无需凭据。失败工具按调用 ID 去重，工作区等待仅统计观察到的排队区间。缺失观测显示未知，不算零。可选 `QWEN_DOGFOOD_DATA` 指向本地 Managed 数据目录，用于统计单回合会话中主模型请求耗时之和，不等于墙钟时间。Token 合计仅使用已上报计数。

## 批量运行

D4.4 将临时三进程实验改为 `node scripts/managed-dogfood.mjs batch --workers A,B,C --roots /scratch/a,/scratch/b,/scratch/c --tasks review:23350,triage:23352,verify-pr:23214 --round-dir /path/to/round`。将 A/B/C 替换为实际节点 ID。按位置一一对应不同 Worker、各自已存在且互不嵌套的本地根目录和一个任务。路径不能含逗号。共享端口、令牌及可选遥测目录。仅在批次中有一项证据复核时提供 `--round-dir`。不自动选机或重试任务。

派发前校验完整映射。各任务独立执行，中断时取消并等待清理。打印批次目录，保存分任务输出及按输入顺序生成的 `summary.json`。任一任务执行或清理失败，批次返回非零退出码。证据文件不存在仅影响对应任务。这里只检查会话关闭，不证明物理租约退役。

## 验收

`scripts/tests/managed-dogfood.test.js` 覆盖错误输入、证据不匹配、事件流和收尾。用真实影子任务核对技能事件、文件读取、用量和会话关闭。待解决：工作区退役需要所有者生命周期 API。
