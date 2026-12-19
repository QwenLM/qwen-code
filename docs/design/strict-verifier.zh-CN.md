# Watch and Fix：Strict 验证器

[English](strict-verifier.md) | [简体中文](strict-verifier.zh-CN.md)

## 缺口与范围

S5–S7 要等待修复，仅凭评审即可判定 clean。本片只改后置审计流水线、验证器和测试。driver、持久化存储、路由、SDK 和 UI 另行集成。

## 决策

审计已启用且 `strict: true` 时，主动观察首个及每个符合条件的新 HEAD。按 PR 和 HEAD 去重，不能复用普通 clean。保留活跃问题、等待修复、并发、取消和工作区检查。修复期间累计 `totalRounds`，不为满足最低轮数调高 `maxAuditRounds`。终态后新 HEAD 开始新周期。

要求连续至少两次独立盲审，再做对抗审计，最后执行 `real_verification`。只有可信 runner 绑定当前 PR 和 HEAD 的证据才能通过：本地真实场景与观察结果，A/B 和变异结果或各自省略的具体理由。`not_applicable` 必须说明作用范围，不能用权限不足代替。仅模型文本不能证明执行。内置 PLAN 桥报告受阻，不运行 PR 脚本或提权。注入的 runner 必须独立确保安全性和证据来源；文本校验不能证明实际执行。

## 验收与集成

与旧测试一起验证首个及新 HEAD、迟到回复、无效证据、人工升级、失败派发和预算耗尽。已验证失败沿既有修复路径派发，下个 HEAD 重新盲审。缺失、受阻或不确定的证据绝不判 clean。快照和持久化状态包含 `strict`、`realEnv` 和新阶段。第 3 阶段绕过 LLM 模型路由，同时保留前序盲审/对抗审计的模型元数据。守护进程操作者通过 `--strict-verifier` 指定检出目录之外的可信可执行文件（对 `qwen-code` 可安装 `scripts/strict-pr-verifier.mjs` 的仓外副本）；未指定时 PLAN 桥报告受阻。执行器仅传递不含机密的工具环境变量，并在取消或超时时终止整个验证器进程组。该程序接收一个 JSON 参数（含 `prKey`、`headSha`、`checkout` 及可选 `baseRefName`/`headRefName`），在标准输出返回一份限长 JSON 报告，须核验精确 HEAD 与工作树干净、执行真实构建/测试/运行态探针及零改树 A/B 与变异验证，并对敏感信息脱敏。
