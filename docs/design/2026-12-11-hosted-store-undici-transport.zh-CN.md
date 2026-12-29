# Hosted Store 客户端：请求不再走 fetch 管线

[English](2026-12-11-hosted-store-undici-transport.md) | [简体中文](2026-12-11-hosted-store-undici-transport.zh-CN.md)

状态：已实现，2026-12-11。本文对应 [#19734](https://github.com/QwenLM/qwen-code/issues/19734) 中“Store 请求不再走 WHATWG `fetch`”这一步。云上结果见 §4。[#19975](https://github.com/QwenLM/qwen-code/pull/19975) 之后，只要控制面接受临时文本增量，Hosted Turn 就通过 event ingest 推送流式文本，不再提交到 journal，也就不再有 §1 统计的那些文本提交。其余所有 Store 请求仍走本传输。

## 1. 问题

在 #19734 的 J5 负载下，Hosted Harness 的主线程在每秒 4 个提交 Turn 时已经饱和。在验收部署下，事件循环利用率的每个采样都不低于 99%，每个窗口的完成数都比达到 4.00/s 所需的 720 个少 4 个。[验收部署基线](https://github.com/QwenLM/qwen-code/issues/19734#issuecomment-7575612789)

在发布版打包的代码上，本地拆分单次流式文本提交，主线程 CPU 中位数为 212 µs。其中近一半（47.8%）花在全局 `fetch` 客户端上：建请求、web streams 和 undici 回调、socket 读写，以及响应体解析。[本地拆分](https://github.com/QwenLM/qwen-code/issues/19734#issuecomment-7609071104)

Managed Session Store 客户端通过同一个 `fetchFn` 发出 Harness 对 Store 的所有调用：journal 提交、writer 和 activation 续租、恢复、资源和发布。在验收部署下，一个 J5 Turn 有 138–143 次文本提交，传输开销在每一次上重复。

## 2. 设计

`managedSessionStoreFetch` 通过 undici 的 `request()` 发出请求，返回标准的 `Response`，并成为客户端默认的 `fetchFn`。选项里传入的 `fetchFn` 仍会取代它，所以注入了 `fetchFn` 的测试和其他调用方不受影响。

- **响应。** 带状态码和响应头，重复的响应头按 `Headers` 的方式合并。响应体是一个 `ReadableStream`，只在调用方读取时才从 undici 的响应体拉取数据。客户端里的 `json()`、`text()` 和带字节上限的 `getReader()` 循环照常工作，有上限的读取仍会在缓冲超长响应体之前停止。状态码 204、205 和 304 的响应体为 null。
- **范围。** 覆盖客户端实际发送的内容：URL 字符串、请求头对象、字符串请求体、`redirect: 'error'` 和 signal。
- **调试计时。** 开启 `QWEN_SERVE_DEBUG` 时，Harness 会把一个计时包装作为 `fetchFn` 传入。这个包装现在调用同一个传输，所以调试运行测到的就是生产运行的传输。
- **连接。** undici 的 `request()` 和内置 `fetch` 共用进程级的 dispatcher，所以通过 `setGlobalDispatcher` 设置的代理仍然生效。

### 2.1 失败保持 fetch 的类型

客户端按这些类型区分 Store 的失败。通用请求路径把任何拒绝都转成 `ManagedSessionStoreTransportError`。发布路径把 `TypeError` 原样往上抛，读响应体的代码把 `TypeError` 或 `DOMException` 转成传输错误。类型不变，各处的分类就都不变。下表每一项都和 Node 24 的 `fetch` 对同一服务的表现一致：

| 情况                             | 结果                                                                |
| -------------------------------- | ------------------------------------------------------------------- |
| 连接失败                         | 以 `TypeError('fetch failed')` 拒绝，附带 cause                     |
| 状态码 301、302、303、307 或 308 | 以 `TypeError('fetch failed')` 拒绝，cause 为 `unexpected redirect` |
| 收到响应头之前 signal 中止       | 以 signal 的 reason 拒绝，例如 `TimeoutError`                       |
| 读响应体期间 signal 中止         | 读取以 signal 的 reason 拒绝                                        |
| 读响应体期间 socket 关闭         | 读取以 `TypeError('terminated')` 拒绝                               |
| 没人读的响应体下 socket 失败     | 不产生影响，进程继续运行                                            |
| 读取方取消响应体                 | 连接关闭                                                            |

undici 的响应体失败或被销毁时，如果没有监听器，会触发未处理的 `error` 事件并结束进程。传输在收到响应后立即挂一个空监听器。读取方仍会通过响应体的迭代器看到失败。

### 2.2 考虑过的其他方案

- **`node:http` 加 keep-alive agent。** 在同一个基准中，每次提交省 16%，undici 为 23–26%。它也不走进程级的 dispatcher，代理设置会失效。
- **客户端改用比 `Response` 更窄的响应类型。** 这样还能省下构造 `Response` 和 `Headers` 的开销，但要改约十处读取响应体的代码和所有测试里的 `fetchFn` 桩。如果云上 profile 显示剩下的传输开销仍然重要，再考虑。
- **保留 `fetch`，调整 dispatcher。** 开销在 fetch 管线本身，不在连接管理。

## 3. 行为变化

- **请求头。** `fetch` 会自动加上 `User-Agent: node`、`Accept-Encoding: gzip, deflate`、`Accept-Language: *` 和 `Sec-Fetch-Mode: cors`。本传输只发送客户端自己的请求头。Java 控制面不压缩 Store 的响应，所以去掉 `Accept-Encoding` 不会带来别的变化。
- **重定向。** 所有重定向状态码都会被拒绝。所有 Store 调用本来就传了 `redirect: 'error'`。
- **禁用端口。** `fetch` 会拒绝一组固定端口，例如 1。Store 的 URL 是配置好的，这组端口不适用。
- **未读取的响应体。** 没人读的小响应体会释放连接，和 `fetch` 一样。没人读的大响应体会占住连接，下一个请求会开新连接。`fetch` 也是如此：20 个没人读的 200 KB 响应体，`fetch` 开了 38 条连接，本传输开了 19 条。客户端会读完或取消所有可能很大的响应体。资源的分配、上传和确认三个调用不读的只是很小的回执。

## 4. 验证

- **单元测试**针对真实的本地 HTTP 服务，覆盖状态码、响应头和响应体；请求的方法、请求头和请求体；204 的 null 响应体；§2.1 的每一种失败；以及不传 `fetchFn` 时客户端的默认传输。
- **变异检查。** 逐项去掉十个行为：error 监听器、拒绝重定向、响应头之前和读响应体期间的中止映射、`terminated` 和 `fetch failed` 映射、null 响应体、重复响应头、取消时关闭连接，以及客户端的默认值。每一项被去掉后，都至少有一个测试失败。
- **本地基准。** 使用本地拆分时的文本提交基准，按 CLI 的方式用 esbuild 打包，开启 `keepNames`。模拟的 Store 运行在单独的进程里。基线构建是 `8fa2b409cc` 时的 main，使用 `fetch`。本分支的合并基点 `d0daf286b6` 只多了模型流相关的改动，基准不会运行这部分代码。基线构建和本改动交替各跑五次。每次运行取预热 300 次后、五轮各 1,000 次提交的中位数。

  | 构建                | 每次提交的主线程 CPU，五次运行的中位数 |       范围 |
  | ------------------- | -------------------------------------: | ---------: |
  | 基线构建（`fetch`） |                                 200 µs | 181–207 µs |
  | 本改动              |                                 147 µs | 144–177 µs |

- **云上。** 在 #19734 的验收部署下以 4.00 Turn/s 跑 J5，每次运行一个不开 profiler 的 180 秒窗口。合入前的 A/B 对比 main `bf3a00d233` 和在其上应用本改动的版本。合入后的 A/B 对比合入提交 `2ab8f35dd4` 和它的父提交 `62806bdea3`，两种运行顺序各一次。[合入前 A/B](https://github.com/QwenLM/qwen-code/pull/19933#issuecomment-7610723773) · [合入后 A/B](https://github.com/QwenLM/qwen-code/pull/19933#issuecomment-7613067224)

  | 对比                 | 已验证完成数 | 每个 Turn 的 Harness 进程 CPU |    每个 Turn 的主线程 CPU |        首个持久化文本 P95 |
  | -------------------- | -----------: | ----------------------------: | ------------------------: | ------------------------: |
  | 合入前               |    717 → 722 |     281.1 → 284.9 ms（+1.3%） | 249.9 → 248.1 ms（−0.7%） | 2.879 → 1.921 s（−33.3%） |
  | 合入后，父提交先跑   |    720 → 730 |     278.7 → 277.8 ms（−0.3%） | 249.0 → 243.8 ms（−2.1%） | 2.697 → 1.286 s（−52.3%） |
  | 合入后，合入提交先跑 |    716 → 725 |    280.6 → 280.5 ms（−0.01%） | 250.4 → 245.8 ms（−1.9%） | 2.775 → 1.420 s（−48.8%） |

  带本改动的每次运行都至少验证完成 720 个，窗口内客户端在途工作都在减少。每个已验证完成 Turn 的进程 CPU 没有明显下降：两组合入后对比合并计算，从 279.6 ms 到 279.2 ms（−0.16%），主线程 CPU 从 249.7 ms 到 244.8 ms（−2.0%）。这低于本地拆分推算的每个 Turn 5–14%。没有录云上 profile，差距的原因未查明。

## 5. 验收标准

- §2.1 的每一种失败保持现有类型，客户端的分类不变。已由单元测试满足。
- 在本地文本提交基准上，每次提交的主线程 CPU 比基线构建至少下降 15%。已达到：约 26%。
- 在云上 J5 的 A/B 中，每个已验证完成的 Turn 的 Harness CPU 比本改动之前的 main 下降。吞吐目标仍以 #19734 为准。未达到：三组对比中每个已验证完成 Turn 的进程 CPU 分别变化 +1.3%、−0.3% 和 −0.01%，合入后合并计算为 −0.16%。带本改动的运行达到了 #19734 的完成数和在途工作目标。
