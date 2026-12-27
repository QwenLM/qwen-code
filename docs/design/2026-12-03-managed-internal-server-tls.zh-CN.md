# Managed Agent 内部监听器原生 TLS 支持

[English](2026-12-03-managed-internal-server-tls.md) | [简体中文](2026-12-03-managed-internal-server-tls.zh-CN.md)

状态：已在 `feat/managed-internal-server-tls` 实现，2026-12-03。本设计是推进 [#18945](https://github.com/QwenLM/qwen-code/issues/18945) 第 3 项（在不削弱传输安全的前提下，让 Session Store 与 work-poll 地址在单副本宕机后仍可用）的第一步。

## 1. 问题与现状

当配置 `qwen.managed-agent.internal-server.port > 0` 时，`InternalSurfaceConfiguration` 会为 `/internal/**` 路由（Session Store、事件上报、Harness work-poll 以及内嵌 Runtime Broker）启动一个独立的 Tomcat 连接器。

本次改动之前：

- 该独立 Tomcat 连接器从不继承 `server.ssl`，自身也没有任何 TLS 配置能力，只能提供明文 HTTP。
- 内部监听器离开回环地址时会输出明文凭据警告，迫使运维人员要么在前置 sidecar / 内部网关终结 TLS，要么放宽跨 Pod 的明文 HTTP 传输。
- `ManagedAgentProperties.localStoreBaseUrl()` 默认认为独立内部监听器始终为明文，即便内部监听器启用了 TLS 也会推导出 `http://127.0.0.1:<port>`。
- `BrokerSecurity` 仅校验回环 `qwen.managed-agent.session-store.base-url` 的端口是否匹配内部端口，不校验内部 TLS 配置或协议不匹配。

## 2. 目标与非目标

### 目标

- 通过 Spring Boot 标准的 `SslBundles` 注册表（`spring.ssl.bundle.*`）为独立内部 Tomcat 连接器提供原生 TLS（及可选双向 TLS），同时支持 PEM 文件与 PKCS12/JKS keystore，并支持证书热重载（`reload-on-update=true`）。
- 保持严格的信任域隔离：内部连接器永不继承 `server.ssl`，`RoutingFilter` 继续按本地端口隔离 `/internal/**` 与公共路由。
- 在服务端启动及 `ManagedAgentPreflight` 阶段，对不完整、不匹配或非法的内部 TLS 配置执行 fail-closed 拒绝。
- 使 `localStoreBaseUrl()` 与 `server.ssl` 保持对称：当内部监听器启用 TLS 时，不自动推导明文回环 URL。

### 非目标

- 修改公共连接器（`server.ssl`）或允许 `internal-server` 继承 `server.ssl`。
- 拆分参考 Helm chart 为多副本 Deployment 或跨副本共享 Harness contract（作为 #18945 第 3 项 / 第 7 项的后续独立 PR 推进）。
- 削弱任何现有的回环地址、`binding-key` 或 HTTPS 传输安全门禁。

## 3. 设计决策

| 决策                   | 选择                                                                                                                                                                                                                                                     | 理由                                                                                                                                                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 配置面                 | `qwen.managed-agent.internal-server.ssl.bundle`（环境变量 `QWEN_MANAGED_AGENT_INTERNAL_SERVER_SSL_BUNDLE`，默认空）与 `qwen.managed-agent.internal-server.ssl.client-auth`（环境变量 `QWEN_MANAGED_AGENT_INTERNAL_SERVER_SSL_CLIENT_AUTH`，默认 `none`） | 与 Spring Boot 的 `server.ssl.bundle` / `server.ssl.client-auth` 保持一致。直接复用 Spring Boot 3.5 的 `spring.ssl.bundle.pem.*` 与 `spring.ssl.bundle.jks.*`，避免重复实现 keystore/PEM 解析或复制 20 个旧式 `server.ssl.*` 属性。                |
| 客户端认证             | 接受 `none`、`want`、`need`（大小写不敏感，空值视为 `none`），映射为 Tomcat 的 `none`、`optional`、`required`；选择 `want` 或 `need` 时要求 bundle 显式配置 truststore                                                                                   | 避免拼写误用（如 Tomcat 的 `required`）被静默忽略，并防止开启内部 mTLS 时因漏配 `truststore` 而意外回退信任 JVM 默认的公共 CA 列表。                                                                                                               |
| Fail-closed 校验       | 提供共享校验方法 `BrokerSecurity.validateInternalServerSsl(...)`，由 `BrokerSecurity`（启动与预检）和 `InternalSurfaceConfiguration.customize(...)` 共同调用                                                                                             | 拒绝未设 `internal-server.port` 时的 `ssl.bundle`、未设 `ssl.bundle` 时的非 `none` `client-auth`、非法 `client-auth` 值、缺失 `SslBundles` bean 或缺失/无 keystore 的 bundle，以及指向 TLS 内部端口的回环明文 `http://` `session-store.base-url`。 |
| 热重载                 | 注册 `sslBundles.addBundleUpdateHandler(bundleName, ...)`，先校验更新后的 bundle 再替换连接器的 `SSLHostConfig`（`addSslHostConfig(config, true)`）                                                                                                      | 支持 Kubernetes Secret 证书轮换时的零停机热更新。先校验再替换，确保损坏的重载不会破坏当前健康的 TLS 监听器。                                                                                                                                       |
| Store / Relay URL 推导 | 当内部监听器启用 TLS 时，`ManagedAgentProperties.localStoreBaseUrl()` 返回 `""`                                                                                                                                                                          | 与 `server.ssl` 的既有规则一致：TLS 监听器拒绝明文 HTTP，调用方必须显式配置与证书 SAN 匹配的 `https://` 地址。                                                                                                                                     |
| 明文警告               | 当内部监听器启用 TLS 时，抑制 `InternalSurfaceConfiguration` 中的 `"serves plaintext"` 与 `"writer credential crosses in cleartext"` 警告                                                                                                                | 内部流量已加密时不产生误导性警告，同时完整保留明文内部监听器的既有警告。                                                                                                                                                                           |

## 4. 下游消费者与边界

- `InternalSurfaceConfiguration`：为独立内部 Tomcat 连接器启用 HTTPS，应用 `SslBundle` 的协议、密码套件、keystore 与 truststore 配置，注册 bundle 热重载回调，保持 `RoutingFilter` 按端口隔离不变。
- `ManagedAgentProperties`：新增 `InternalServer.InternalSsl`（`bundle`、`clientAuth`）与 `InternalServer.isTlsEnabled()`，并更新 `localStoreBaseUrl()`（同时覆盖 `session-store.base-url` 与 `client-files.relay-url`）。
- `BrokerSecurity`：校验内部 SSL 设置，并拒绝指向 TLS 内部端口的回环明文 `http://` `session-store.base-url`；`ManagedAgentPreflight.authCheck` 自动复用同一校验。
- `ManagedLocalConfiguration`：无需改动；`managed-local` 强制要求回环 `http://` `session-store.base-url`，开启内部 TLS 仍会被 fail-closed 拒绝。
- `ExternalStorageRegistrationController`：无需改动；继续要求回环绑定、回环本地/远端地址与运维 bearer token。
- `application.yml`、`configuration-descriptions.json` 与自动生成的 `docs/users/managed-agent-configuration-reference*.md`：为两个新属性映射环境变量，并更新过时的“始终为明文”描述。

## 5. 验证计划

- **单元测试（`InternalSurfaceConfigurationTest`、`BrokerSecurityTest`、`SessionStoreDefaultsTest`）**：
  - 非回环明文监听器和仅公共端口启用 TLS 时仍输出明文警告；启用内部 TLS 后两条警告均抑制，并正确配置 `https`、`secure=true`、`SSLEnabled=true`、keystore、truststore、客户端认证级别、启用协议及 TLS 1.2 / TLS 1.3 密码套件拆分。
  - bundle 更新回调在合法重载时替换 `SSLHostConfig`，在非法重载（缺失 keystore 或 mTLS 缺失 truststore）时拒绝并保留既有有效配置。
  - 启动/预检拒绝：未设 `internal-server.port` 时设置 `ssl.bundle`、未设 `ssl.bundle` 时设置非 `none` `client-auth`、非法 `client-auth` 值、bundle 不存在、bundle 缺 keystore、`want`/`need` 缺 truststore，以及指向 TLS 内部端口的回环 `http://` `session-store.base-url`。
  - 启用 `internal-server.ssl.bundle` 时，`localStoreBaseUrl()` 返回 `""`（覆盖 `session-store.base-url` 与 `client-files.relay-url`），显式配置的 `https://` URL 原样保留。
- **完整 Spring Boot TLS 集成测试（`InternalServerTlsTest`）**：
  - 启动明文公共端口（随机端口）+ 由 PKCS12 `spring.ssl.bundle.jks.internal`（测试内通过 JDK `keytool` 生成）驱动的 TLS 内部端口，并开启 `client-auth=need`。
  - 验证内部端口 HTTPS 请求成功（`/internal/managed-session-store/v1/...`）、向内部端口发明文 HTTP 失败、内部 HTTPS 端口访问公共路由返回 `404`、公共 HTTP 端口访问内部路由返回 `404`、公共 HTTP 端口访问公共路由返回 `200`。
  - 验证 mTLS（`client-auth=need`）：无客户端证书时握手失败，携带服务端 truststore 信任的客户端证书时请求成功。
  - 验证通过 `SslBundleRegistry.updateBundle("internal", ...)` 执行在线证书热重载：新建连接信任新服务端证书成功、仅信任旧服务端证书失败，且继续强制执行 `client-auth=need`。
- **配置参考与静态检查**：
  - `mvn -DskipTests clean process-classes` + `node scripts/generate-managed-agent-configuration-reference.mjs --check`。
  - 运行针对性 Maven 测试 + `ClassSizeRatchetTest` + `ModuleArchitectureTest` + `checkstyle:check` + `spotbugs:check`。

## 6. 验收标准

- 未配置 `qwen.managed-agent.internal-server.ssl.bundle` 时，所有行为与之前完全一致。
- 配置 `qwen.managed-agent.internal-server.port > 0` 与 `qwen.managed-agent.internal-server.ssl.bundle` 时，内部连接器独立于 `server.ssl` 提供 HTTPS（以及 `client-auth` 为 `want`/`need` 时的 mTLS），同时保持公共端口与内部端口的严格路由隔离。
- 内部 TLS 配置错误在启动与预检阶段均 fail-closed 拒绝。
- 自动生成的中英文配置参考文档均通过 `--check` 校验。
