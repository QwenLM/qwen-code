# MCP OAuth 回调取代、跨进程刷新文件锁与运行期静默续期设计

[English](mcp-oauth-lock-and-runtime-refresh.md) | [简体中文](mcp-oauth-lock-and-runtime-refresh.zh-CN.md)

**状态：** 已实现（2026-12-14）

## 问题背景

使用 OAuth 2.1 认证的远程 MCP 服务器在运行期存在三类稳定性缺陷：

1. **被取代的回调永不结束且端口硬编码为 7777**：发起新的 `MCPOAuthProvider.authenticate()` 时仅关闭旧 `activeCallbackServer` 并清除其定时器，但未 `reject` 旧 `callbackPromise`，导致被取代的流程永久挂起。`server.on('error')` 也未清理模块级活跃引用，且 `authenticate()` 先创建 `callbackPromise` 再 `await openBrowserSecurely()`，在窗口期内被取代会触发 `unhandledRejection`。此外，回调端口硬编码为 `OAUTH_REDIRECT_PORT`（`7777`），多进程并发或端口冲突时直接 `EADDRINUSE` 失败。
2. **缺少刷新并发控制且失败分支无条件删除凭据**：`MCPOAuthProvider.getValidToken()` 既无进程内单飞去重，也无跨进程文件锁。多个会话并发刷新旋转型 `refresh_token` 时会发生竞争；失败分支无条件执行 `deleteCredentials(serverName)`，会误删同伴刚刚刷新写入的新凭据，或在瞬时 5xx/网络抖动时误删仍然有效的 `refresh_token`。
3. **长连接缺少运行期透明 401 续期**：`createTransport()` 和 `createTransportWithOAuth()` 仅将一次性静态 `Authorization: Bearer <token>` 写入 `StreamableHTTPClientTransport` / `SSEClientTransport` 的 `requestInit.headers`。access token 在会话中途过期或被服务端提前吊销后，后续请求直接报 HTTP 401，只能人工重连。

## 目标

- 被取代的回调流程立即 reject 且全程零 `unhandledRejection`，`server.on('error')` 同步清理全部活跃引用，同端口取代时等待旧监听句柄关闭后再重新绑定。
- 采用两阶段启动回调服务（先 bind 再 DCR）；在未配置显式 `redirectUri` 且未提供预注册 `clientId`（走 DCR）时遇 `EADDRINUSE` 自动回退 `port: 0` 动态端口，并将实际 `redirect_uri` 贯穿 DCR、授权 URL 与换码请求；任何中间步骤失败均通过 `finally` 彻底关闭监听端口。
- 使用零新增依赖的纯 Node `fs` 文件锁与进程内单飞去重串行化 token 刷新，拿锁后 double-check 存储凭据，瞬时故障保留凭据，不可恢复吊销错误执行 compare-before-delete。
- 为 HTTP 与 SSE MCP 传输层接入运行期静默续期 `AuthProvider`，在请求前或收到 401 时透明续期且严禁在运行期启动浏览器。

## 范围与边界

**本次范围：**

- `packages/core/src/mcp/oauth-file-lock.ts`：位于 `<Storage.getGlobalQwenDir()>/mcp-oauth-locks/` 的纯 Node `fs` 独占文件锁。
- `packages/core/src/mcp/oauth-provider.ts`：回调取代与清理、两阶段 bind + 动态端口回退、进程内去重、跨进程文件锁、结构化错误分类与 compare-before-delete。
- `packages/core/src/mcp/silent-oauth-client-provider.ts`：运行期静默续期 `AuthProvider` 及 `credentialsBindToConfiguredUrl`。
- `packages/core/src/tools/mcp-client.ts`：`createTransport()` 与 `createTransportWithOAuth()` 的最小传输层接线。

**非本次范围 / 后续工作：**

- 远程 SSH 或移动端 Web Shell 的浏览器回调代理（作为独立 follow-up 跟进）。
- 无关 MCP 模块（`stdio` `stderr`、`roots`、`getServerInstructions()`、`mcpJson.ts`、`mcp-client-manager.ts`）。

