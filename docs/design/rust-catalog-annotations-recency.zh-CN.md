# Rust Catalog 标注投影与 Recency 元数据

[English](rust-catalog-annotations-recency.md) | [简体中文](rust-catalog-annotations-recency.zh-CN.md)

## 状态

作为 S6 性能切片实现。验证结果记录在 PR 中；下述基线是活跃语料在某个时间点的测量值。

## 问题陈述

当首条用户 prompt 带有 `systemPayload.inputAnnotations` 时，原生 `scan-catalog` 会拒绝一个本来可读的转录。TypeScript 随后仅为得到相同的首条 prompt 标签，就通过旧流式读取器重开并解析该转录。在作者的活跃语料上，受影响的都是最大规模的活跃会话，把亚秒级原生扫描变成了数 GiB 的 TypeScript 回退工作量。

原生目录遍历还会发现 title sidecar，但目前不发现 recency sidecar。若 TypeScript 再查一次 recency sidecar，就重复了原生遍历本可避免的额外文件系统工作。

## 当前状态与实测基线

- catalog 专用标签策略在 `firstPromptLabelText`，不在 `projectUserTranscriptForDisplay`。它把 annotation 偏移解释为 JavaScript UTF-16 code unit，容忍畸形 annotation，过滤内置 composer 引用，选择引用标签并规范化空白，随后执行现有的 200 code point 列表截断。
- 改动前，带 annotations 的原生条目返回 `status: "fallback"`。因此 TypeScript 原生条目路径绕过了 `firstPromptLabelText`；只有重放的 JavaScript records 会到达该函数。
- 2026-12-11，用户早先的冻结测量为 10,084 个目录条目、2,009 个会话转录共 20.6 GiB、59 个 annotation 回退共 4.20 GiB。实现期间由于语料仍在活跃写入，新扫描观测到 10,164 个目录条目、2,024 个可扫描会话、70 个回退共 4.355 GiB。

## 目标

1. 消除 annotation 导致的原生回退，且不在 TypeScript 重开转录。
2. 与 JavaScript reader 生成完全一致的 catalog 行，包括畸形 annotations、Unicode、截断、标题、过滤、排序和既有失败行为。
3. 在同一次原生目录操作中读取合法 recency sidecar，并以新增可选字段 `recencyAt` 暴露。
4. 保持线上协议和 TypeScript 类型向后兼容，把 recency 补全策略留给独立的 S1 切片。

## 非目标

- 不修改转录展示部件投影或 `projectUserTranscriptForDisplay`。
- 不修改 `enrichRecencyTimes`、recency 写入、recency 排序或 recency 失效逻辑。
- 不修改 prune、hash、usage 扫描，也不涉及 S7/S8 切片。
- 不替换其他尚不支持转录形状所使用的现有流式 reader。

## 方案权衡

### 在 Rust 中重新实现 annotation 投影

不采用。完全等价需要复制 JavaScript UTF-16 偏移计算、畸形 annotation 容忍、内置 kind 过滤、标签优先级、空白规范化与 code point 截断。仅为少量 annotated 条目维护第二份实现，会形成长期 parity 负担。

### 返回投影输入并复用 TypeScript 权威实现

采用。Rust 继续执行有界原生解析，保留首条 prompt 的原始 `displayText`，仅在存在 annotations 时返回原始 `inputAnnotations` JSON。TypeScript 解析这个已有大小边界的字段，在内存调用 `firstPromptLabelText`，然后应用现有列表截断，不重开转录。无 annotations 的条目保持当前形状，也不增加投影工作。

这是对原生协议的增量扩展：旧 JavaScript consumer 仍看到既有字段，新 consumer 使用可选 annotation 字段。`status: "ok"` 表示既有原生转录解析已经成功；annotation 的显示语义仍由 TypeScript 权威实现负责。

## 分层设计

### 原生 catalog

- 仅移除 annotation 触发的整体 `Err(())`；全空白 annotated prompt（可能投影为空串并继续读取后续用户记录或 title sidecar）、`inputAnnotations` 中含原始非法 UTF-8 字节、既有超 64 KiB 初始窗口单条记录、annotated 头部超出 64 KiB 序列化字节预算（`MAX_ANNOTATED_PROMPT_BYTES`），或按候选顺序计算时抵达 16 MiB 序列化目录预算（`MAX_TOTAL_ANNOTATED_BYTES`）的条目，保留有意的逐条回退。
- 在 catalog 条目中携带合法 UTF-8 的原始 annotations，不在 Rust 实现其显示语义。
- 在现有 `read_dir` 中按 session ID 记录 recency sidecar 候选。在现有原生 worker 中用 `open_regular_nofollow` 打开已发现的 sidecar，要求是不超过 4096 字节的常规文件，按数值 `version === 1` 校验并用迭代式 JSON 跳过器解析（支持 4096 字节内任意合法嵌套以及 `turnId`/未知键中的孤立代理，对齐 `JSON.parse`），并且只接受可原样 round-trip 的 24 字符规范 ECMAScript UTC ISO 时间戳（`0000`–`9999`，含闰年 `0000-02-29`）。非法、超大、软链、缺失或不可读的 sidecar 都省略 `recencyAt`，不让整个转录条目失败。

