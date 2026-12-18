# 通过对象存储链接以 Pull 方式完成 package preparation

[English](2026-12-01-managed-harness-pull-package-preparation.md) | [简体中文](2026-12-01-managed-harness-pull-package-preparation.zh-CN.md)

## 状态

提议中，2026-12-01。本设计承接零 Push 上线设计（[P5](2026-11-30-managed-harness-pull-zero-push-launch.zh-CN.md)），取代其 §9 中纯 Pull 模式下 package preparation 的计划。它为这一个用途落地了 [Session OSS 存储](2026-11-10-managed-session-oss-storage.zh-CN.md) D3 推迟的签名直链。

## 1. 问题与现状

Managed package preparation（`preparePackage`、`inspectPackage` 和 `previewPackage`）运行 TypeScript 代码，对扩展包做解析、规范化和编译。Java 通过三次交换在一个 Hosted 进程上调用它：

1. `POST /internal/hosted-harness/v1/managed-packages/{prepare|inspect|preview}` 流式上传输入，最大 100 MiB。`prepare` 返回 `preparationId`，并把归档在临时目录保留 15 分钟。
2. `GET …/{preparationId}/archive` 流式取回准备好的归档。
3. `DELETE …/{preparationId}` 释放它。

`HarnessPoolConnector.packagePreparationMember()` 为第一次交换挑选一个静态 Push member，另外两次也留在它上面。零 member（纯 Pull 模式）时返回 503 `package_preparation_unavailable`。P5 §9 让它保持不可用，因为 holder channel 按 placement 而不是按进程寻址，回复最多 16 MiB。

纯 Pull 模式下 `supportsPackagePreparation()` 仍然报告协商得到的 `managed-package-preparation/1` 特性，所以 `selfService.supported` 可能为 true，而每次调用都失败。

两个障碍都来自交换的形态，而不是 preparation 本身。preparation 是纯函数：相同的输入、target 和编译器版本产出相同的包字节，扩展归档存储按 digest 用 `putIfAbsent` 写入。它不需要 placement，也不需要进程亲和。

## 2. 目标与非目标

### 目标

- 配置了对象存储的纯 Pull 部署无需 Push member 即可提供 package preparation、inspection 和 preview。
- 一次投递在一个 Harness 进程上跑完整个任务，不需要后续交换落到同一个进程。
- 包字节经签名链接在对象存储中传输；work poll 和 SQL 只承载小 JSON。
- 无论是否支持，capability 都如实反映调用的实际行为。

### 非目标

- Push 路径，以及带 member 的混合部署。它们保留三次交换。
- 没有对象存储的纯 Pull 部署。这类部署仍不支持 preparation，但现在会如实报告为不支持。
- 客户端直传对象存储。Java 仍接收公开上传并负责暂存。
- 为独立调度的 Harness Pod 提供逐实例的 poller 身份。

## 3. 设计决策

| 决策           | 选择                                                                                                 | 理由                                                                       |
| -------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 派发           | `ma_harness_request` 中的无地址条目：没有 Session、没有 placement，在被 poll 投递之前也没有 holder   | 复用 holder channel 的条目生命周期、deadline、回复路由、调用方唤醒和保留期 |
| 由谁接收       | 声明了 `managed-package-preparation-link/1`、并报告有空闲 `preparationSlots` 的 poller               | 只有能运行链接式 preparation 且有余量的 Harness 才会接到                   |
| 字节           | 对象存储（`ToolPublicationObjectStore`），前缀 `extension-preparation/{requestId}/`                  | 所有 Java 实例共享，所有 Harness 都能访问，不需要共享文件系统              |
| 链接           | 由投递它的 poll 签发，每个对象和方法各一个，有效期到条目 deadline，不落库                            | 沿用 holder channel 处理凭证的方式：存储的 body 不含密钥                   |
| 归档校验       | Java 把准备好的对象流式交给现有的 `archives.put`，后者按回复中的 `packageDigest` 校验 SHA-256 和长度 | 信任边界不变；Session OSS 存储的 D1 同样靠完整读取来校验                   |
| 无人认领的条目 | 超过 `qwen.managed-agent.harness-pull.claim-deadline`（默认 120 s）仍未投递就关闭                    | 与无 poller 认领的 Turn 使用同一上限                                       |
| 清理           | 调用结束时 Java 删除两个对象；前缀上的生命周期规则清理崩溃遗留的对象                                 | 不需要清理任务，也不需要在 SQL 中保存状态                                  |
| Capability     | 纯 Pull 模式下，只有 contract 同时具备两个特性且配置了对象链接时才报告支持                           | 如实反映调用会发生什么                                                     |

