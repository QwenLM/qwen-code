# Native TLS for the Managed Agent Internal Listener

[English](2026-12-03-managed-internal-server-tls.md) | [简体中文](2026-12-03-managed-internal-server-tls.zh-CN.md)

Status: implemented on `feat/managed-internal-server-tls`, 2026-12-03. This is the first step toward multi-replica cross-Pod internal traffic for [#18945](https://github.com/QwenLM/qwen-code/issues/18945) item 3 (a Session Store and work-poll origin that survives single-replica loss without weakening transport security).

## 1. Problem and Current State

`InternalSurfaceConfiguration` binds an optional dedicated Tomcat connector for `/internal/**` routes (Session Store, event ingest, Harness work poll, and embedded Runtime Broker) when `qwen.managed-agent.internal-server.port > 0`.

Before this change:

- The additional Tomcat connector never inherits `server.ssl` and has no TLS configuration of its own, so it can only serve plaintext HTTP.
- Leaving loopback on the internal listener logs a cleartext-credential warning, forcing operators either to terminate TLS in an external sidecar/ingress proxy or to opt into plaintext HTTP across Pod boundaries.
- `ManagedAgentProperties.localStoreBaseUrl()` assumes any dedicated internal listener is plaintext and auto-derives `http://127.0.0.1:<port>` even if TLS were enabled on it.
- `BrokerSecurity` validates loopback port alignment for `qwen.managed-agent.session-store.base-url`, but has no validation for internal TLS configuration or scheme mismatches.

## 2. Goals and Non-Goals

### Goals

- Enable native TLS (and optional mutual TLS) on the dedicated internal Tomcat connector via Spring Boot's standard `SslBundles` registry (`spring.ssl.bundle.*`), supporting both PEM files and PKCS12/JKS keystores plus hot certificate reload (`reload-on-update=true`).
- Preserve strict trust-domain separation: the internal connector never inherits `server.ssl`, and `RoutingFilter` continues to isolate `/internal/**` and public routes by local port.
- Fail closed at startup and in `ManagedAgentPreflight` on incomplete, mismatched, or invalid internal TLS configuration.
- Keep `localStoreBaseUrl()` symmetric with `server.ssl`: do not derive a plaintext loopback URL when the internal listener uses TLS.

### Non-Goals

- Changing the public connector (`server.ssl`) or allowing `internal-server` to inherit `server.ssl`.
- Splitting the reference Helm chart into multi-replica Deployments or sharing Harness contracts across replicas (those follow as separate PRs in the #18945 item 3 / item 7 sequence).
- Weakening any existing loopback, `binding-key`, or HTTPS transport guard.

## 3. Design Decisions

| Decision                   | Choice                                                                                                                                                                                                                                           | Rationale                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration surface      | `qwen.managed-agent.internal-server.ssl.bundle` (`QWEN_MANAGED_AGENT_INTERNAL_SERVER_SSL_BUNDLE`, default empty) and `qwen.managed-agent.internal-server.ssl.client-auth` (`QWEN_MANAGED_AGENT_INTERNAL_SERVER_SSL_CLIENT_AUTH`, default `none`) | Mirrors Spring Boot's `server.ssl.bundle` and `server.ssl.client-auth`. Reuses Spring Boot 3.5's `spring.ssl.bundle.pem.*` and `spring.ssl.bundle.jks.*` instead of duplicating keystore/PEM parsing or 20 legacy `server.ssl.*` properties.                                                                                  |
| Client authentication      | Accept `none`, `want`, `need` (case-insensitive; blank means `none`), mapped to Tomcat `none`, `optional`, `required`. Require a configured truststore in the bundle when `want` or `need` is selected                                           | Prevents silent typos (such as Tomcat's `required`) and prevents internal mTLS from accidentally falling back to the JVM's default public CA truststore when a bundle omits `truststore`.                                                                                                                                     |
| Fail-closed validation     | Shared helper `BrokerSecurity.validateInternalServerSsl(...)` called by both `BrokerSecurity` (startup + preflight) and `InternalSurfaceConfiguration.customize(...)`                                                                            | Refuses `ssl.bundle` when `internal-server.port <= 0`, refuses non-`none` `client-auth` without `ssl.bundle`, refuses unknown `client-auth` values, refuses a missing `SslBundles` bean or missing/keystore-less bundle, and refuses a loopback plaintext `http://` `session-store.base-url` targeting the TLS internal port. |
| Hot reload                 | Register `sslBundles.addBundleUpdateHandler(bundleName, ...)` to validate the updated bundle and replace the connector's `SSLHostConfig` (`addSslHostConfig(config, true)`)                                                                      | Enables zero-downtime Kubernetes Secret certificate rotation. Validation runs before replacing the live `SSLHostConfig`, so an invalid reload never tears down a healthy listener.                                                                                                                                            |
| Store/relay URL derivation | `ManagedAgentProperties.localStoreBaseUrl()` returns `""` when the internal listener has TLS enabled                                                                                                                                             | Matches the existing `server.ssl` rule: a TLS listener rejects plaintext HTTP, and callers must receive an explicit `https://` URL whose host matches the certificate's SAN.                                                                                                                                                  |
| Cleartext warnings         | Suppress the `"serves plaintext"` and `"writer credential crosses in cleartext"` warnings in `InternalSurfaceConfiguration` when internal TLS is enabled                                                                                         | Keeps warnings truthful when internal traffic is encrypted while preserving them unchanged for plaintext internal listeners.                                                                                                                                                                                                  |

## 4. Downstream Consumers and Boundaries

- `InternalSurfaceConfiguration`: configures HTTPS on the additional Tomcat connector, applies protocol/cipher/keystore/truststore options from the `SslBundle`, registers update reload handling, and keeps `RoutingFilter` port-based isolation unchanged.
- `ManagedAgentProperties`: adds `InternalServer.InternalSsl` (`bundle`, `clientAuth`), `InternalServer.isTlsEnabled()`, and updates `localStoreBaseUrl()` (used by both `session-store.base-url` and `client-files.relay-url`).
- `BrokerSecurity`: validates internal SSL settings and refuses loopback plaintext `http://` `session-store.base-url` pointing at the TLS internal port; automatically enforced in `ManagedAgentPreflight.authCheck`.
- `ManagedLocalConfiguration`: unchanged; `managed-local` requires a loopback `http://` `session-store.base-url`, so enabling internal TLS remains refused fail-closed.
- `ExternalStorageRegistrationController`: unchanged; continues requiring loopback bind, loopback local/remote address, and operator bearer token.
- `application.yml`, `configuration-descriptions.json`, and generated `docs/users/managed-agent-configuration-reference*.md`: map both new properties to environment variables and update outdated `"always plaintext"` descriptions.

## 5. Validation Plan

- **Unit tests (`InternalSurfaceConfigurationTest`, `BrokerSecurityTest`, `SessionStoreDefaultsTest`)**:
  - Plaintext non-loopback and public-TLS-only listeners still log cleartext warnings; TLS-enabled internal listener suppresses both warnings and configures `https`, `secure=true`, `SSLEnabled=true`, keystore, truststore, client-auth verification, enabled protocols, and TLS 1.2 / TLS 1.3 cipher separation.
  - Bundle update handler replaces `SSLHostConfig` on valid reload and rejects an invalid reload (missing keystore or missing truststore under mTLS) without overwriting the live config.
  - Startup/preflight refuses `ssl.bundle` without `internal-server.port`, non-`none` `client-auth` without `ssl.bundle`, invalid `client-auth` values, missing bundle, bundle without keystore, `want`/`need` without truststore, and loopback `http://` `session-store.base-url` targeting the TLS internal port.
  - `localStoreBaseUrl()` returns `""` when `internal-server.ssl.bundle` is set (both for `session-store.base-url` and `client-files.relay-url`), while leaving explicit `https://` URLs intact.
- **Full Spring Boot TLS integration test (`InternalServerTlsTest`)**:
  - Starts Tomcat with a plaintext public port (`8080`-equivalent random port) and a TLS internal port backed by a PKCS12 `spring.ssl.bundle.jks.internal` bundle (generated in-test with JDK `keytool`) with `client-auth=need`.
  - Verifies HTTPS requests succeed on the internal port (`/internal/managed-session-store/v1/...`), plaintext HTTP to the internal port fails, public routes return `404` on the HTTPS internal port, internal routes return `404` on the HTTP public port, and public routes still return `200` on the HTTP public port.
  - Verifies mTLS (`client-auth=need`): rejects a client without a certificate and succeeds with a client certificate in the server truststore.
  - Verifies live hot certificate rotation via `SslBundleRegistry.updateBundle("internal", ...)`: fresh connections succeed against the rotated server certificate, fail against the previous server certificate, and continue enforcing `client-auth=need`.
- **Configuration reference and static checks**:
  - `mvn -DskipTests clean process-classes` + `node scripts/generate-managed-agent-configuration-reference.mjs --check`.
  - Focused Maven tests + `ClassSizeRatchetTest` + `ModuleArchitectureTest` + `checkstyle:check` + `spotbugs:check`.

## 6. Acceptance Criteria

- With `qwen.managed-agent.internal-server.ssl.bundle` unset, behavior is unchanged.
- With `qwen.managed-agent.internal-server.port > 0` and `qwen.managed-agent.internal-server.ssl.bundle` configured, the internal connector serves HTTPS (and optional mTLS when `client-auth` is `want` or `need`) independently of `server.ssl`, while preserving strict route isolation between public and internal ports.
- Misconfigured internal TLS fails closed at startup and in preflight.
- Generated configuration reference pages pass `--check` in both English and Chinese.
