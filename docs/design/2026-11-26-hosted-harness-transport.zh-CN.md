# 私网服务的 Hosted Harness 传输配置

[English](2026-11-26-hosted-harness-transport.md) | [简体中文](2026-11-26-hosted-harness-transport.zh-CN.md)

## 部署场景

控制面与 Hosted Harness 可以分别运行在由同一团队管理的私网 Pod 中。在统一 pull 模式下，Harness 仅向控制面发起出站连接，不再监听非回环入站端口，并默认要求通过 HTTPS 访问远端 Runtime Broker。若服务间使用明文 HTTP，部署方原本需要出站代理给 Broker 提供回环地址。接受该网络内明文传输的运维方可以直接配置连接远端 HTTP Broker 源地址。[Issue #18409](https://github.com/QwenLM/qwen-code/issues/18409)

## 启动参数

| 进程与连接方向                  | 参数（默认值 `true`）                  | 设为 `false` 时的行为                                               |
| ------------------------------- | -------------------------------------- | ------------------------------------------------------------------- |
| Node，Harness → Broker 出站连接 | `--managed-runtime-broker-require-tls` | 启动和调用工作区工具时都接受符合格式要求的远端 HTTP Broker 源地址。 |

Node CLI 接受字面值 `true` 和 `false`。未设置 `QWEN_HOSTED_HARNESS_WORK_URL` 时，Hosted Harness 仍仅允许回环地址，若 `localhost` 意外解析到非回环地址也仍拒绝启动。无论哪种模式，Harness 都要求配置 bearer token 和 capability digest。HTTPS 仍验证证书。选用远端 HTTP 意味着工作负载之间的网络可以读取或更改请求，包括服务凭据。

## 实现与验证

serve 命令把 `--managed-runtime-broker-require-tls` 交给 Hosted Harness 的启动校验。Broker 客户端在构造实际工具请求时使用同一项设置。共用 URL 解析器的其他客户端沿用严格默认值。Java 预检可以读取共享凭据文件并提示使用 HTTPS 或 `--managed-runtime-broker-require-tls=false`，但无法获知远端 Node 进程的启动参数。

用打包后的 CLI 分别验证省略该参数与将其设为 `--managed-runtime-broker-require-tls=false`。检查默认配置会拒绝远端 HTTP Broker，缺少凭据的请求会被拒绝，携带凭据的工具调用能通过 HTTP 收到 Broker 的结果。[部署示例](../../packages/managed-agent-server/README.md#private-service-connections)