## 4. 流程

```
公开请求 ──► Java（任意副本）
  1. 把输入流式写入临时文件（SHA-256，长度 ≤ 100 MiB）
  2. objects.putIfAbsent(extension-preparation/{id}/source)
  3. 入队无地址条目（POST …/managed-packages/linked/{action}），唤醒 poller
  4. 等待结果（先受无人认领上限约束，再受条目 deadline 约束）
                 │
Harness poll ────┘ deliverUnaddressed(boot, preparationSlots)
  5. poll 添加 source.url（GET），prepare 还添加 archive.url（PUT）以及 boot 头
  6. Harness 通过自己的监听器运行该条目：
       下载 → 校验 SHA-256 和长度 → prepare/inspect/preview → 上传归档
  7. 把 JSON 结果 POST 到 /requests/{id}:reply
                 │
Java ◄───────────┘
  8. 2xx：inspect/preview 返回 JSON；prepare 返回 descriptor 和归档对象的流，
     调用方把它交给 archives.put
  9. 结果确定后删除 source，归档流关闭时删除 archive
```

### 条目

- 路径：`POST /internal/hosted-harness/v1/managed-packages/linked/{prepare|inspect|preview}`。
- 存储的 body：`{"metadata": {tenantId, workspaceId, actorKey, input}, "source": {"byteLength", "sha256"}}`，其中 `metadata` 就是现在的 preparation envelope。
- 投递时的 body 增加 `source.url`，`prepare` 还增加 `archive.url`。投递时的请求头是 `content-type: application/json`、协议版本，以及接收方 boot 的 `X-Qwen-Harness-Boot-Id`。
- 超时：11 分钟，即 Harness 的 10 分钟 preparation deadline 加上传输时间。
- 结果：`prepare` 返回 201，内容是现在的 descriptor 去掉 `preparationId`（`packageDigest`、`manifest`、`inspection`、`standaloneSkill`、`byteLength`）。`inspect` 和 `preview` 返回 200，内容与现在相同。错误沿用现有错误码。

## 5. Request store

`ma_harness_request.session_id` 和 `holder_boot_id` 改为可空。无地址行没有 Session，epoch 为 0，待投递期间没有 holder。一个 CHECK 约束保证所有 Session 行都有地址，并且只允许无地址行在没有投递时间时缺少 holder。结合 progress CHECK，这意味着待投递，或在任何投递之前就已过期。它没有在一个 OR 里把 `state` 与两个常量比较，因为 H2 会把这种比较折叠成一个绑定到建表 session 的集合。

- `enqueueUnaddressed(tenant, requestId, exchange, timeout)` 插入一个待投递行，不锁 Session。
- `deliverUnaddressed(boot, limit)` 用 compare-and-set 认领最早的待投递无地址行，把 holder 设为投递它的 boot。
- `undeliver` 清空无地址行的 holder，把它放回共享队列。
- `hasPendingUnaddressed()` 让 poll tick 在每个 Java 实例上唤醒有能力的等待者。
- `reply`、`find`、`findOpen` 和 `close` 不变。sweep 也会删除超过保留期的无地址行；takeover 过期和 Session 退役从不触及它们。

## 6. 对象链接

`ToolPublicationObjectStore` 新增两个默认实现会抛出 `UnsupportedOperationException` 的方法，因此现有实现和测试用的 store 不受影响：

- `presign(key, method, expiresAt)`，返回对指定 key 做一次 GET 或 PUT 的 URL；
- `putIfAbsent(key, Path)`，流式写入文件；默认实现会把文件读入内存。

Aliyun store 用它已有的 client 实现这两个方法，因此链接使用该 client 的 endpoint、凭证和签名版本。不签发链接的自定义 store 会让纯 Pull 模式下的 preparation 在投递时失败，因此纯 Pull 模式使用的自定义 store 必须实现 `presign`。PUT 链接绑定 `Content-Type: application/octet-stream`。对象写入 tool publication bucket（`qwen.managed-agent.tool-publication.oss-bucket`），该 bucket 必须保持私有且不开版本控制，这与现在的要求一致。

部署时需要给 `extension-preparation/` 添加一条过期生命周期规则，例如一天。

## 7. Harness