## 设计决策与依据

### 1. 纯 Node `fs` 跨进程文件锁（`oauth-file-lock.ts`）

- **锁键是凭据文件而非服务器名**：凭据存储是整文件读改写，两个服务器并发刷新必须共用同一把锁，否则后写者会丢掉先写者刚旋转的凭据。锁键取 `Storage.getMcpOAuthTokensPath()`，与进程内单飞键的 store-path 维度一致。
- 使用 `fs.open(lockPath, 'wx', 0o600)`（`O_CREAT | O_EXCL`）创建独占锁文件并写入 JSON 元数据 `{ ownerId, pid, hostname, createdAt }`，路径为 `path.join(Storage.getGlobalQwenDir(), 'mcp-oauth-locks', 'refresh-<sha256(tokenStorePath).slice(0,16)>.lock')`，不引入任何新 npm 依赖。
- **心跳与所有权守卫**：持锁期间通过 `.unref()` 定时器定期 `utimes` 刷新 mtime（周期 `staleMs / 3` 夹在 `50ms`–`1000ms`，默认 `staleMs = 30_000`；下限必须低于 `staleMs`，否则调用方配置的短 TTL 会在第一次心跳之前就把存活持有者判为僵死）；心跳和 `release()` 均先核对 inode 与 `ownerId`，确保失去所有权的旧持有者绝不会误删新持有者的锁文件。所有权判定有五种结果——`owned`、`owned-inode-only`、`missing`、`changed`、`unknown`——只有**确定的**不一致才会停掉心跳：某一次 tick 上的瞬时 `EMFILE`/`EIO`/`EACCES` 绝不能冻结存活持有者的 mtime 而让竞争者把锁抢走。`owned-inode-only` 覆盖「`lstat` 刚证明文件属于自己、但元数据读取失败」的情形，心跳继续刷新它：否则持续 `staleMs` 之久的读失败会把一个明明仍在临界区内的持有者老化掉。若读取以 `ENOENT` 失败则判为 `missing`：文件已消失、同伴可能已重建，仍按「还是我的」处理会让 release 路径把同伴的存活锁回拨成僵死。
- **无竞态僵死锁回收**：仅当锁超过 `staleMs` 或同主机已死进程（超过 200 ms 宽限期且 `process.kill(pid, 0)` 报 `ESRCH`）时，通过短生命期独占 `.reclaim` 闸门二次校验 inode、`mtimeMs` 与 `ownerId` 一致后才删除，避免 ABA 竞态；刚创建的半写锁文件绝不被提前抢占。主机名与宽限期两个合取项都承重：某 pid 在**本机**已死并不能说明写锁的那台主机的情况，刚写入的锁也要先给宽限期再探测其 pid。两个时钟都由持有者盖章。超前于本地时钟的时间戳会被夹到 `now`（`Math.min(rawActivityMs, now)`）：已流逝时间从 0 开始，等时钟偏移加上 `staleMs` 之后锁才老化可回收；这样崩溃的异地持有者仍会被有界回收，而时钟偏快的存活异地持有者不会被误回收。
- **闸门具备崩溃感知**：闸门写入 `{ ownerId, pid, hostname, createdAt }`。所有者在本机可证明仍存活时，获得的是锁自身的 `staleMs` 预算而非短闸门 TTL：1 秒后就丢掉存活竞争者的闸门，会让第二个竞争者在第一个仍处于回收中途时把同一把僵死锁再回收一遍，而在轮换型 IdP 上重复使用 refresh token 可能导致整个令牌家族被吊销。该上限仍是有限的，因此卡死的持有者不会永久阻塞恢复。若所有者的存活性无法探测——共享锁目录上的另一台主机，或写入元数据前就已死掉的写入者——则沿用 `min(staleMs, 1_000)`，使崩溃同伴留下的闸门不会把恢复阻塞整整一个 30 秒 TTL。闸门删除失败会记日志而非静默吞掉；闸门元数据写入失败同样记日志，并放弃本次回收（finally 仍移除闸门），避免把「写入者已死」的短 TTL 分支误加到一个仍存活的写入者身上。
- **按实例条件删除**：回收 unlink 与 release/清理 unlink 都在删除前紧邻重核实例，因为它们每一处都跨越一个 `await` 间隙，期间同伴可能已回收并重建该路径。回收路径按其已校验快照比较 inode **与** `mtimeMs`；release 与清理比较 inode **与**记录的 `ownerId`：单靠 inode 号不构成身份，因为文件系统会在删除后立即复用它，而 `mtime` 不能进入该身份，因为我们自己的心跳一直在推进它。
- **release 可重试而非一次性latch**：`release()` 先停心跳，再对 `EBUSY`/`EPERM`/`EACCES`（Windows 索引器/杀毒软件占用）重试 `unlink`，仅在成功后才置位自身。无法删除时（包括无法确认所有权的情形）把锁老化，使其立即可被回收。老化会重写**两个时钟**（元数据里的 `createdAt` 与 `mtime`）：只回退 `mtime` 是无效的，因为僵死判定把 `createdAt` 折进同一个 `max()`。并发 `release()` 共享同一个 promise。
- **延迟写失败不留孤儿**：若元数据写入后 `handle.close()` 报错（NFS `EIO`/`ENOSPC` 形态），先删除锁文件再抛出，避免留下带存活 pid、`createdAt` 极新且无心跳的锁。
- **有界等待，处处同一节奏**：使用上限退避（`20ms`–`150ms` + 抖动）等待至多 `waitMs`（默认 `15_000`），超时抛出带 `code: 'ELOCKED'` 的 `McpOAuthLockTimeoutError`。`ENOENT` 重试（锁目录被外部清理任务删除）沿用同一节奏，因此反复消失的目录不会把获取过程变成耗尽整个预算的忙循环。

