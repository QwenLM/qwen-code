# `/verify-pr` 无网卡 MicroVM 宿主依赖白名单网关（vsock 端口 55）设计

[English](2026-11-28-verify-pr-vm-dep-gateway.md) | [简体中文](2026-11-28-verify-pr-vm-dep-gateway.zh-CN.md)

**状态：已实现并完成验证（基于 Phase 3A–3B 推进 Phase 3C）。日期：2026-11-28。**

## 1. 背景与目标

按分层 microVM 总设计（`2026-11-23-verify-pr-tiered-microvm.md`）的 D3 原则，高安全验证 guest 不配默认网卡，仅通过宿主托管的固定能力端点通信：

- 端口 52：产物收集器（`verify-pr-vm-collector.mjs`）
- 端口 53：只读轮次输入 manifest 与双 OID Git bundle（`verify-pr-vm-channel.mjs`）
- 端口 54：单轮受限模型代理（`verify-pr-model-proxy.mjs`）
- **端口 55（本阶段）：** 只读依赖白名单网关（`verify-pr-vm-dep-gateway.mjs`）

在端口 55 落地前，无网卡 guest 无法从受信任镜像拉取 npm、Maven 或 Playwright 浏览器依赖。Phase 3C 实现宿主依赖白名单网关并全链路接通 `channel`、`guest-vsock.py`、`runner`、`guest-runner.py`、`guest-workload.py` 与 `vm-local`，同时保持既有 3 端口离线流程 100% 向后兼容。

## 2. 安全要求（D3 与 §12.4）

1. **只读固定能力，绝不做任意代理：**
   - 仅接受不带请求体的 `GET` 与 `HEAD`（`POST`、`PUT`、`PATCH`、`DELETE`、带请求体的 `GET`/`HEAD`、`CONNECT` 与 `Upgrade` 隧道一律以 `405` / `400` / `403` 拒绝）。
   - 仅允许访问显式配置的受信任只读镜像（默认涵盖 npm/npmmirror/Maven/Playwright 官方镜像）及其白名单重定向域名。
   - 转发时一律剥离 `Authorization`、`Proxy-Authorization`、`Cookie` 敏感请求头及动态 `Connection` hop-by-hop 响应头。
2. **单轮令牌、销毁吊销与产物脱敏：**
   - 提供免鉴权 `/__health`（返回单轮 `nonce`，不触达任何外网）与路径令牌路由 `/t/<token>/<route>/<path>`（及可选经 `Proxy-Authorization`/`X-Qwen-Dep-Token` 鉴权的白名单绝对 URI `GET`/`HEAD`）。路径令牌天然兼容 `npm_config_registry`、Maven 镜像与 `PLAYWRIGHT_DOWNLOAD_HOST`，无需向 PR 可读的 `.npmrc` 写入凭据；转发上游前会剥离 `/t/<token>` 前缀，且 `guest-workload.py` 会从全部收集报告、汇总与 agent 日志中擦除单轮模型/依赖令牌（含跨尾部截断边界出现）。
   - 复用与 `verify-pr-model-proxy.mjs` 相同的宿主 `tokenFile` 吊销机制（入口与每次重定向跳转前均复查；一旦标记 revoked、文件缺失、为符号链接或畸形即 fail-closed 拒绝）。
