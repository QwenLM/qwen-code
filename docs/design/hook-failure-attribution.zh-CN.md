# 非命令型 Hook 的失败归因

[English](hook-failure-attribution.md) | [简体中文](hook-failure-attribution.zh-CN.md)

## 事件记录的内容

HTTP、Prompt 和 Function Hook 没有退出码，错误消息又可能包含 URL、凭据或模型输出。为便于排查故障，同时避免上报这些文本，执行器在错误发生处指定固定的错误类型。`hook_call` 使用统计事件将执行器原有的 `success` 标记记录为 1 或 0。发生错误后，只要执行器允许操作继续，该值仍可能为 1。以下两个字段用于说明实际执行情况。

- `outcome` 表示执行结果。生命周期解析和使用统计共用一份合法值列表，包括 `success`、`blocked`、`error`、`timeout` 和 `cancelled`。
- `error_type` 表示已知的失败原因。HTTP 超时但允许操作继续时，可以上报 `success=1`、`outcome=timeout` 和 `error_type=timeout`。如果 `onFailure: block` 将超时转为阻止操作，事件会上报 `success=0`、`outcome=blocked`，并保留 `error_type=timeout`。Hook 主动拒绝操作本身没有错误类型。

Command Hook 保留原有上报格式，包括 `success` 和可用时的 `exit_code`。异步命令启动时最终结果仍未确定，同样省略两个新字段。

## 错误类型

| 取值                    | 原因                                              |
| ----------------------- | ------------------------------------------------- |
| `url_validation`        | URL 格式、白名单或 URL 层的 SSRF 校验失败         |
| `resolved_host_blocked` | 网络策略拦截了 DNS 解析出的地址                   |
| `http_status`           | HTTP 响应状态码不在 2xx 范围内                    |
| `invalid_response`      | HTTP 响应的 JSON 格式错误，或模型响应为空或被截断 |
| `transport_error`       | HTTP 请求或响应体读取失败                         |
| `timeout`               | Hook 执行超时                                     |
| `cancelled`             | 调用方取消执行                                    |
| `model_error`           | 模型选择或调用失败                                |
| `callback_error`        | Function Hook 回调失败                            |
| `execution_error`       | 初始化、序列化或其他执行错误                      |
| `unknown`               | 类型非法或缺少更具体的失败原因                    |

第一步直接检查 URL。主机名命中黑名单、目标为云元数据端点或 URL 直接使用受限的私有或链路本地 IP 时，上报 `url_validation`。如果 URL 通过校验，但 DNS 解析出了受限地址，则上报 `resolved_host_blocked`。

当模型文本无法解析为 JSON 或未通过结构校验时，Prompt Hook 仍会放行操作。这条路径上报成功，省略错误类型。

## 兜底规则

使用统计记录器丢弃不合法的执行结果，按下表顺序采用首条匹配规则。归因过程不从自由文本推断原因。

| 条件                                                   | 上报的 `error_type`                    |
| ------------------------------------------------------ | -------------------------------------- |
| 显式提供了错误类型                                     | 保留白名单内的值，其他值转为 `unknown` |
| `outcome` 为 `timeout` 或 `cancelled`                  | 与 `outcome` 相同                      |
| `outcome` 为 `error`，或缺少合法执行结果且 `success=0` | `unknown`                              |
| 其他情况                                               | 省略该字段                             |

## 验证

确认生命周期解析和使用统计归因都接受五种执行结果。从共享列表中删除一种值时，两组测试都应失败。验证阻止操作后仍保留原始失败原因，命令型 Hook 的上报格式保持不变，序列化后的事件不包含原始错误、输出或传入归因字段的任意非白名单文本。