### 2. 两阶段回调绑定、取代清理与动态端口回退（`oauth-provider.ts`）

- **取代与清理**：维护 `activeCallbackServer`、`activeCallbackTimeout`、`activeCallbackReject` 及串行化关闭链 `pendingCallbackClose`。新流程启动时先清空全部模块级引用并同步 reject 旧流程，随后等待真实监听中的 `http.Server` 完成关闭再绑定端口，避免 libuv 异步关闭 fd 引发同端口 `EADDRINUSE`。该等待是有界的：若 `close()` 迟迟不回调，`closeServerAndWait` 在 500ms 保护点落定，因此卡住的 server 最多让后继者延迟这么久，而不是无限阻塞。server 与 `bindSettled` promise 在 `listen()` **之前**就发布，取代流程先 await 该 promise 再关闭：bind 仍在途的流程已有打开的 fd 但 `listen` 回调尚未执行，若后继者看不到可等待的对象就会立刻绑定同端口，并对着自己被取代的兄弟报出误导性的「端口已被占用」。bind 在 `listen` 回调或 socket 错误任一路径上落定，且绑定主机始终是 IP 字面量，因此该等待不会卡在名字解析上。`waitForCallback` 在创建处立即挂 `.catch(() => {})` 消除 DCR / `openBrowserSecurely()` 窗口的 `unhandledRejection`。`server.on('error')` 通过带所有权判断的 `clearActiveCallback(server)` 同步清理全部活跃引用。
- **两个期限、一个用户窗口**：bind 时先armed一个 setup 兜底期限，使挂起的发现/DCR 不会让监听永久占用；发出授权 URL 时将其替换为面向用户的 5 分钟窗口，因此注册耗时不会从告知用户的时间里扣除。
- **单一存活谓词**：句柄暴露 `isActive()`（`!settled`），由**每一条**结束路径翻转——被取代、任一期限、绑定后的 socket 错误。授权 URL / 打开浏览器的代码块以它为门，因此在 DCR 或元数据发现期间就已结束的流程绝不会再宣告 URL 或对着已关闭的监听端口打开浏览器。
- **动态端口回退**：在 DCR 之前确定绑定策略：
  - 显式 `config.redirectUri` 且主机为**回环**（`localhost`、`*.localhost`、整个 `127.0.0.0/8` 段、`::1`）：主机先做归一化（FQDN 尾点与 `::ffff:127.0.0.1` 这类 IPv4-mapped IPv6 的十进制/十六进制写法同样属回环；非 http(s) 或无法解析的值直接报错并点名 `redirectUri`）。回环主机上的 `https:` 会被拒绝并说明 Qwen Code 不终止 TLS，避免把 https URI 宣告到明文监听器上。回环 URI 且**必须带显式且可用的端口**：非默认端口由 `parsed.port !== ''` 判定，被 WHATWG 抹掉的协议默认端口（如 `http://127.0.0.1:80/…`）则把协议换成兄弟 http(s) 协议后用同一 URL 解析器重新解析来识别，因此前导空白/控制字符以及反斜杠 authority 分隔符的归一化与校验阶段保持一致；无端口 `http` URI 会向 IdP 宣告 `:80` 而本地监听在别处，`:0` 虽能解析为显式端口但在浏览器中同样不可用，故两者都直接报错并点明缺少端口。字面回环地址按其原样绑定（`[::1]`、`127.0.0.2`）；名字型主机仍绑 `127.0.0.1`，因为把 `localhost` 交给 `listen()` 会做解析，只绑 IPv6 会拒掉 IPv4 回调。遇 `EADDRINUSE` 不回退。
  - 显式 `config.redirectUri` 且主机为**公网**：文档化的远程/云端部署是把该公网路径反向代理到 `http://127.0.0.1:7777/oauth/callback`，因此本地监听仍保持 `OAUTH_REDIRECT_PORT`，公网 URI 只进入 DCR、授权 URL 与换码请求；本地监听仍接受文档约定的本地回调路径，使代理的路径改写仍能匹配。若按公网 URI 自身端口监听，会去 bind 回环 `:443`/`:80`（非特权下 `EACCES`，root 下流程卡死），破坏该部署形态。
  - 未配 `redirectUri` 但有预注册 `config.clientId`：监听 `7777`，端口被占时给出清晰的 `EADDRINUSE` 报错。
  - 未配 `redirectUri` 且无预注册 `config.clientId`（走 DCR）：先尝试 `7777`，遇 `EADDRINUSE` 自动回退 `port: 0`（RFC 8252 §7.3）；以实际端口构造 `http://localhost:<port>/oauth/callback` 贯穿 DCR、`buildAuthorizationUrl()` 与 `exchangeCodeForToken()`。