### TypeScript 原生适配层

- 把原始 annotation JSON 解码为 `unknown[]`，且仅在原生 catalog-entry 类型上暴露。
- 提供纯投影包装：annotated 条目调用 `firstPromptLabelText`，普通 prompt 原样返回，避免继续增加受行数棘轮约束的列表服务。
- 在既有 catalog 元数据旁暴露可选 `recencyAt`。

### 会话列表投影

- 使用原生适配层的 prompt 投影，再应用现有列表截断；无 annotations 的条目维持当前 prompt 路径。
- 将已定义的 `recencyAt` 复制到 `SessionListItem`，未定义时省略该属性。
- 保持标题兜底、source 过滤、分页、cursor 排序、重试和瞬时 I/O 处理不变。

## 兼容性与失败行为

新增原生输出字段和 `SessionListItem.recencyAt` 都是可选且增量的。在 S6 中，`SessionListItem.recencyAt` 有意仅由原生 catalog 路径填充（JavaScript 列表路径保持不变，留待 S1 消费）。Annotated 条目会使原生 stdout JSON 负载随 `displayText` 与 `inputAnnotations` 增长，且 `SessionListItem.prompt` 仍截断回 200 code point。每个 annotated 头部按 JSON 转义后的 `displayText` 加原始 `inputAnnotations` 字节计算，受 64 KiB 预算（`MAX_ANNOTATED_PROMPT_BYTES`）约束，整个目录的 annotated 携带总量受 16 MiB 预算（`MAX_TOTAL_ANNOTATED_BYTES`）约束。每个分块完成后按候选顺序应用预算，因此携带名称集合不取决于 worker 完成顺序或线程数。每个完整分块的候选数不少于活跃 worker 数且最多为 256，计费前待处理的 annotated 负载因此最多额外占 16 MiB。超出任一携带预算时只让该条回退。预算不包含其他字段：如果 stdout 总量超过 TypeScript 扫描器的 64 MiB `maxBuffer`（`MAX_SCAN_STDOUT_BYTES`），整个目录仍会退回 JavaScript。未能在初始 64 KiB 头窗内结束的单条记录保留既有回退行为。缺失或畸形 recency 元数据等价于当前没有 sidecar。合法 UTF-8 数组中可被现有 TypeScript helper 忽略的畸形 annotation 元素不再强迫转录回退；含非 UTF-8 字节的 annotations、全空白 annotated prompt 以及超出 64 KiB 初始窗口的记录保留既有回退行为。recency sidecar 打开或解析失败绝不使本来合法的 catalog 行失效。

## 验证计划

1. 运行 Rust 单测，覆盖 annotated prompt 携带、普通 prompt 不变、单条与聚合预算边界、JSON 转义膨胀负载、多次运行与不同线程数下确定的携带名称集合、合法 recency、畸形 JSON、错误版本、非规范时间戳、超大文件与软链拒绝。
2. 运行聚焦的 TypeScript 双轨测试，覆盖多个与畸形 annotations、内置引用、空标签、Unicode 与代理对、超过 200 code point 的输出，以及两种归档状态下的可选 recency 透传。
3. 按现有构建管线重编仓库要求的全部 vendored 原生二进制，并运行 committed-binary freshness 检查。
4. 运行 `cargo test`、聚焦 Vitest 套件、`npm run build`、`npm run typecheck`、格式化和 lint 检查。
5. 在活跃 20 GiB 级语料的冻结快照上比较原生与 JavaScript catalog 行。按 session ID 比较每个字段，排除在两臂之间文件身份发生变化的条目并报告数量，另行对照 sidecar 内容核验 `recencyAt`。记录改动前后的原生 fallback 数与冷/热墙钟耗时。

## 验收标准

- 不再整体因 `inputAnnotations` 发生原生 catalog 回退，真实语料上的 annotation 回退数降为零，无关回退原因保持原行为；annotated 头部默认原生携带，仅在超出单条或目录携带预算时让该条单独回退。
- 真实语料所有稳定行与 JavaScript 路径逐字段一致，包括 annotation 投影和截断后的 prompt。
- 合法 recency sidecar 产生规范的 `recencyAt`，不需要额外 TypeScript 文件系统查询；非法与软链 sidecar 被忽略。
- 既有测试与原生二进制 freshness 检查通过，且不修改 S1 或 S7/S8 文件。

## 未决问题

无。两个切片合入后，S1 可直接消费 `recencyAt`，无需再改此协议。
