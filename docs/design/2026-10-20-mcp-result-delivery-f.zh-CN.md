# Hosted MCP 故障门禁 FG12f：结果与 catalog 投递

[English](2026-10-20-mcp-result-delivery-f.md) | [简体中文](2026-10-20-mcp-result-delivery-f.zh-CN.md)

## 问题与范围

Issue #14447 的 FG12f 行要求四种投递行为：在 Broker 或 Runtime 不可用时重放已提交的原始结果；把超过 60 KiB 的原始应答按输出上限结算且不留 hold；在有调用在飞时送达 `notifications/tools/list_changed` 且不重发该调用；以及在 `outcome_unknown` 之后送达迟到结论时恰好结算一次。本切片覆盖全部四格（连接存活的情形）；连接已关闭的形态仍未覆盖，记录在 #14880。

## 现状

- `hosted-mcp-session.ts` 的 `localOperationView()` 在任何派发之前就用 `record.resultRef` 回答重复的 operation id，所以已结算结果可以不联系 Runtime 直接重放。
- `managed-mcp-runtime.ts` 的 `receive()` 拒绝大于 `MAX_RESULT_BYTES`（`60 * 1024`）的已解析结果，结算为 `managed_mcp_output_limit`；落库记录为 `run.state = failed`、`run.execution = settled`，而即时响应仍保留传输层视图。
- 通知处理只对活连接自增 `catalogRevision`、累加 `catalogChanges[kind]` 并把 `discovery[kind]` 标为 `'stale'`，不会回写 `mcp_configuration` 记录。
- `unknown()` 置 `outcome_unknown`，随后 `client.onclose` 连同 pending 一起关闭连接，因此此后到达的应答只能通过新连接下同 id 的重新派发来结算。

## 决定

1. **新增一个类、四格。** `HostedMcpResultDeliveryIT` 承载重放、输出上限、列表变更与迟到结论四格，复用应答丢失类已有的 Broker 代理装置与私有控制面。
2. **重放在两层取证。** 同一 operation id 提交两次；第二次应答必须等于已发布的 `resultRef` 内容，且不得新增 `mcp-invoke` 控制或 Broker 交换，落库记录数保持一条。
3. **输出上限通过落库记录取证。** 61 KiB 的资源读取结算为 `managed_mcp_output_limit`，落库记录为 `failed`/`settled`，夹具恰好记录一次副作用，随后的关闭到达 `released` 且不再补发 invoke，因此没有留下 hold。
4. **迟到应答在连接存活时即可结算。** 夹具先回一个无法解析的结果，`receive()` 记 `outcome_unknown` 但保留 pending；随后同 id 的合法应答由 `settled()` 结算原操作，不需要生产改动。
5. **列表变更只钉当前实现确有的行为。** 夹具在回答读取之前发出 `notifications/tools/list_changed`；用例断言恰好一次 invoke、一次副作用，以及该调用保持启动时的 `catalogRevision`。issue 里「产生新配置代际」这一条不断言，因为本树的通知不会回写配置记录，断言它等于钉一个并不存在的行为。
6. **连接已关闭的形态不进入本切片。** 连接消失后应答没有接收方，该形态仍作为缺口记录在 #14880。
7. **预算按实测重钉。** 四格在 JDK 21 + MySQL 8.0.46 上实测 24.16 s（含冷启动建表），按 2 倍计把该类由 30 s 抬到 50 s，即健康总和加 20 s。健康的绝对值、fork、Verify 与 job 上限均钉在 `scripts/tests/hosted-process-ci.test.js`，本文不再复述：main 每落一个 Hosted 类它们就会变，而正文里抄写的字面值在评审中已漂移两次。

## 验收

- 六格在 MySQL 8.x 车道通过，证据落在 `target/fg12-cases/fg12f/<tenant>/`。
- 元测试 roster 含 `HostedMcpResultDeliveryIT`，上述 fork 账目在 `hosted-process-ci.test.js` 中成立。

## 后续补充：离线重放与未提交 catalog 屏蔽（#15750）