- **无泄漏清理**：将 DCR、构造 URL、打开浏览器与 `await waitForCallback` 纳入 `try / finally { callbackServer.close(); }`，确保任何中间步骤失败都能立即关闭监听句柄并清理 5 分钟定时器。

### 3. 单飞刷新、拿锁复查与 Compare-Before-Delete（`oauth-provider.ts`）

- **进程内去重**：模块级 `inFlightRefreshes` Map 以 `${Storage.getMcpOAuthTokensPath()}\0${serverName}` 为键，将跨多个 `MCPOAuthProvider` 实例的并发刷新合并为 1 次 token 端点请求。该条目同时携带失败分类，使合并调用者拿到与发起者相同的 `'transient'` / `'revoked'` 结论，而不会把一次故障升级为交互式重新认证。
- **跨进程加锁与 double-check**：进入 `withMcpOAuthRefreshLock(Storage.getMcpOAuthTokensPath(), ...)` 后重新读取存储凭据；若另一进程已刷新并持久化有效 token（未过期且不等于 `forceRefreshIfTokenMatches`），直接返回新 token，不再发起重复刷新。
- **错误分类与 compare-before-delete**：同时解析 JSON（RFC 6749 §5.2）与 `application/x-www-form-urlencoded` 错误响应并抛出 `OAuthTokenRefreshError`。永久错误码集合为 `{invalid_grant, invalid_client, unauthorized_client, invalid_scope, invalid_request, unsupported_grant_type}`，且状态码**低于 500** 时视为不可恢复——这既覆盖 `4xx`，也覆盖「200 但响应体带 error」。`5xx` 即使带永久错误码仍归为瞬时，故故障绝不会删除有效凭据。永久性请求形态拒绝（例如服务端永远不会授予的 scope）会升级处理，而不是被无限重试。不可恢复错误时重读存储，并与本次尝试出发时的**整代凭据**比较——`refreshToken` **且** `accessToken` **且** `expiresAt`。只比 refreshToken 不够：非旋转型 IdP 会保持它不变，同伴刚刷新的凭据会被误判为「未被改动」而被删除。若整代已变化且存储 token 可用，则保留并返回。
- **写回前在响应之后重核代际**：交互式重新认证不持刷新锁，因此令牌端点应答期间可能落入更新的代际。保存前重读存储，代际已变则跳过写入并返回仍可用的当前 token，而不是把它覆盖掉。compare-before-write 与 compare-before-delete 共用**同一个**谓词，两处不会各自漂移：一旦身份新增字段而只改其中一处，就会静默重新打开丢轮换竞态。即使两代都不带过期时间，access token 仍属于该身份——运行期 401 可以强制刷新一个永不过期的 token，此时 `refreshToken` 与 `expiresAt` 都相等，access token 是唯一的判别项。
- **持锁刷新带期限**：刷新 `fetch` 携带 `AbortSignal.timeout(10_000)`，低于 15 秒的锁等待预算。由于锁以那一个共享令牌文件为键、而心跳会无限期保持它新鲜，被打洞（黑洞）的令牌端点否则会饿死本机所有进程、所有服务器的刷新——在这把锁存在之前，卡住的刷新只阻塞它自己的调用方。期限被归类为 `'transient'` 而非 `'revoked'`，因此只是慢的端点绝不会删掉有效的授权。
- **在受保护路径上降级而非抛出**：`getValidToken()` 对锁竞争、锁基础设施故障与刷新失败返回 token 或 `null`。锁失败后的恢复读取、compare-before-delete 读取与 compare-before-delete 删除都有保护——加密后端在文件损坏、keychain 不可用或条目已不存在（文件后端抛 `No credentials found`）时会抛错；删除路径上存储不可读或删除失败时仍报 `'revoked'`，因为端点的结论已经拿到。该契约仅限这些路径：最初的守卫前凭据读取与每请求的 `tokens()` 读取未加包装，后端在那里抛错仍会 reject。锁竞争**与**锁基础设施故障（锁目录 `EACCES`/`EROFS`/`ENOTDIR`、`EMFILE`）都记日志并降级为一次实时重读，然后返回 `null`——绝不向上抛出，因为被 reject 的 promise 正是 `inFlightRefreshes` 保存的那个，所有合并调用者都会继承它，并在 SDK 每请求的 `token()` 里暴露原始文件系统错误。
- **面向调用方的失败分类**：`GetValidTokenOptions.onRefreshFailure` 上报 `'transient'` 与 `'revoked'`，使运行期调用方能区分「稍后重试」与「需重新认证」。`GetValidTokenOptions.credentials` 接受已加载的快照，使每请求调用方只读一次存储（macOS 上即 keychain）而非两次；拿锁后的重读仍是实时读取。`GetValidTokenOptions.lock` 暴露锁参数，使竞争处理可被测试。

