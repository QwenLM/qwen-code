# CI 预算门禁：统计 `strategy.matrix` 展开腿数

[English](2026-12-27-ci-budget-matrix-legs.md) | [简体中文](2026-12-27-ci-budget-matrix-legs.zh-CN.md)

- 状态：已实现
- 日期：2026-12-27
- 范围：`.github/scripts/check-ci-budget.mjs`、`.github/scripts/check-ci-budget.test.mjs`、`.github/workflows/.ci-budget`、`.github/workflows/ci.yml` 中的 `Check PR-stage CI budget` 步骤

## 问题

PR 阶段预算门禁此前每个工作流只记录三个数字：声明的作业数、声明的 `timeout-minutes` 总和、无固定超时的作业数。带 `strategy.matrix` 的作业无论展开成多少条腿都只计 1，因此给主测试通道加分片、给 helper 验证工作流加平台腿，都不会改动任何已记录维度，也不会给评审任何信号。把静态矩阵换成表达式驱动的矩阵同样不可见，尽管这一步已经取消了扇出上限。这是 #14212 的度量缺口 1（见 #14213）。

## 计数语义

只度量由 `pull_request`、`pull_request_target` 或 `merge_group` 触发的工作流；其他工作流只要 `on:` 是块式映射，就不产生度量结果，也不需要账本行。触发器识别只读块式映射这一种写法：标量或流式简写的 `on:`（`on: push`、`on: [push]`）会让该步骤失败而不是返回空结果，而块式序列的 `on:`（`- pull_request`）不会被识别为触发器，这类工作流因此不被度量。这两种行为都早于本次新增的矩阵列。每个被度量的工作流报告五列：

| 列                           | 定义                                                          |
| ---------------------------- | ------------------------------------------------------------- |
| `jobs`                       | `jobs:` 下的作业声明数。                                      |
| `timeout-minutes`            | 作业级声明超时之和。                                          |
| `jobs without fixed timeout` | 作业级超时缺失或为表达式的作业数，即没有声明预算的作业。      |
| `expanded jobs`              | 静态展开的矩阵腿数之和。无矩阵的作业计 1 条腿；动态矩阵计 0。 |
| `jobs with dynamic matrix`   | 无法从工作流文本推导腿数的作业数。                            |

腿数统计遵循 GitHub 的矩阵规则：

- 维度值必须是流式序列（`[a, b]`，含多行写法）或块式序列；普通标量值会被拒绝，GitHub 本身也要求维度是数组。
- 多个维度按笛卡尔积相乘。展开超过 10,000 个组合会被拒绝，但这个上限是解析器自身的保护（避免物化它承载不了的乘积）——GitHub 的矩阵上限比它更低，此处不做建模。
- `exclude` 移除与该条目全部键值对都匹配的组合。
- `include` 的维度键能匹配到已有组合时只补充该组合的属性，否则新增一条腿；非维度键从不参与匹配。
- 超时仍按作业声明计，不乘以腿数，因此矩阵扩张完全由 `expanded jobs` 这一列约束。

凡是无法从文本解析确定的形态，一律记为动态而不做猜测：

- `${{ ... }}` 作为整个 `strategy:` 或 `matrix:` 的值，或作为 `matrix:` 块标量的正文。`strategy:` 下的块标量会被拒绝；除 `{}`（计 1 条腿）以外的其他内联 `strategy:` 值同样被拒绝。
- `${{ ... }}` 作为维度值，或出现在任一维度项内部（流式或块式序列），无论该矩阵是否还有 `include`/`exclude`。
- 矩阵存在维度时，`${{ ... }}` 出现在 `exclude` 条目的值中。
- `${{ ... }}` 出现在 `include` 条目维度键对应的值中；若矩阵没有维度，则出现在任意值中即算——没有维度时每个条目都会新增一条腿，因此表达式决定了计数。
- `${{ ... }}` 出现在 `include` 或 `exclude` 条目的**键**上：运行器可能把它求值为某个维度名，因此匹配结果与它新增的腿数都无法从文本判定。
- 作业级 `timeout-minutes` 为表达式时，改为计入无固定超时。

## 可接受的 YAML 子集与 fail-closed 错误集

门禁运行在零依赖 helper 通道上，早于该作业安装任何依赖，因此它自行解析工作流 YAML，而不是给快速 lint 通道引入 YAML 依赖。可接受的子集就是仓库工作流实际使用的写法：两空格缩进的块式映射、流式与块式序列、由普通标量组成的流式映射、单引号与双引号标量、注释，以及带引号或转义写法的结构键（`"on"`、`"timeout-minutes"`、`"strategy"`、`"\u0073trategy"`），它们与其普通写法指向同一个键。作业级键位于四空格缩进处，作业体缩进不同则会被拒绝，而不是被当作无矩阵作业。双引号转义会解码为它所指代的字符，因此 `"a\nb"` 永远不会与 `anb` 相等。矩阵中任何位置的锚点、别名与标签都会被拒绝，因为它们的取值来自本解析器不读取的文档其他部分。

子集之外的形态会抛出各自的错误并让该步骤失败，既不会被跳过，也不会被近似处理，因为门禁的输出是一份预算证明：

