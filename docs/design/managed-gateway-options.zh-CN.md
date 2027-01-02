# 托管网关选项

[English](managed-gateway-options.md) | [简体中文](managed-gateway-options.zh-CN.md)

## 范围与迁移

#22269 合入后，`serve --managed` 启动网关子进程时忽略独立网关的 `WORKER_GATEWAY_*` 变量。继续保持隔离，避免旧 Java 地址或令牌改变控制面或鉴权行为。管理鉴权请使用 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN`。

普通 `qwen serve --managed` 现在不再需要设置 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY` 也会启动内置打包的 `worker-gateway`，并按实例分配回环端口；见 [bundled-worker-gateway.zh-CN.md](bundled-worker-gateway.zh-CN.md)。只有需要显式强制 spawn 路径时才设置 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true`（此时沿用历史 8780–8782 默认端口），`ENTRY` 仍可指定自定义入口。对于托管启动的网关，使用前缀 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_` 配合以下后缀：

| 后缀                      | 值                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `ALLOW_ANONYMOUS_PAIRING` | 布尔值。设为 `false` 禁止匿名发起配对；网关默认允许。                                                        |
| `MIN_PROTOCOL_VERSION`    | 正安全整数                                                                                                   |
| `MIN_CLIENT_VERSION`      | 两段或三段数字，例如 `1.2.3`；可选的 `v` 前缀和预发布、构建后缀不参与比较                                    |
| `MAX_PAYLOAD_BYTES`       | 正安全整数，单位为字节；有效范围为 65,536–2,147,418,111（下限 64 KiB；超出 ws 有符号 32 位上限的值会被拒绝） |

重启时需再次提供配置。留空或未设置时沿用网关默认值。这些选项不会启用网关，也不会配置外部进程。

独立或外部网关向 Java 注册工作区时，需要配置 `WORKER_GATEWAY_JAVA_API_URL`、`WORKER_GATEWAY_JAVA_OPERATOR_TOKEN` 和可选的 `WORKER_GATEWAY_JAVA_OPERATOR_HEADER`。当 managed-local 在本机回环地址启动官方内置 Gateway 入口时，若未配置 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN` 会自动生成临时管理令牌，并自动注入 Java 内部监听器的回环运维地址与 runtime broker token、开启同源 Worker 管理接口。非回环 `publicHost` 仍必须显式提供管理令牌。自定义启动入口、非回环或非 HTTPS 管理地址以及带路径前缀的地址不会获得自动生成的令牌、该运维凭据或同源管理代理。若显式提供了管理令牌但同源管理被禁用，managed-local 保留本地服务和会话运行并打印不含令牌的警告。请将 `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL` 指向外部网关的公共地址，并在相同托管前缀下配置与其匹配的 `PROVIDER_URL`、`PROVIDER_TOKEN` 和 `PROVIDER_ID`。

## 实现与验收

在 `packages/serve/src/managed-local-worker-gateway.ts` 中仅为托管启动解析选项，在重启停止守护进程前完成校验，过滤继承配置后写入规范化的子进程变量。独立 CLI 保持不变。验证显式关闭、整数边界、版本传递、缺省和残留设置、非法重启输入及外部模式。使用真实网关验证配对。