### 4. 运行期静默续期提供方（`silent-oauth-client-provider.ts` 与 `mcp-client.ts`）

- 实现 `@modelcontextprotocol/client` v2 的 `AuthProvider`（`token()` + `onUnauthorized(ctx)`）并暴露 `tokens()` 与 `redirectToAuthorization()`；刻意不实现 `clientInformation()`，避免 v2 传输层通过 `adaptOAuthProvider()` 走 SDK 内置 `auth()` 而绕过本地文件锁、URL 绑定校验和持久化 `tokenUrl`。
- `tokens()` 先执行 `credentialsBindToConfiguredUrl()` 校验（fail-closed），再委托 `MCPOAuthProvider.getValidToken()`。
- `onUnauthorized(ctx)` 调用 `getValidToken(..., { forceRefreshIfTokenMatches: rejectedToken })` 处理服务端提前吊销或时钟偏移；重新拿到 token 后调用 `onAuthRecovered()`，清除先前某次尝试留下的 `setMcpOAuthRequirement` 标记。对带登录的传输，Streamable HTTP 兼容 fetch 不再设置该标记：第一个 401 可能只表示 token 需要续期，只有 SDK 重试之后仍然返回的 401 才会设置它。其 401 凭据读取同样受保护：存储抛错（文件损坏或 keychain 不可用）时记警告并调用 `redirectToAuthorization()`，设置 `setMcpOAuthRequirement` 标记并抛出 `McpOAuthReauthRequiredError`，而不是暴露一个没有需认证标记的原始存储错误。
- **有界的陈旧兄弟吸收**：当某次刷新产出的 token 已成为当前 token 后，**第一次**后续 401 会被吸收而不再强制旋转（`lastRefreshedTo` + `sawUnauthorizedSinceRefresh`）；针对同一 token 的第二次 401 才升级为强制刷新。若不这样做，同持旧 token 的 N 个并发请求最多要多付 N−1 次刷新与旋转——因为 SDK 的重试会在兄弟请求的延迟 401 到达之前覆盖那个唯一的「上次发出」标量。
- **瞬时故障保持可重试**：刷新属于瞬时失败时，提供方抛出 `McpOAuthRefreshUnavailableError`（`retryable`），不改动需认证标记并保留凭据——不会让用户对一个只是暂时不可用的端点去重跑交互式授权。`tokens()` 在发送请求之前就抛出该错误，因此不会在没有 token 的情况下请求服务器，一次故障也只花一次 token POST。如果配置了 `Authorization` 以外的请求头，则改用这些请求头发送请求；此时得到的 401 或 403 同样按这种暂时性故障上报。
- `redirectToAuthorization()` 严禁启动浏览器，而是调用 `onAuthRequired(wwwAuthenticate)`（触发 `setMcpOAuthRequirement`）并抛出 `McpOAuthReauthRequiredError`。
- `createTransport()` 与 `createTransportWithOAuth()` 为 `StreamableHTTPClientTransport` 与 `SSEClientTransport` 统一传入 `authProvider: SilentMcpOAuthClientProvider`（包括仅配 `url` 且 `oauth.enabled: true` 的 SSE 服务器在授权成功后经同一重试构造器建立 SSE 传输），剥离 `requestInit.headers` 中陈旧的静态 `Authorization` 头，保留其他自定义头与兼容 `fetch`，并保持 `agentPluginV1` 服务器的 `requestInit.redirect = 'manual'` 守卫。

