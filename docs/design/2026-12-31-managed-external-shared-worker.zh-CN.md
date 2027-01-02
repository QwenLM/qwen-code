# 一个 external Worker 进程服务多个 Workspace

[English](2026-12-31-managed-external-shared-worker.md) | [简体中文](2026-12-31-managed-external-shared-worker.zh-CN.md)

状态：第 1 到 6 步和第 8 步已实现，见[结果](#结果)。日期：2026-12-31。代码事实基于 main（`d5aa63819a`）核对。Issue：#23473。

## 问题

一个 external Worker 进程只能服务一个 Workspace。如果部署方给用户一个容器，里面有多个项目，那么每个项目都需要一个 Worker 进程、一个端口和一个 endpoint。这些项目属于同一个用户，也在同一台机器上，却不能共用进程。

[本地池](2026-12-27-managed-physical-worker-pool.zh-CN.md)（#22734）已经能在一个进程里运行最多 16 个 Workspace，但只适用于 Broker 自己启动的 Worker。它拒绝 external Worker 和扩展包。

## 术语

- **绑定（binding）：** Broker 的记录，表示一个 Workspace 运行在一个 Runtime 上。它有自己的 lease 和 token。
- **槽位（slot）：** 共享 Worker 进程中服务一个绑定的部分。
- **Provider：** 部署方的服务，替 Broker 启动和停止容器。
- **池 token：** 只有 provider 和 Worker 知道的密钥，provider 用它添加槽位。
- **独立 Worker：** 只服务一个绑定的 Worker 进程，即现在的方式。

## 目标与非目标

- 两个存储注册各自独立的 Workspace，在同一个 Worker 进程里同时运行 Turn，并支持扩展包、Hook 和 MCP server。
- 每个请求只到达自己的绑定。一个注册出问题，不影响其他槽位。
- 一个 Workspace 可以在其他 Workspace 工作时 drain。
- 进程重启后，所有 Workspace 都能继续，与独立 Worker 一致。
- 没有启用共享的部署不受影响。
- 非目标：多个 Workspace 共用一份存储注册。那是 #23044。
- 非目标：同一进程内 Workspace 之间的安全防护。见[信任](#7-信任)。
- 非目标：在使用过程中把 Workspace 在共享 Worker 和独立 Worker 之间迁移。

第一版只共享以 `developer-process-group` 模式运行扩展包、且为 workspace 隔离的 Worker。只有文件功能的 Worker、session 隔离的 external Shell、cgroup 模式和 private root 继续使用独立 Worker。共享 Worker 用 `managed_runtime_pool_profile_unsupported` 拒绝它们。

## 部署方要注册什么

每个项目仍然有自己的存储注册。对持久存储，注册的 owner 由 `providerId` 和 `physicalKey` 得出，跨所有租户唯一。因此同一容器里的两个项目需要两个不同的 `physicalKey`。值相同时，第二个注册会失败，返回 `409 alias_conflict`。

| 字段                | 项目 A                | 项目 B                | 规则                 |
| ------------------- | --------------------- | --------------------- | -------------------- |
| `tenantWorkspaceId` | `ws-a`                | `ws-b`                | 与 Workspace ID 相同 |
| `physicalKey`       | `vol-1.project-a`     | `vol-1.project-b`     | 同一 provider 内唯一 |
| `aliasPath`         | `/tenant-1/project-a` | `/tenant-1/project-b` | 跨所有租户唯一       |
| `mountRoot`         | `/projects/a`         | `/projects/b`         | 不能互相包含         |

key 标识的是目录，而不是某次注册。同一目录必须始终使用同一个 key，否则可能有两个 owner 同时写入，而服务端发现不了。

## 设计

```
Broker ── provision, observe ──> Provider ── 写 contexts/<name>/，register ──┐
   │                                                                         v
   └────────── 一个 endpoint，每个绑定一个 token ──────────────> Worker 进程
                                                               槽位 A │ 槽位 B
```

第 1 到 6 步不需要改 Broker。在它看来，只是多个绑定恰好有相同的 endpoint。

### 1. 每个绑定一个目录

provider 用现有参数启动 Worker：`--container-boot <pool>/boot.json --port <port>`。这个文件是池 boot 文档，与本地池相同，只多了租户：

```json
{
  "type": "pool-boot",
  "version": 1,
  "token": "<pool token>",
  "physicalWorkerId": "<id>",
  "physicalWorkerIncarnation": "<id>",
  "tenantId": "<tenant>"
}
```

每个绑定在它旁边有一个私有目录（`0700`），里面是独立 Worker 现在就会收到的两个文件：

```
<pool>/boot.json
<pool>/contexts/<name>/boot.json           来自 provision 请求
<pool>/contexts/<name>/registration.json
<pool>/contexts/<name>/drained.json        由 Worker 写入，见第 5 步
```

`<name>` 为 1 到 128 个字符，只能用 `A-Z a-z 0-9 . _ -`，并以字母或数字开头。可以用 `provisionRequestId` 的哈希。provider 先用以点开头的名字写好目录，再重命名，这样 Worker 不会读到写了一半的目录。

`<pool>` 本身也是私有目录（`0700`）。如果缺少 `contexts`，Worker 会创建它。

Worker 只开一个端口。publication 路由本来就在主端口上，所以不需要第二个 publication 端口。

### 2. Provider 添加槽位

对新绑定，provider 写好目录，再调用本地池现有的路由：

```
POST /internal/managed-runtime-pool/v1/contexts/register
Authorization: Bearer <pool token>
{ "protocolVersion": 1, "context": "<name>" }
```

请求里是名字而不是路径，所以拿到池 token 也不能让 Worker 读取其他文件。Worker 对目录的检查与现在独立启动时完全相同，然后建立槽位。

- **下一个 generation。** 扩展缓存比绑定活得更久。一个绑定第一次注册时，Worker 会清除该 Workspace 的 Session 在之前绑定下的安装记录。Session 会用缓存里的归档重新安装。
- **重复请求。** 同一个名字得到同样的应答。应答丢失后，provider 重新调用即可。
- **同一身份一次只处理一个。** 目前同一身份的两个重叠注册会各建一个槽位，再丢弃一个。有扩展包时这很危险：后一个可能把前一个的进程 ledger 当成旧进程留下的，从而停掉它的命令。现在后一个请求会等前一个完成。
- **目录重叠。** 如果 `mountRoot` 与某个存活槽位的相同，或互相包含，返回 `409 managed_runtime_pool_mount_conflict`。正在进行的注册也算在内。目前的存储注册不检查这一点。
- **被拒绝的绑定。** 租户不同返回 `409 managed_runtime_identity_conflict`，已 drain 的绑定返回 `409 managed_runtime_pool_drained`（第 5 步）。目录不存在、不完整或不是私有目录，返回 `400`。
- **上限。** 一个进程最多 16 个存活槽位。再多则返回 `503 managed_runtime_pool_full`，由 provider 另起一个进程。

只有注册成功后，provider 才能对该绑定返回 `RUNNING`。

### 3. 槽位拥有什么

每个槽位有自己的 mount、已安装的 context、文件历史、publication 通道、进程 ledger、Hook、MCP 连接和终端。ledger 所在目录由租户、Workspace、Runtime 和 generation 得出，所以虽然所有槽位使用同一个扩展缓存目录，两个槽位也不会共用 ledger。

以下内容属于进程，由所有槽位共用：

- `HOME`、环境变量、系统用户和内存。
- Broker 尚未拉取的后台命令输出的 64 MiB 上限。目前每个注册表各有一份上限，16 个槽位就会允许 1 GiB。槽位改为共用一份。「空的 outbox 总能放入一条」这条规则保证一个槽位不会卡住另一个。

请求通过 token 找到槽位，槽位再像现在一样检查 lease、generation 和 mount。

### 4. 进程原地重启

**Worker 先从目录恢复所有槽位，再打开端口。**

这是原型促成的改动。最初的方案依赖 provider：Worker 空着启动，provider 返回 `UNKNOWN`，Broker 调用 `reattach`。这行不通：

- Session 取得 Runtime 时，Broker 只调用 `observe`。收到 `UNKNOWN` 后，它以 `503 runtime_external_unavailable` 让 Turn 失败，不会调用 `reattach`。
- 从进程启动到槽位恢复之间，Worker 对该槽位的调用返回 `401`。Broker 会把这个调用记为 `UNKNOWN`，尽管它从未开始。如果端口还没打开，连接会失败，Broker 记为 `not_started`，这才是对的。

有了自行恢复，容器自己重启时不需要 provider 帮忙，与独立 Worker 一致。每个槽位处理自己的 ledger，所以旧进程的命令按 Workspace 分别停止并确认已结束。

某个槽位可能恢复失败，例如 mount 不存在。其他槽位照常启动，Worker 会在错误输出里写一行，包含该绑定的名字。它仍然知道这个槽位的 token，所以能代它应答：

- attest 返回 `503`，Broker 稍后重试。如果返回 `401` 或 `409`，Broker 会当作身份不符的证据，锁住这个绑定，直到有人工处理。
- 其他调用返回现有的 `409 managed_context_unavailable`，Broker 记为 `not_started`。

原因消除后，provider 可以重新注册这个槽位。只有 boot 文档无法读取的目录没有已知的 token，对它的调用返回 `401`。

### 5. Drain

Broker 仍然用绑定的 token 发送 `stop-drained`。目前它只阻止新工作：旧 lease 仍能通过 attest，而且进程重启后会忘记这次 drain。共享进程还要继续服务其他 Workspace，所以这一点更重要。因此：

1. Worker 在应答 `drained` **之前**，先把证明写入 `drained.json`。如果写不进去，就返回 `unknown`。
2. 从此以后，这个 token 除了 `stop-drained` 什么都不能用，而 `stop-drained` 返回同一份证明。
3. Worker 关闭该槽位的终端和 MCP 连接。该槽位不再占用名额，它的目录可以给新绑定使用。
4. 重启后的 Worker 不再服务带有 `drained.json` 的目录，只返回保存的证明。它先读完所有这类目录，再启动任何槽位，所以身份相同的另一个目录不能让已 drain 的绑定重新运行。注册这样的目录会得到 `409 managed_runtime_pool_drained`。如果 `drained.json` 无法读取或内容不完整，这个绑定按恢复失败处理（第 4 步），同样不会被服务。

Broker 释放绑定后，provider 用现有的 unregister 路由移除槽位，并删除这个目录。

### 6. 容器已消失，或 provider 不确定

- 只要进程没有运行，provider 就返回 `STARTING` 或 `UNKNOWN`。进程可能回来时，绝不返回 `GONE`。
- 平台确认容器永久消失后，provider 为每个绑定返回一份 [termination 记录](2026-12-27-managed-external-worker-termination.zh-CN.md)，其中是该绑定自己的 ID。现有的恢复流程随后按 Workspace 分别执行。
- provider 重启后必须能自己找回绑定，来源可以是这些目录，也可以是它自己的存储。对独立 Worker 本来就是如此，因为取得 Runtime 时只调用 `observe`。

### 7. 信任

所有槽位以同一个操作系统用户运行。项目 A 里的命令可以读取项目 B 的文件，也能读取含有所有槽位 token 的 boot 文档。槽位防的是失误，不是攻击。

- **provider 必须只把同一用户的项目放进一个进程。** boot 文档里没有用户信息，Worker 无法检查。
- Worker 检查租户：boot 文档的 `tenantId` 与池 boot 不同时拒绝。
- 进程崩溃或堆内存耗尽会结束所有槽位。16 个槽位的上限限制了影响范围。

### 8. 释放空闲槽位

没有这一步时，共享绑定只能随存储一起释放，或在确认终止后释放。所以单独 drain 的 Workspace 拿不到新的 Runtime。

释放由部署方发起，没有定时器，因为与确认终止后一样，释放后之前 Turn 的改动将无法撤销。这一步也不急：多 15 个空闲槽位只多用约 6 MiB。需要它的场景是一个进程用满 16 个槽位，或要停掉空闲 Session 的 MCP 进程。

```
POST /internal/managed-workspaces/v1/workspace:release-external
Authorization: Bearer <operator token>
X-Qwen-Tenant-Id: <tenant>
{ "workspaceId": "<id>", "provisionRequestId": "<id>" }
```

`provisionRequestId` 就是该槽位 provision 请求里的那个值。它指定一个 generation，所以重复请求不会影响下一个 generation。

1. **检查。** 只有当该 Workspace 的所有 Session 都没有进行中的 Turn、待处理的调用、后台任务、终端、排队的消息、未完成的操作和暂存输出时，Broker 才开始 drain。否则返回 `409 workspace_busy`，什么都不改变。现有的空闲检查只覆盖 session 隔离的本地 Runtime，所以这是一条新规则。它在开始 drain 的同一事务里执行，并持有这些 Session 的锁。接受 Turn 时用的是同一把锁，所以一个 Turn 要么被检查看到，要么发现绑定正在 drain，并等待下一个 generation。
2. **Drain。** Worker 返回证明（第 5 步）。Broker 把它记为证据，位置与 termination 记录相同。绑定变为 `RELEASED`，存储可以给下一个 generation 使用。应答是 `200 {"released":true}`。
3. **Session 迁移。** 带扩展包的 Session 绑定在它的 generation 上，只有 Broker 报告该 generation 已终止时才会迁移。drain 证明与 termination 记录说明的是同一件事：这个 generation 不会再有任何写入。Broker 对两者给出相同的应答，Harness 不需要改动。
4. **下一个 Turn。** Broker provision 一个新的 generation，provider 添加一个新槽位。

**释放中断时**，绑定停在 `DRAINING`，例如 server 重启或 Worker 没有应答。调用方会收到 `503`，重复请求即可。Session 的下一个请求也会完成这次释放，所以没有人重试时，Workspace 也不会一直卡住。释放不会退回 `READY`，因为 Worker 可能已经停止。

如果 Worker 还留有 Broker 从未取走的 Shell 输出，它就给不出 drain 证明，例如这个调用已经被放弃。数据库里的检查不能发现所有这类情况。原地重启进程就能解除，因为 Worker 只在内存里记录这些输出。否则要由 provider 的 termination 记录结束这次释放。

**限制**，都与确认终止后相同：子 Session 仍绑定在原来的 generation 上，会以 `409 runtime_binding_changed` 被拒绝。Broker 只释放 external Worker 的共享绑定，其他绑定一律返回 `404 runtime_binding_not_found`。

## 对 provider 的约定

1. 一个共享进程只对应一个用户、一个租户和一个扩展缓存目录。
2. 先完整写好目录，再注册，最后才返回 `RUNNING`。
3. 绑定释放或确认终止之前保留目录，之后删除它，否则重启后的 Worker 会再次服务它。释放请求（第 8 步）成功应答后就可以删除。里面有密钥，所以目录保持 `0700`，文件保持 `0600`，并放在所有 `mountRoot` 之外。
4. 在容器的整个生命周期内保持端口和 endpoint 不变。
5. 调用池路由时使用 HTTP/1.1。Java 的默认客户端会尝试升级到 HTTP/2，而 Worker 把所有升级请求都当作终端连接，返回 `401`。

## 备选方案

- **重启后由 provider 重新注册所有槽位。** 不作为唯一途径：在它完成之前，调用会记为 `UNKNOWN`；容器自己重启时也会一直不可用。
- **取得 Runtime 时看到 `UNKNOWN`，由 Broker 调用 `reattach`。** 这对丢失状态的 provider 有帮助，但会改变所有 external Worker 的取得流程，也不能消除 `401` 的空档。
- **由 Broker 注册槽位。** 它需要持有池 token，并增加一套与 Worker 之间的协议。provider 本来就会收到 boot 文档。
- **在注册请求里携带完整 boot 文档。** 本地池就是这样做的。但这样 Worker 重启后无法恢复槽位。

## 结果

用例使用真实的 server、Harness、Worker 和 MySQL 8.4，以及一个 provider 桩。两个 Workspace 都使用带 MCP server 和命令 Hook 的扩展包。最后四行直接驱动 Worker，不经过 server。所有用例通过。

| 用例                                     | 结果                                                                                                                  |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| A 和 B 同时运行 Turn                     | 两者的进程 ID 相同。同一个相对文件名返回各自项目的内容。Shell、Hook 和 MCP server 在各自的 `mountRoot` 下运行         |
| 用 A 的 lease 配 B 的身份                | `409`。过期的 generation 和不同的 mount 也是。错误的 lease epoch，以及 A 的 token 配 B 的 lease，都以 `4xx` 拒绝      |
| 注册失败                                 | `400`，另一个槽位能运行下一个 Turn                                                                                    |
| B 的命令运行时 drain A                   | A 立即得到 `401`，B 完成并在同一进程里再运行一个 Turn。重启后 A 仍然得到 `401`                                        |
| A 的命令运行时强杀进程                   | 两个 Workspace 都能继续，不需要 provider 调用。A 的命令被停止，调用记为 `ABANDONED`，只运行过一次，A 能接受下一条消息 |
| provision 应答丢失，随后 server 重启     | provider 会再次收到请求。两个 Workspace 在同一进程里继续，仍是两个槽位                                                |
| 容器被删除并确认终止                     | 两个 Workspace 都在新容器里继续，各自使用新槽位和下一个 lease epoch                                                   |
| B 的命令运行时释放空闲的 A               | 释放 B 被拒绝，返回 `409 workspace_busy`。A 在下一个 Turn 得到新槽位。B 正常完成，全部在同一进程里                    |
| 释放时 Worker 无响应，随后两者都重启     | server 和 Worker 进程都重启。A 的下一个 Turn 完成这次释放，并在新槽位里运行                                           |
| 某个槽位无法恢复                         | 另一个槽位正常工作。attest 返回 `503`，其他调用返回 `409 managed_context_unavailable`，重新注册后恢复正常             |
| 16 个槽位                                | 第 17 个被拒绝，drain 一个之后被接受。已 drain 槽位的目录可以给新绑定使用                                             |
| 目录重叠，包括同时注册                   | 恰好一个被接受                                                                                                        |
| 带 16 个存活槽位和 2 个已 drain 槽位重启 | 185 ms 后打开端口，没有槽位时为 82 ms（各测一次）。已 drain 的槽位仍返回原来的证明                                    |

内存（PSS，Linux arm64 和 Node.js 24，各测一次；「运行 Turn 之后」的几行来自原型）：

| Worker 进程                              | 内存           |
| ---------------------------------------- | -------------- |
| 1 个 / 16 个空闲槽位，没有 Session       | 55 / 61 MiB    |
| 独立，一个 Workspace，运行 Turn 之后     | 119 和 124 MiB |
| 共享，两个 Workspace，运行 Turn 之后     | 141 MiB        |
| 另加一个 Session 的 MCP server，两者相同 | 约 30 MiB      |

所以每多共享一个 Workspace，大约节省 100 MiB。MCP server 的开销与之前相同。

空闲检查在 H2 和 MySQL 8.4 上都有测试。一个用例逐条验证它的条件，另一个用例在释放开始时正好接受一个 Turn。

没有覆盖：高负载下的共用输出上限。单元测试只证明所有槽位使用同一份上限。

## 交付

1. 本设计和 Worker（第 1 到 6 步），包括单元测试和五个真实进程用例。
2. 释放空闲槽位（第 8 步），包括 SQL 测试和两个真实进程用例。它改动 Broker 并增加运维路由，不需要改表结构。

## 验收

- 两个分别注册的 Workspace 在同一进程里同时运行 Turn，读取同名但内容不同的文件，并在各自目录里使用 Shell、Hook 和 MCP。
- lease 配其他身份、过期的 generation 或不同的 mount 时被拒绝。注册失败后其他槽位仍可使用。
- B 运行 Turn 时 drain A。A 的旧 lease 失效，重启后依然失效。B 完成并在同一进程里再运行一个 Turn。
- 空闲的 Workspace 可以按请求释放，它的 Session 在新槽位里继续。正在使用的 Workspace 不会被释放。中断的释放由下一个请求完成。
- provision 应答丢失和 Broker 重启都不会产生第二个槽位。
- 崩溃后，每个 Workspace 根据自己的 ledger 处理。没有命令运行两次。
- 不支持的 profile 以自己的错误码被拒绝。独立 Worker 和本地池通过现有测试。

## 待确认

1. 每个部署能否为每个项目提供独立且稳定的 `physicalKey`？这不影响设计，只影响谁能使用它。
2. 存储属于容器，还是属于比容器活得更久的卷？由容器 ID 得出的 key，在容器替换后会指向另一份存储。