- contract 只在启用 work pull 时声明 `managed-package-preparation-link/1`。
- `registerHostedPackagePreparation` 新增三个链接式路由。它们与现有路由共享容量、磁盘预留、deadline 和 drain 检查。输入从 `source.url` 下载而不是从请求 body 读取，文件必须与 `byteLength` 和 `sha256` 一致才开始 preparation。`prepare` 用一次带 `Content-Length` 的 PUT 上传 `package.tar.gz`，不保留产物。链接必须是 HTTPS，或者 loopback 上的 HTTP。传输直接使用 `node:http(s)`，不跟随重定向，也不走进程的 HTTP 代理。
- 传输失败返回 502 `managed_package_link_failed`。source 超过其类型的上限属于包本身的失败，与 Push 路径相同。
- work poll 发送 `preparationSlots`：这些路由此刻还能接纳多少个 preparation，drain 时为 0。已投递的 preparation 要等它的本地请求到达才占用名额，所以只要它收到的任何无 Session 条目还没有回复，就发送 0。只要还有 preparation 名额，即使没有 Session 名额也继续 poll。它接受 `sessionId: null` 的请求条目，像其他条目一样通过自己的监听器运行，但不把它们算作持有的 Session。这个本地请求没有响应头超时，因为 preparation 只在结束时才回复，最长可达 10 分钟 deadline，超过了 `fetch` 允许的 5 分钟。当它自己的监听器没有给出回答时（包括 Harness 正在停止时），它会立即回答 503 `managed_package_preparation_unavailable`，停止过程会等这个回答发出；同样情况下的 Session 条目仍不回答，因为它的调用可能已经执行。

## 8. 失败语义

| 情形                                                     | 结果                                                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| claim deadline 内没有有能力的 poller                     | 条目未投递即被关闭；503 `package_preparation_unavailable`                                                    |
| Harness 拒绝（带错误码的 4xx）                           | 与 Push 路径映射相同，例如带 reasons 的 `managed_package_preparation_failed`                                 |
| Harness 自己的监听器没有回答，包括正在停止时             | Harness 立即回答 503；503 `package_preparation_unavailable`                                                  |
| 传输或 Harness 失败（5xx）                               | 503 `package_preparation_unavailable`                                                                        |
| 投递的 poll 无法签发链接                                 | 该条目被关闭；503 `package_preparation_unavailable`。同一 poll 的其他条目照常发出                            |
| 投递条目的 poll 应答未到达、Harness 崩溃，或它的回复丢失 | 条目保持已投递状态直到 deadline；503 `package_preparation_unavailable`。除临时对象外，preparation 没有副作用 |
| 准备好的对象与 digest 不符                               | `archives.put` 以 400 `extension_package_digest_mismatch` 拒绝；不会发布任何内容                             |
| 等待中的 Java 实例停止                                   | 公开调用失败；条目过期；生命周期规则清理对象                                                                 |

## 9. 配置

不新增配置项。当 pool 为纯 Pull（`qwen.managed-agent.harness.pool.instances` 为空）且 `qwen.managed-agent.object-storage.enabled` 提供了对象存储时，走链接路径。其他情况行为不变，唯一的区别是：没有对象存储的纯 Pull 部署现在会把 preparation 报告为不支持（409 `unsupported_feature`），而不是调用时返回 503。

## 10. 验证与验收

- Request store（H2，CI 中还有 MySQL）：无地址条目的入队、只投递给一个 boot、退回队列、回复、关闭和 sweep；有地址条目的投递不变。
- Work poll：只投递给具备特性且有空闲名额的 poller，数量受名额限制；投递时添加链接和 boot 头；tick 唤醒。
- 链接式 preparation：通过模拟 poller、H2 request store 和内存对象存储完成 prepare、inspect 和 preview；无人认领上限；错误映射；输入超限；两个对象的清理。
- Pool connector：纯 Pull 模式下有无链接、有无链接特性时的 capability；调用进入共享队列。
- Aliyun store：签名请求的 key、method、过期时间和 PUT 的 content type；文件带长度流式写入且不覆盖。
- Harness：针对本地 HTTP 对象存储测试链接式路由，包括 digest 不匹配、输入超限、非 HTTPS 链接和上传失败；poll 客户端的名额和无地址条目，包括它自己的监听器失败或停止时的立即回答。
- 验收：在配置了对象存储的纯 Pull 部署中，零 member 时 import、preview 和 inspection 都成功，包 digest 与归档一致，事后两个暂存对象都已删除。

## 11. 风险与待定问题

- 崩溃的接收方会占住它的条目直到 11 分钟 deadline。更短的存活上限需要借助 poll 的 stall 信号；在有测量数据之前暂不处理。
- Harness 需要能直接出站访问链接所指的对象存储 endpoint；访问这些链接不使用 HTTP 代理。
- 公开调用从未确认的暂存输入（比如 preview）每次各产生一次写入和一次删除。