| 被拒绝的形态                                                                                           | 错误                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 流式或标量简写的 `on:` / `jobs:` 头（`on: [push]`、`on: push`）                                        | `Expected block-style on/jobs mapping`                                                                                                           |
| 流式写法的 `matrix:` 头，或除 `{}` 与 `${{ ... }}` 表达式之外的非空 `strategy:` 值（内联或写在下一行） | `Expected block-style matrix`、`Expected block-style strategy`                                                                                   |
| 矩阵中任何位置使用 YAML 锚点、别名或标签：维度值、序列项，或 `include`/`exclude` 条目                  | `Unsupported YAML node property in matrix`、`Expected block-style matrix`、`Unsupported matrix value for '<key>'`                                |
| 作业体缩进不是四空格                                                                                   | `Expected four-space indentation for job-level keys`                                                                                             |
| 维度值是普通标量                                                                                       | `Unsupported matrix value for '<key>'`                                                                                                           |
| 双引号转义不在 YAML 转义集内                                                                           | `Unsupported YAML escape: \<sequence>`                                                                                                           |
| 缩进使用 Tab                                                                                           | `Tabs are not supported in workflow indentation`                                                                                                 |
| 维度值为块标量且正文不含表达式                                                                         | `Unsupported block scalar in matrix '<key>'`                                                                                                     |
| 块式序列项是块标量（`- \|`），无论是否带正文行                                                         | `Unsupported block scalar in matrix '<key>'`                                                                                                     |
| 映射条目值（`include`、`exclude` 或嵌套维度项）是块标量或流式集合                                      | `Unsupported nested matrix value: <value>`                                                                                                       |
| 续行缩进深于其所属映射条目                                                                             | `Unexpected indentation in matrix '<key>'`                                                                                                       |
| `include` / `exclude` 条目不是映射，或是空映射                                                         | `Expected mapping in matrix include`、`Expected mapping in matrix exclude`、`Empty mapping in matrix include`、`Empty mapping in matrix exclude` |
| 维度键重复                                                                                             | `Duplicate matrix key: <key>`                                                                                                                    |
| 静态展开超过 10,000 个组合                                                                             | `Matrix exceeds static expansion limit (10000)`                                                                                                  |

正确性主要由三条解析规则保证：

- **引号只在标量边界处分界。** `'` 或 `"` 只有在值的开头、或紧随 `, [ ] { } :` 之一时才开启引号标量；普通标量内部的撇号（`label: don't`、`[foo-'bar, baz']`）是字面字符，因为 `-` 是流式项内的普通字符：把它当作边界会让该项余下的部分被引号包住，从而把两条腿算成一条。若把每个撇号都当作分界符，合法 YAML 会抛 `Unterminated flow sequence`，或者让映射键之间的逗号被吞掉，从而静默改变统计出的腿数。引号状态还会在多行流式值的各行之间传递，因此跨行引号标量内部的 `#` 是正文，以 `#` 开头的续行同样属于该标量：逐行剥离注释会在 `#` 处截断该标量、丢掉序列余下的部分，把两条腿算成一条。
- **条目值必须是普通标量。** `include`/`exclude` 条目内的块标量或流式集合无法被忠实折叠与比较，因此直接拒绝。在该规则之前，折叠写法的 `include` 值会被读成字面量 `>-` 且其续行被丢弃，折叠写法的 `exclude` 永远匹配不上，流式集合值会被存成永不匹配其维度的原始字符串——每一种都会报告一个工作流实际不会运行的腿数。
- **带引号的标量保留其 YAML 类型。** `"1"` 是字符串而 `1` 是数字，因此 `include`/`exclude` 条目不会跨过这一差异匹配到维度项；两侧都带引号时才匹配。把两者当作相同文本比较，会漏掉 GitHub 实际仍会运行的腿。

## 账本格式与迁移

`.github/workflows/.ci-budget` 每个被度量的工作流一行：

```text
<jobs> <timeout-minutes> <jobs without fixed timeout> <expanded jobs> <jobs with dynamic matrix> <file>.yml
```

`#` 行是注释；同一文件名重复会被拒绝；被度量却没有账本行的工作流会报 `missing budget`，并给出应当添加的完整行。检查只拦增长：任一列高于记录值即失败，报出记录值 → 实际值的差额与替换行，因此减少预算无需改账本。

格式由三个数值列迁移到五列。三列的行会被判为 `Invalid budget entry`，所以改动账本的开放 PR 需要变基到五列格式。不再由 PR 触发的工作流，其账本行已删除，因此账本只列出门禁实际度量的工作流。

## 验证

`.github/scripts/check-ci-budget.test.mjs` 跑在零依赖的 `node --test` 通道上（`ci.yml` 的 `HELPER_TESTS_DEP_FREE`），钉住上述每条计数规则、每条拒绝形态，以及账本校验的各个分支，包括把静态矩阵转换为动态矩阵的情形。`.github/workflows/ci.yml` 会对 `.github/workflows` 下每个文件运行该门禁。`on:` 头在触发器过滤之前就被读取，因此被拒绝的 `on:` 形态无论该文件自身的触发器是什么，都会在引入它的那个 PR 的 lint 通道上判红；作业级与矩阵级的形态只有在带 pull-request 触发器的工作流里才会被解析到，所以仅 push 或定时触发的工作流中的这类形态，要等该工作流加上 pull-request 触发器才会暴露。

## 非目标

- 仅通过 `workflow_call` 调用的可复用工作流的归属统计，以及按作业粒度的触发过滤（#14212 缺口 2）。
- 把超时列乘以静态腿数。
- 给快速 lint 通道引入第三方 YAML 依赖。