## 约束与风险

- **锁文件目录**：派生自 `Storage.getGlobalQwenDir()`；测试中必须通过隔离 `QWEN_HOME` 保证不写入真实 `~/.qwen`。
- **外部写者与旋转 refresh token**：同 `QWEN_HOME` 下的 Qwen Code 进程由文件锁互斥，外部进程并发旋转时由 compare-before-delete 防止误删新凭据。
- **401 重试次数上限**：`@modelcontextprotocol/client` v2 在 `onUnauthorized()` 返回后仅自动重试一次；若刷新后的新 token 仍返回 401，传输层直接抛出 `SdkHttpError`（`401`），不会死循环。
- **刻意权衡——一次请求的升级延迟**：`AuthProvider.onUnauthorized` 拿不到失败请求所用 token 的身份，因此在该入口处「兄弟请求的延迟 401」与「刚刷新出的新 token 被真实拒绝」无法区分。吸收第一次正是消除按兄弟数量旋转风暴的手段；代价是当**刷新后的** token 本身被吊销时，那一次调用会在传输层自己的重试上失败，而清晰的需重新认证结论在下一次调用给出。两种行为都有用例钉住。
- **公网 redirectUri 依赖反向代理**：Qwen Code 不终止 TLS。公网 `redirectUri` 只有在其回调路径被代理到本地监听端口时才可用，用户与开发者 MCP 文档均已说明。

## 验证计划与验收标准