3. **在 VM 外部强制校验端口、全部解析地址、重定向与 DNS rebinding：**
   - 默认强制 `https:` 与端口 `443`（明文 `http:` 与 `unsafeDisableIpGuardForTest` 仅用于进程内回环单元测试夹具，绝不通过 CLI 或环境变量暴露）。
   - 拒绝在主机名白名单中使用裸 IP 字面量，规范化大小写与尾点，每跳仅做一次 `dns.lookup(hostname, { all: true, verbatim: true })`。
   - 若返回的**任意一个**地址不是公网单播地址，整次请求立即 fail-closed 拒绝：
     - IPv4：`0.0.0.0/8`、`10.0.0.0/8`、`100.64.0.0/10`（CGNAT，含阿里云元数据 `100.100.100.200`）、`127.0.0.0/8`、`169.254.0.0/16`（链路本地，含云元数据 `169.254.169.254`）、`172.16.0.0/12`、`192.0.0.0/24`、`192.0.2.0/24`、`192.168.0.0/16`、`198.18.0.0/15`、`198.51.100.0/24`、`203.0.113.0/24`、`224.0.0.0/4`、`240.0.0.0/4`。
     - IPv6：`::/128`、`::1/128`、`::ffff:0:0/96`（IPv4 映射）、`::/96`（IPv4 兼容）、`64:ff9b::/96` 与 `64:ff9b:1::/48`（NAT64）、`100::/64`、`2001::/23`（IETF 特殊用途段，含 Teredo/Benchmarking/ORCHID）、`2001:db8::/32`、`2002::/16`（6to4）、`fc00::/7`（ULA，含 `fd00:ec2::254`）、`fe80::/10`（链路本地）、`ff00::/8`（组播）以及任意带 zone ID（`%iface`）的地址。
   - **免疫 DNS rebinding：** 禁用连接池（`agent: false`），通过 `node:https` / `node:http` 的自定义 `lookup` 回调直连已校验的 pinned IP，并将 TLS `servername` 锁定为白名单域名且保持 `rejectUnauthorized: true`，消除二次解析 TOCTOU 窗口。
   - **逐跳重定向校验：** 手动处理 `301`/`302`/`303`/`307`/`308`（上限 `maxRedirects = 5`），每一跳均重新执行协议、端口、白名单、一次性全地址 DNS 校验与 pinned-IP 直连。
4. **有界并发、请求、字节、时间与审计计数：**
   - 限制 `maxConnections`（默认 `16`）、`maxRequests`（默认 `500`）、`maxResponseBytes`（默认 `128 MiB`）、`maxTotalBytes`（默认 `512 MiB`）、`requestTimeoutMs`（默认 `60_000`）与 `idleTimeoutMs`（默认 `30_000`）。
   - 记录结构化审计计数与有界无密 `policyEvents`（最多 64 条），经 `depGatewayStats` 返回。

## 3. 架构与接线

- **`scripts/verify-pr-vm-dep-gateway.mjs`**：零外部依赖的宿主模块与 CLI，导出 `DEFAULT_DEP_VSOCK_PORT = 55`、`DEFAULT_ALLOWED_MIRRORS`、`isBlockedIpAddress`、`validateTargetUrl`、`resolveAndValidateHost`、`createDependencyGateway`、`parseDepGatewayArgs`。
- **`scripts/verify-pr-vm-channel.mjs` 与 `scripts/verify-pr-vm-guest-vsock.py`**：在 `verify-pr-input-v1` 上扩展可选 `depGateway: { port, token, nonce, routes }`（未启用时省略，既有 3 端口 manifest 字节保持完全不变）。
- **`scripts/verify-pr-vm-runner.mjs`**：在 Firecracker（`v.sock_<port>`）与 vfkit（`dg.sock`）启动计划新增可选 `depVsockPort`；`runHardwareRound` 新增可选 `depGateway`（启动 UDS 网关、写 `tokenFile`、写入 `manifest.depGateway`、`finally` 吊销与关闭、返回 `depGatewayStats`）。
- **`scripts/verify-pr-vm-guest-runner.py` 与 `scripts/verify-pr-vm-guest-workload.py`**：存在 `manifest.depGateway` 时，`guest-runner.py` 拉起第二个 loopback-to-vsock 桥接端口并校验 `/__health` nonce，向 `guest-workload.py` 注入 `QWEN_VERIFY_DEP_GATEWAY_URL=http://127.0.0.1:<port>/t/<token>` 与 `QWEN_VERIFY_DEP_GATEWAY_ROUTES`；`guest-workload.py` 向剥离后的 agent 环境配置 `npm_config_registry=<url>/npm`、`npm_config_replace_registry_host=always` 与 `PLAYWRIGHT_DOWNLOAD_HOST=<url>/browser`。
- **`scripts/verify-pr-vm-local.mjs`**：新增 opt-in 参数 `--enable-dep-gateway`、`--dep-npm-mirror <url>`、`--dep-allow-host <host>`（默认关闭，维持离线基线）。

## 4. 约束与风险

- 若包仓库返回的 tarball 位于独立 CDN 域名，该域名需包含在 `allowedHosts` 中；`npm_config_replace_registry_host=always` 可让同 registry 的 npm tarball 直接经由网关下载而无需篡改响应 JSON。
- 依赖网关在 Stage 5 安全验收与独立审查前保持严格 opt-in。