Stage F 遗留跟踪单（#15750）记录了 `HostedMcpResultDeliveryIT` 中剩余的两格 FG12f 门禁：在 Broker 与 Runtime 实际不可用时重放已提交结果（而非仅在二者在线时断言零流量），以及证明 Runtime 已返回但存储提交失败的 catalog 会被屏蔽，直至后续恢复完成提交才暴露。

| 用例                                                               | 注入方式                                                                                                                                                                                                                                                                                                                             | 预期                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `committedResultReplaysWhileBrokerAndRuntimeAreUnavailableOnMySql` | 在 `ext://proof` 结算并发布 `resultRef` 后，停止持久化 worker 与 stdio MCP server，并关闭 Broker 代理（Broker 端口拒绝连接 `ECONNREFUSED`），同时保持 Session Store 在线；先在存活 Harness 上重放 `POST /mcp/operations` 与 `GET /mcp/operations/{id}`，再 SIGKILL 并重载冷启动 Harness，在 Broker 与 Runtime 仍不可用时重复两项读取 | 存活与冷重载两次重放均返回 `202`/`200` `settled` 且应答与已发布的 `resultRef` 完全一致；无新增 `mcp-invoke` 控制、无新增 Broker 流量、物理副作用保持一次、`mcp_operation` 记录保持一条。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `uncommittedCatalogIsWithheldUntilCommittedOnMySql`                | 注册测试专用的 `FaultingExtensionRecordStore` 并武装 `StoreFaultGate.Phase.CONFIGURE_SETTLED`（匹配 `run.execution = settled`、非空 `catalogRef` 且 `releaseState = active` 的 `mcp_configuration` 提交），随后在未跑基线的全新 Session 上提交 prompt                                                                                | `mcp-configure` 在真实 stdio server 上执行一次且在 Broker 线路上返回带 tools 的 `settled`，但存储拒绝提交，使 prompt 准入返回 `503 hosted_prompt_admission_failed`、`ma_resource` 中 `managed-mcp-catalog` 为 0 条、`mcp_configuration` 停留在 `running`/`dispatch_started` 且 `catalogRef = null`、`GET /session/{id}/mcp-catalog` 返回空数组 `[]`、模型未收到任何 `mcp_*` 工具、原始 `POST /mcp/operations` 被拒（`409`/`503`）且零 invoke。清除故障、重载替换 Harness 并再次提交 prompt 后，恢复通过 `mcp-status` 结算原 `configurationId`（仍仅一次 `mcp-configure` 与一次 `mcp.start`），落库一条 `managed-mcp-catalog`，随后 `/mcp-catalog` 暴露该 catalog 且模型工具调用执行一次。 |

变异见证：

1. 在 `HostedMcpSession.install`（`packages/serve/src/hosted-mcp-session.ts`）中将 `this.catalogs.set(pin.serverId, { configuration, catalog });` 移到 `await this.commitConfiguration(configuration);` 之前，`uncommittedCatalogIsWithheldUntilCommittedOnMySql` 在 `/mcp-catalog` 判空处变红；逐字节还原后复绿。
2. 绕过 `HostedMcpSession.localOperationView` 中的 `if (record.resultRef)` 分支，`committedResultReplaysWhileBrokerAndRuntimeAreUnavailableOnMySql` 变红（返回 `503` 而非 `202`）；逐字节还原后复绿。

预算：两格在 Linux JDK 21 + MySQL 8.0.46 冷表首轮实测 `44.45 s`（`33.341 s` + `9.512 s`）、暖库 `29.18 s`（`17.626 s` + `9.693 s`），完整 6 用例 `HostedMcpResultDeliveryIT` 实测 `76.68 s`。按冷表 2 倍记 `89 s`，同步更新 `packages/managed-agent-server/verification/pom.xml`、`.github/workflows/sdk-java.yml` 与 `scripts/tests/hosted-process-ci.test.js` 中钉住的 fork、Verify 与 job 上限（按决定 7，绝对值仅钉在这些文件中，不在正文重复抄写）。