- **回调取代与错误清理**：同端口两次并发 `authenticate()` 在首个挂起于 `openBrowserSecurely()` 期间立即 reject 首个且全程零 `unhandledRejection`，第二个顺利完成；`server.on('error')` 立即清除 5 分钟定时器与活跃状态。
- **动态端口回退**：预占 `7777` 后 DCR `authenticate()` 自动绑定空闲端口，且 DCR、授权 URL 与换码请求使用同一动态 `redirect_uri`；DCR 返回 500 时立即释放绑定端口；预注册 `clientId` 或显式 `redirectUri` 撞端口拒绝回退并报清晰 `EADDRINUSE` 错误。
- **刷新并发与凭据保护**：进程内双实例与跨进程双子进程面对旋转型 token 服务器仅发 1 次刷新请求；竞争写入新 token 后旧尝试 `invalid_grant` 保留新凭据；HTTP 503 与网络异常保留凭据；无竞争时，任何永久码（`invalid_grant`、`invalid_client`、`unauthorized_client`、`invalid_scope`、`invalid_request`、`unsupported_grant_type`）配低于 500 的状态——**包括 `200` 响应体里带该码**——都会清理凭据，而 `5xx` 即使带同一个码仍属瞬时。
- **运行期 401 端到端**：面对真实本地 Streamable HTTP 与 SSE MCP 服务器及 mock OAuth token 服务器，首次 `tools/call` 使用 `tok-1` 成功；吊销 `tok-1` 后下一次 `tools/call` 自动刷新为 `tok-2` 透明成功、零浏览器启动并清除 `mcpServerRequiresOAuth`；随后吊销 `refresh_token` 时被吸收的那次调用不额外旋转，下一次调用升级为 `McpOAuthReauthRequiredError`、标记 `mcpServerRequiresOAuth` 且零浏览器启动。若 token 端点返回 503，则改为抛出可重试错误、标记保持未设置且凭据完好。
- **公网反向代理绑定**：公网 `https://…/oauth/callback` 使本地监听保持在 `OAUTH_REDIRECT_PORT`，而公网 URI 出现在 DCR 与授权 URL 中；显式回环端口仍被尊重。
- **罕见交错加固**：黑洞令牌端点在等待预算内释放全店锁，同伴随即取得；取代在途 bind 的后继者会停等至 fd 落定，然后成功绑定同端口；停滞但仍存活的本机回收闸门能撑过短闸门 TTL，却在超过 `staleMs` 后仍被丢弃；无法探测所有者或元数据不可读的闸门按短 TTL 丢弃；回收与 release 的 unlink 都不会删掉同伴在停滞期间重建的锁；持续的元数据读失败仍保持存活的 inode 已验证持有者新鲜并继续排斥竞争者；反复消失的锁目录只产生有界次数的获取尝试而非忙循环。
- **守卫级变异见证**：上述每一处加固都由「单独移除或放宽该守卫即变红」的用例钉住（含 `:0` 与回环 `https:` 的回环端口条件、按解析结果判定的显式端口（含前导空白与协议默认端口）、整代比较及其 access token 子句、compare-before-delete 读取与删除的保护、401 凭据读取保护、心跳 `unknown` 与 `owned-inode-only`、未来时间戳钳制、EPERM pid 探测、release 重试、回收与 release 的按实例条件删除（含记录所有者身份）、存活闸门规则及其有限上限、闸门 TTL、闸门独占选举、主机名与宽限期合取项、`ENOENT` 退避节奏、刷新 fetch 期限、在途 bind 发布、`clearActiveCallback` 所有权、`isActive`、锁故障降级、锁超时降级、快照复用、陈旧兄弟吸收、瞬时分类、完整端点绑定、尾斜杠归一化、SSE OAuth 重试分支、带真实 header 的静态 bearer 剥离断言，以及代理插件重定向合取项）。
- **仓库门禁**：`npm run build`、`npm run typecheck`、ESLint、`scripts/tests/ts-file-size-ratchet.test.js`、diff 级测试文件体积门禁及全部 MCP 单测/端到端测试均通过。