## 5. 验收标准

1. `isBlockedIpAddress()` 拦截全部回环、私网、CGNAT（`100.100.100.200`）、链路本地（`169.254.169.254`）、组播、保留地址、IPv4 映射 IPv6、NAT64、6to4、Teredo、ULA（`fd00:ec2::254`）与带 zone ID 地址，同时放行公网 IPv4/IPv6 单播地址。
2. `createDependencyGateway()` 拒绝非 `GET`/`HEAD` 与 `CONNECT`、无效/已吊销令牌、非白名单域名、非 443 端口、公私网混合 DNS 解析、DNS rebinding 攻击（单次解析锁定连接）、跨站/私网重定向以及超并发/请求/单响应字节/总字节配额请求，且转发上游前剥离 `Authorization`/`Cookie`/`Proxy-Authorization`。
3. `verify-pr-vm-channel.mjs`、`verify-pr-vm-guest-vsock.py`、`verify-pr-vm-runner.mjs`、`verify-pr-vm-guest-runner.py`、`verify-pr-vm-guest-workload.py` 与 `verify-pr-vm-local.mjs` 完成 55 端口端到端接线，同时保持未启用时 3 端口 manifest 字节完全不变。
4. 单元测试（`scripts/tests/verify-pr-vm-dep-gateway.test.js`）与真实 4 端口 Firecracker KVM 轮次（端口 52/53/54/55）证明 guest 内白名单镜像拉取成功、非法目标在 VM 外部被拦截，且 `verify-pr-check.mjs` 退出 `0`。

## 6. 验证证据

于 Linux `aarch64` KVM 主机完成验证（2026-11-28）：

1. **单元测试与对抗安全矩阵（`scripts/tests/verify-pr-vm-dep-gateway.test.js`）：**
   - 验证 `isBlockedIpAddress()` 拦截全部非公网 IPv4/IPv6 段（含 `100.100.100.200`、`169.254.169.254`、`fd00:ec2::254`、`::ffff:169.254.169.254`、NAT64、6to4、Teredo、zone ID）并放行公网单播 IP。
   - 验证 `validateTargetUrl()` 与 `resolveAndValidateHost()` 强制 HTTPS + 443 端口，拒绝裸/混淆 IP、userinfo 以及公私网混合 DNS 响应。
   - 验证 `createDependencyGateway()` 拒绝非 `GET`/`HEAD`、`CONNECT` 隧道、无效/已吊销 `tokenFile`（测试期间捕获并修复了布尔返回值判定缺陷）、路径穿越、非白名单重定向、重定向循环、声明与流式字节超限，转发上游前剥离 `Authorization`/`Cookie`/`Proxy-Authorization`，且每跳仅做一次 DNS 解析并锁定 IP 直连。
   - 验证完整 4 端口 UDS 端到端轮次（端口 52/53/54/55）通过 `runHardwareRound` + `guest-runner.py` + `guest-workload.py` + `verify-pr-check.mjs`。
2. **真实 4 端口 Firecracker v1.18.0 + Jailer + `/dev/kvm` 端到端轮次：**
   - 在 `/tmp` 中基于只读 `/var/lib/qwen-verify/vm/golden-node22.ext4`（未改动）派生临时 4 端口镜像，执行 `runLocalMicrovmRound({ enableDepGateway: true })`，全链路 **17.3s** 完成：
     - `guestNoNic: true`、`guestHasDepGateway: true`、`guestDepHealth.ok: true`。
     - microVM 内的发布版 `qwen` CLI（`v0.28.7`）经真实 virtio-vsock 55 端口通过 `npm_config_registry` 成功拉取 `/hello-dep`（`acceptedRequests: 1`、`bytesTransferred: 38`），同时 `/evil/x`（`403`、`unknown-mirror-route:evil`）与 `POST` 外泄（`405`、`disallowed-method:POST`）均在 VM 外部被拦截。
     - `ok: true`、`verdict: "merge-ready"`、`checkExitCode: 0`、`teardownStatus: "destroyed"`、`sourceRootfsUnchanged: true`。
3. **全量门禁回归：**
   - Prettier、ESLint、`sh -n`、`shellcheck -s sh`、`python3 -m py_compile` 与全部 18 套 `scripts/tests/verify-pr*.test.js` + `qwen-triage-workflow.test.js` 均通过。
