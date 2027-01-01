# daemon 与 ACP 子进程之间的协议包

[English](2026-12-24-acp-protocol-package.md) | [简体中文](2026-12-24-acp-protocol-package.zh-CN.md)

状态：已实施，由 [#21209](https://github.com/QwenLM/qwen-code/issues/21209) 跟踪。

基线：upstream `main` 的 `ab9567c5da5`（2026-12-24）。文中的行号、数量都以这个提交为准。

文中的三种标记：

- **【核实】** 读过基线上的代码后确认。
- **【测量】** 用脚本扫描源码文本数出来，方法见附录 C。
- **【假设】** 没有运行过任何构建、类型检查或测试，只是读代码后的判断，需要在对应的 PR 里验证。

## 问题

daemon（`qwen serve`，`packages/serve`）经 `packages/acp-bridge` 和每个工作区一个的 ACP 子进程（`qwen --acp`，现在是 `packages/cli/src/acp-integration`）通信。双方除了 ACP 标准方法，还用一批私有方法、通知和 `_meta` 字段。这些约定现在的状况：

- **名字各写各的。** 145 个在用的私有方法和通知里，41 个不在 `SERVE_*_EXT_METHODS` 两张表里，其中 27 个完全没有共享常量，子进程和 bridge 各写一遍字符串字面量；42 个名字在生产代码里以字面量出现两次以上。【测量】
- **参数和返回值没有约束。** 子进程的分发函数 `extMethodInternal`（`acpAgent.ts` 10791–17522 行）入参和返回值都是 `Record<string, unknown>`，文件里有 29 处 `as unknown as Record<string, unknown>`，几乎都在私有方法的返回处。bridge 一侧通过 `requestSessionStatus<T>`、`requestWorkspaceStatus<T>`、`invokeWorkspaceCommand<T>` 这类泛型函数调用，返回类型 `T` 由调用方自己填，serve 里甚至直接写内联类型。【核实】任何一方改了字段，另一方不会有类型错误。
- **定义所在的文件依赖旧 core。** `acp-bridge/src/status.ts` 因为一个值 import（`SkillError`）在运行时加载旧 core。`integration-tests/fixtures/mock-acp-child/agent.mjs` 为此把 `qwen/control/session/close` 手写了一份，注释里写明了原因。【核实】

之后会有另一个团队在 `packages/qwen` 里基于 Harness 内核（`packages/harness`）实现新的子进程，线上形状保持不变。`packages/qwen` 只依赖 Harness 的三个包，不依赖旧 core（`@qwen-code/qwen-code-core`）。【核实】他们需要一个不带旧 core 的地方查到每个私有方法收什么、回什么，并且能检查自己的子进程是否符合，而不必去读旧子进程的两万行源码。

## 现状

|                       | 现状                                                                                                                                                                                                                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 名字总数              | 生产代码里出现的私有方法和通知名共 174 个（另有 10 个只在测试里出现，5 个是前缀字符串）。【测量】                                                                                                                                                                                                               |
| 属于本协议的          | 145 个：daemon → 子进程的请求 106 个；子进程 → daemon 有 17 个名字只作请求、21 个只作通知；`_qwencode/start_turn` 既作请求也作通知。两端在仓库里都有实现。【测量】                                                                                                                                              |
| 不属于本协议的        | 29 个，分四类，见“清单与归属”。【测量】                                                                                                                                                                                                                                                                         |
| `SERVE_*_EXT_METHODS` | 29 + 77 = 106 个条目，其中 104 个在用，2 个只有声明。注意这 106 和上面“daemon → 子进程 106 个”只是数字相同：表里有 13 个是子进程 → daemon 方向的，而 daemon → 子进程方向另有 15 个名字不在表里。【测量】                                                                                                        |
| `_meta` 和能力键      | daemon 一侧和子进程一侧都提到的键 74 个，其中 8 个有两处以上定义，9 个没有常量。这是文本搜索的结果，步骤 3 逐个确认后是 81 个，见“清单与归属”。【测量】                                                                                                                                                         |
| 类型                  | `status.ts`（2,398 行）导出 114 个类型和接口；`bridgeTypes.ts`（4,188 行）导出 130 个类型和接口、91 个常量和函数，线上类型和 bridge 进程内类型混在一起。【测量】                                                                                                                                                |
| 对旧 core 的引用      | `acp-bridge` 的非测试代码有 29 个文件从旧 core 引用，共 85 条 import，其中 62 条是值。`status.ts` 和 `bridgeTypes.ts` 两个文件引用了 28 个旧 core 类型，见附录 B。【测量】                                                                                                                                      |
| ACP SDK               | 各方都是 `@agentclientprotocol/sdk` 0.22.1。SDK 把不认识的方法名原样交给 `extMethod` / `extNotification`，没有实现这两个函数时回 `-32601`；发出时也不改写方法名。【核实，`dist/acp.js`】                                                                                                                        |
| 其他说这套协议的代码  | `packages/channels/base`（7 个方法名和若干 `_meta` 键，自己写常量）、`packages/qwen-live`（3 个方法名）、`packages/vscode-ide-companion`（直接拉起 `qwen --acp`，调 5 个裸名方法）。前两个是对外发布的包：`channel-base` 没有 workspace 运行时依赖，`qwen-live` 只依赖同样对外发布的 `@qwen-code/sdk`。【核实】 |
| 未合 PR               | 28 个未合 PR 改了协议相关文件（2026-12-24 统计）。【测量】                                                                                                                                                                                                                                                      |

## 目标

- 一个包定义 daemon 与子进程之间的私有协议：方法名和通知名、它们的参数和返回值、属于协议的 `_meta` 键和能力键。
- 这个包不依赖旧 core，也不依赖 `acp-bridge`，`packages/qwen` 可以直接引用。
- 名字和它的参数、返回值绑在一起；任何一端和定义不一致时是类型错误。
- 一套可以对任意子进程运行的一致性用例，旧子进程先全部通过。
- 线上不发生任何变化。

## 非目标

- 客户端与 daemon 之间的协议（`_qwen/*`，SDK 和 Web Shell 使用）。本设计只保证不挡它的路，见“为客户端层留的位置”。
- 会话存储格式。daemon 通过旧 core 直接读会话文件，这是新子进程接入时的一道边界，暂定由负责新子进程的团队处理，本设计不涉及。
- 选择拉起哪个子进程的开关，以及启动参数、环境变量、工具名的适配。同样由负责新子进程的团队处理；本包的 README 记录现有约定（见附录 D）。
- 运行时校验。见“决策与理由”。
- 给旧子进程的分发函数重写类型。旧子进程只做最小改动。
- 为 Python、Java SDK 生成绑定。它们不说这一层协议。

## 设计

### 包

新建 `packages/acp-protocol`，包名 `@qwen-code/acp-protocol`，private，和 `acp-bridge` 一样打进产品 bundle。

```
packages/acp-protocol/
  package.json
  src/
    child/                 daemon 与子进程这一层
      methods.ts           方法名和通知名
      meta-keys.ts         _meta 键和能力键
      contract.ts          三张方法表和取参数、返回值类型的工具类型
      families/<家族>.ts   每个家族的参数和返回值类型
  conformance/             一致性用例，不进 dist
    child-under-test.ts    子进程的描述要提供什么
    conformance.ts         登记用例，处理不支持清单
    daemon.ts              拉起子进程并扮演 daemon
    fake-model.ts、sandbox.ts
    cases/<家族>.conformance.ts
    children/              旧子进程的描述和坏子进程
```

- **出口。** 不设根入口，`exports` 是 `"./*": "./dist/*"`，按路径引用，例如 `@qwen-code/acp-protocol/child/methods.js`。这和 `@qwen-code/serve`、`@qwen-code/settings` 的做法一致，引用方只加载自己用到的模块。`./conformance/*` 则指向源码，这样子进程的描述可以引用它默认导出的类型。
- **允许的依赖。** `dependencies` 为空。`@agentclientprotocol/sdk` 作为 `peerDependencies`，`src/` 里只允许 `import type`（`AvailableCommand`、`ContentBlock` 这类标准类型）。`src/` 不引用任何 `@qwen-code/*` 包，也不引用 `node:*`，这样以后浏览器端也能用。一致性用例在运行时需要 ACP SDK 和 vitest，列在 `devDependencies`。
- **包里放什么。** `as const` 的名字表、类型、出现在线上的版本号和上下限常量。两端必须算出同一个结果的纯函数（例如心跳间隔的钳制）可以放，其他函数不放：解析、默认值、错误类都是某一端自己的行为，留在原处。
- **怎么保证依赖不越界。** 仓库根的 `node_modules/@qwen-code/` 下有旧 core 等包【核实】，所以没声明的 import 也能解析成功，只靠 manifest 拦不住。加两道检查：`eslint.config.js` 里给 `packages/acp-protocol/src/**` 加一段 `no-restricted-imports`，禁止 `@qwen-code/*` 和 `node:*`（这个文件里已有多段同类规则）；`scripts/tests/` 里加一个测试，断言 manifest 的 `dependencies` 为空、`peerDependencies` 只有 ACP SDK（同目录的 `cross-package-contracts.test.js` 是先例）。
- **构建和测试的接入。** 包用 `scripts/build_package.js` 构建，`pnpm -r run build` 按依赖关系自动排在引用方之前。引用方（`acp-bridge`、`cli`、`serve`）和它们读 `acp-bridge` 一样从源码读它：各自 `tsconfig.json` 的 `paths`、`vitest.config.ts` 的别名、`scripts/dev.js` 生成的 loader、`integration-tests/tsconfig.json`。esbuild 读 CLI 的 `tsconfig.json`，bundle 里只有一份。包自己的 `test` 脚本只跑类型层测试、依赖检查和下文的元测试，不需要任何构建产物。
- **需要在第一个 PR 里验证的接线。**【假设】仓库里 `src` 之外提到 `acp-bridge` 的配置、脚本和 workflow 文件约 40 个，第一个 PR 逐个过一遍。其中两处已知要改：SDK 的类型打包（`packages/sdk-typescript/scripts/build.js` 在第 588 行断言产物里不残留 `@qwen-code/(sdk-protocol|acp-bridge|qwen-code-core)`，新包要加进这条断言；`dts-bundle-generator` 的内联名单里没有 `acp-bridge`，新包也不用加）；`check:serve-fast-path-bundle` 比对 bundle 输入，名字表搬出 `status.ts` 后输入会多一个文件。

### 清单与归属

附录 A 列出全部名字，按家族和方向分组。归属如下：

| 归属             | 数量 | 包括什么                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 处理                                                                                                                               |
| ---------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 属于协议         | 145  | 两端在仓库里都有实现的请求和通知。                                                                                                                                                                                                                                                                                                                                                                                                                                     | 全部进协议包。                                                                                                                     |
| 只有别的客户端用 | 6    | VS Code 插件直接调的 `deleteSession`、`renameSession`、`rewindSession`、`restoreSessionHistory`、`getAccountInfo`，以及它接收的 `authenticate/update`。bridge 不调也不处理。【核实】                                                                                                                                                                                                                                                                                   | 不进本协议。它们是旧子进程面向编辑器的接口，留在原处，附录 A 单列。                                                                |
| 仓库里没有调用方 | 18   | `qwen/settings/*` 11 个、`qwen/skills/*` 3 个、`qwen/providers/{list,connect}`、`qwen/permissions/getSettings`、`qwen/session/recordTextElements`。子进程能处理，仓库里只有测试在调。这 18 个原来全部由 Electron 桌面端直连 `qwen --acp` 调用（#4728）；它在 #9085 移出仓库，后续是 `modelstudioai/openwork`。OpenWork 公开的 main 从 0.2 起改为拉起 `qwen serve`。仍在直连的公开项目有 `botiverse/oar`，只用 `qwen/providers/list` 和 `connect`。【核实，2026-12-24】 | 不进本协议，留在旧子进程。附录 A 单列，供负责新子进程的团队决定是否保留。                                                          |
| 只剩一半         | 3    | `craft/todoStopGuardQueueReleased`（bridge 还在发，子进程已不处理）、`craft/claimTodoStopGuardContinuation`（bridge 和 channel 还在处理，子进程已不发）；`_qwencode/slash_command`（VS Code 插件在处理，没有人发）。【核实】                                                                                                                                                                                                                                           | 前两个是 #22116 移除 Todo Stop Guard 后留下的 bridge 一半，随那项工作的第二个 PR 删除，不进协议包。第三个属于 VS Code 插件，不动。 |
| 只有声明         | 2    | `SERVE_STATUS_EXT_METHODS` 里的 `workspaceMemory`、`workspaceAgents`：没有处理方，没有调用方，测试里也没有引用。【测量】                                                                                                                                                                                                                                                                                                                                               | 在搬名字表之前，用一个单独的小 PR 删掉这两个键。                                                                                   |

**`_meta` 键。** 属于协议的有 81 个。标准是：键名是私有的（带 `qwen` 前缀，或者已有常量），一端把它写进发给另一端的 ACP 消息，另一端按名字读取。文本搜索得到的 74 个里有 2 个不符合：`qwen` 是 HTTP 客户端那一层的外壳；`qwen.submittedPrompt` 由 daemon 在转发前删掉，旧子进程只在父进程不是 daemon 时读它。搜索漏掉了 9 个，因为它们经共用函数读写，或者没有常量：`qwen.automaticMemoryOptOut`、`qwenSameHostStaging`、`qwenCode/reasoning`、`qwenModelSwitch`、`qwenDiscreteMessage`、`qwenTranscript`、`qwen.session.recordId`、`qwenInteractionKind`、`qwenQuestions`。【核实】

下面两类不在这 81 个里：

- `_meta` 里的普通字段名，例如 `source`、`toolName`、`backgroundTurn`。它们是所属消息的字段，类型在步骤 5–13 里随家族补。
- daemon 只转发、不读取的键。子进程发给客户端的有 `qwen.channel.taskOutput`、`qwen.channel.taskResult`、`qwen.channel.taskResultPartial`、`turnNotice`、`qwen.workflowMode`、`qwenTodo`、`qwenTodoPlan`、`qwenTodoApproval` 和 `qwenSessionWorkflow`；客户端发给子进程的有 `qwen.clientType` 和 `qwen.toolCeiling`。它们是客户端与子进程之间的约定。新子进程要支持对应的功能，也要认这些键。

### 定义的形状

名字是 `as const` 的表，参数和返回值是普通的 TypeScript 类型，两者由一张“方法表”接口绑在一起，键直接引用名字常量：

```ts
// child/methods.ts —— 两张表原样搬来，标识符不变
export const SERVE_STATUS_EXT_METHODS = {
  channelPing: 'qwen/status/channel/ping',
  sessionContext: 'qwen/status/session/context',
  // ...
} as const;

// child/families/lifecycle.ts
export interface LifecycleRequests {
  /** daemon 的通道存活探测。子进程原样回 `nonce`。 */
  [SERVE_STATUS_EXT_METHODS.channelPing]: {
    params: { v: typeof CHANNEL_LIVENESS_VERSION; nonce: number };
    result: { v: typeof CHANNEL_LIVENESS_VERSION; nonce: number };
  };
}

// child/contract.ts
export interface DaemonToChildRequests
  extends LifecycleRequests,
    ContextStatusRequests /* 每个家族一项 */ {}
export interface ChildToDaemonRequests /* ... */ {}
export interface ChildToDaemonNotifications /* ... */ {}

export type ParamsOf<Map, M extends keyof Map> = Map[M] extends {
  params: infer P;
}
  ? P
  : never;
export type ResultOf<Map, M extends keyof Map> = Map[M] extends {
  result: infer R;
}
  ? R
  : never;

/** 新子进程照这个类型写处理表；没实现的方法不写。 */
export type ChildRequestHandlers = {
  [M in keyof DaemonToChildRequests]: (
    params: ParamsOf<DaemonToChildRequests, M>,
  ) => Promise<ResultOf<DaemonToChildRequests, M>>;
};
```

接口里用属性访问表达式做计算属性名，要求它的类型是字面量类型，`as const` 的表满足这一点。用仓库的 TypeScript 7.0.2 对一个最小样例跑过类型检查：计算属性名、接口合并、`Partial<ChildRequestHandlers>` 和完整性断言都能编译，返回值写错字段会报错。【核实】

**两端怎样得到类型错误：**

- **daemon 一端。** `acp-bridge` 新增一个小模块，里面是唯一一处对 `extMethod` 返回值的类型转换：

  ```ts
  export function requestChild<M extends keyof DaemonToChildRequests>(
    connection: Pick<ClientSideConnection, 'extMethod'>,
    method: M,
    params: ParamsOf<DaemonToChildRequests, M>,
  ): Promise<ResultOf<DaemonToChildRequests, M>>;
  ```

  现有的 `requestSessionStatus`、`requestWorkspaceStatus`、`invokeWorkspaceCommand` 把 `method: string` 加调用方自填的 `<T>` 改成 `M extends ...`，返回类型由方法表推出。serve 里写了 `<T>` 的调用点删掉类型参数。各家族搬迁期间，`invokeWorkspaceCommand` 和 `queryWorkspaceStatus` 也接受还没有类型的方法，步骤 14 去掉了这一点。协议里改一个字段，读这个字段的 bridge 或 serve 代码就编译不过。

- **旧子进程一端。** 只做两件事：私有方法返回处的 `as unknown as Record<string, unknown>` 换成带类型的小函数 `childResult(method, value)`，它要求 `value` 是 `ResultOf<...>`，返回 `Record<string, unknown>`，唯一一处转换在它里面（只写 `satisfies` 不行：接口类型没有索引签名，不能赋给 `Record<string, unknown>`，这也是现在到处要转换的原因）【核实，最小样例】；发通知和反向请求的地方改用带类型的小包装 `notifyDaemon(connection, method, params)`、`requestDaemon(connection, method, params)`。参数的手写校验（`acpAgent.ts` 里有 293 处 `RequestError.invalidParams`）不动，分发函数的签名不动。`acpAgent.ts` 超过 5000 行，按规定不能变长；这些改动不增加行数，新的包装放在新模块里。
- **新子进程一端。** 用 `Partial<ChildRequestHandlers>` 写处理表，参数和返回值都有类型；没写的键就是不支持。
- **bridge 处理子进程发来的请求和通知。** 参数继续按不可信输入手写解析（现在就是这样），返回值加 `satisfies`。
- **完整性。** 步骤 2 按附录 A 的三列分别记录预期名字。每张方法表的键必须与对应列完全一致，迁移期间分别跟踪各表还缺哪些键。类型测试依次从子进程发出的请求表、通知表中删去 `_qwencode/start_turn`，两次都必须能发现对应表少了一项。

**不重复定义标准 ACP。** `initialize`、`session/new`、`session/prompt`、`session/update` 等标准方法的类型来自 ACP SDK，本包不再声明，只给挂在它们上面的私有 `_meta` 定类型。ACP SDK 升级到 0.22.1（#4227，已完成）改的只是标准方法名，和本包定义的私有名字没有交集。

那次升级还给旧子进程加上了标准方法 `session/close`、`session/fork`、`session/delete`。bridge 没有调用它们：关闭和分支会话用的是私有的 `qwen/control/session/close` 和 `qwen/control/session/branch`。【核实】协议记录的是 daemon 今天实际发送的内容，所以新子进程即使已有标准方法，也要实现这两个私有名字。让 daemon 改用标准方法会改变线上内容，需要另行决定。

### 让引用旧 core 的类型脱离 core

规则只有一条：**线上形状以协议包为准，协议包永远不 import 旧 core；旧 core 本身不改；两者是否一致，由同时依赖两者的 `acp-bridge` 里的一个文件钉住。**

- 类型：`acp-bridge/src/protocol-core-parity.test.ts` 逐个比较协议类型与旧 core 类型中实际通过协议传输的部分。字段名、字段是否可选、值类型都必须一致，嵌套对象和联合类型的各个分支也要检查。类型测试从协议侧的 `GoalSnapshotV2` 删去 `clearedGoal` 后，比对必须报错。旧 core 的字符串枚举（`ApprovalMode`、`HookEventName`）按字面量值比对，例如 `` `${ApprovalMode}` ``。
- 值（定义在旧 core 里的 `_meta` 键，例如 `PRIVATE_PARENT_CAPABILITY_META_KEY`）：`acp-bridge` 里一个单元测试逐个比对字符串。
- 旧 core 改了某个形状，`acp-bridge` 的类型检查会失败并指出是哪个类型；改的人要么同步改协议（这时一致性用例会说明线上是否真的变了），要么撤回。
- 旧 core 退役时，删掉这个文件和这个测试即可。

`status.ts` 和 `bridgeTypes.ts` 引用的 28 个旧 core 类型见附录 B。它们并不都出现在线上（例如 `ManagedToolV2Client` 是进程内接口），哪些要在协议包里重新定义，在各家族的 PR 里逐个判定。其中 `TurnResultCode`、`TurnResultErrorPayload` 定义在 `chatRecordingService.ts`，`McpAppToolResult` 在 `tools.ts`，`VideoTaskSnapshot` 在 `video-task-manager.ts`，都是重模块里的类型，重新定义时要按实际发出的字段写，不能照抄整个类型。

### 可选支持

新子进程第一天不会实现全部方法。线上已有两种表达“不支持”的方式，都不需要新增任何行为：

1. **方法不存在：回 JSON-RPC 错误 `-32601`。** 子进程没有实现 `extMethod` 或者分发落到默认分支时，SDK 和旧子进程都是这样回的。【核实，`acpAgent.ts` 17520 行；SDK `acp.js` 180–183 行】
2. **握手时不回显。** daemon 在 `initialize` 的 `_meta` 里提出心跳、通道存活探测、退役回执等项，子进程在响应的 `_meta` 里回显自己支持的；没回显的，bridge 就当作不支持。【核实，`channel-handshake.ts`】唯一的硬要求是：daemon 启用了外部工具守卫时，子进程必须回 `qwen-code/external-tool-guard-ready`，否则启动失败。

daemon 今天收到 `-32601` 时的行为【核实】：

- `craft/cancelPendingPrompt`：退回到标准的 `session/cancel`（`session-control-plane.ts` 4572–4580 行）。这是 bridge 里唯一一处专门处理。
- 其他请求：错误原样向上抛。路由层的通用错误处理（`serve/src/server/error-response.ts`）没有针对 `-32601` 的分支，最后返回 HTTP 500。个别路由有自己的错误处理，没有逐个看。
- 通知：bridge 会丢弃不认识的通知。已知通知会改变会话状态，例如 Goal 的 `_qwencode/start_turn` 会设置 `goalTurnActive`，匹配的 `_qwencode/end_turn` 会清掉它并通知队列可以继续执行。这个标记还在时，空闲回收会跳过该会话。
- 反方向也有同样的用法：子进程向 daemon 请求 `craft/drainMidTurnQueue` 得到 `-32601` 时，在这个会话里不再排空轮中队列（据 bridge 和 `qwen-live` 里的注释，没有读子进程一侧的实现）；bridge 在宿主没有接上对应功能时，对子会话、Live 等反向请求也回 `-32601`（`bridgeClient.ts` 的 `extMethod`）。`qwen-live` 的适配器请求 `qwen/control/session/live-conversation` 得到 `-32601` 时保持关闭。

daemon 对客户端通告的能力（`serve/src/capabilities.ts`）是 daemon 自己的静态表，不看子进程支持什么。所以新子进程缺一个方法时，客户端仍会看到对应能力，调用后得到 500。按子进程裁剪能力通告属于“选择拉起哪个子进程”那一侧的工作，本设计只提供输入：一致性用例里每个子进程的“不支持”清单。

### 一致性用例

**位置和运行方式。** 用例在 `packages/acp-protocol/conformance/`，用 vitest 从源码运行，不进 `dist`。它直接拉起子进程，通过标准输入输出说 ACP（SDK 的 `ClientSideConnection`），自己扮演 daemon；不经过真正的 daemon，所以不需要旧 core。`integration-tests/cli/acp-agent-loop-parity.test.ts` 已经用同样的方式直连旧子进程并配假模型，说明这条路可行。【核实】`npm run test:acp-conformance` 对 `dist/cli.js` 运行，所以要先打好 bundle。

**怎样拉起任意子进程。** 每个子进程提供一份描述，是一个模块的默认导出。环境变量 `QWEN_ACP_CONFORMANCE_CHILD` 填这个模块的路径，不填就用旧子进程的：

```ts
export interface ChildUnderTest {
  name: string;
  /**
   * 启动子进程的命令。`env` 里有 daemon 会设的变量和隔离的 HOME。
   */
  launch(sandbox: {
    home: string;
    cwd: string;
    /** 所有模型请求都必须发到这里。要配两个模型，供用例切换。 */
    modelBaseUrl: string;
    /** 一个 OpenAI Videos 服务；`env` 让 Node.js 信任它的证书。 */
    videoBaseUrl: string;
    /**
     * 一条 shell 命令，要设成用户提示词上的钩子。它打印
     * `{"terminalSequence": "…"}`。
     */
    promptHook: string;
    /** 另一条，要设成每次工具调用成功之后运行的钩子。 */
    toolHook: string;
    env: Record<string, string>;
  }): Launch | Promise<Launch>;
  /** 每个动作对应的本子进程工具调用；没有对应工具的动作不写。 */
  toolCalls: {
    [A in keyof Actions]?: (input: Actions[A]) => ToolCall;
  };
  /** 还不支持的部分，值是原因或跟踪链接。 */
  unsupported: {
    capabilities?: Partial<Record<OptionalCapability, string>>;
    daemonToChildRequests?: Partial<Record<MethodName, string>>;
    childToDaemonRequests?: Partial<Record<MethodName, string>>;
    childToDaemonNotifications?: Partial<Record<MethodName, string>>;
  };
  /** 等子进程发来一条消息的最长时间，默认 10 秒。 */
  waitMs?: number;
}
```

旧子进程的描述放在 `conformance/children/legacy-cli.ts`，只用环境变量和设置文件把它指向假模型，不 import 旧 core。新子进程的描述由负责新子进程的团队放在 `packages/qwen` 里。

**假模型和沙箱。** `packages/qwen/e2e/helpers/` 已有一套无依赖的实现：`fake-model.ts`（201 行，按请求顺序回放脚本的 OpenAI 兼容服务）和 `sandbox.ts`（独立的 HOME、项目目录和 git 配置）。【核实】一致性用例里各有一份精简过的副本。它们属于负责新子进程的团队的包，先复制，等用例稳定后再商量是否合并到一处。

**假模型不能照搬“按请求顺序回放”。** 两种子进程发给模型的请求数量和顺序不同（标题、建议、记忆等旁路请求各有各的时机），按顺序回放会把脚本里的回复发给错误的请求。假模型改为按内容匹配。用例的提示词以一个唯一标记结尾。一个请求带有工具定义，并且在最后一条模型回复之后新增的内容是这条提示词或脚本里某次工具调用的结果，才算脚本对话的请求；其余请求一律回固定的短文本。规则不能再松：旧子进程的记忆请求也带工具，并把提示词引用在自己的文本里；它的建议请求会重复整段对话，再加一条指令。【核实】Goal 轮次是例外：提示词由子进程自己写，目标引用在里面，所以要给它写脚本的用例会指定用更松的规则。回顾和通用生成是另一类例外：它们的请求不带工具，所以测它们的用例会为所有含有自己标记、且不带工具的请求设定回复。

**假 MCP 服务器。** MCP 的用例需要有服务器可连。`fake-mcp-server.ts` 通过 HTTP 提供固定的工具、资源和提示词，没有依赖。它的每个路径都是一个独立的服务器，所以一个进程就能供全部用例使用，并能数出子进程连接了每个服务器几次。对于由 daemon 的客户端托管的服务器，用例把子进程发来的消息交给同一套应答。

**其他夹具。** 有三条消息光靠模型触发不了。子进程生成出视频之后才会发布视频，所以用例起一个走 HTTPS 的 OpenAI Videos 服务，用自签名证书，子进程的环境变量里配置了信任它。终端序列来自用户的钩子，所以子进程的描述要把给它的钩子命令配置好。另一条命令用于每次工具调用之后的钩子：MCP App 发起调用时，这种钩子给出的产物会通过一条通知交给 daemon。钩子打印什么由各个用例决定。用例扮演的 daemon 会批准每一次请求权限的工具调用，除非用例自己来决定。

**设置和文件。** MCP 服务器、skills、hooks 和扩展的用例会在子进程运行时改设置，或者添加 skill 和扩展，再像 daemon 那样让子进程重新读取。其中有些字段和目录在两个子进程里不一样，这种用例两边都写，所以对每个子进程都是同一份用例。

**再次启动。** 有两条消息和子进程的结束有关：daemon 预告要停掉子进程，下一个子进程再说明那些 shell 的结局。这种用例会停掉子进程，用同一批文件再启动一次，同一文件里后面的用例接着用新的子进程。

**需要模型调用工具才会触发的方法。** 子进程 → daemon 方向有 39 个名字，其中一部分（建子会话、当前会话的定时任务、channel 投递、Live 等）要模型先调用某个工具才会发出。工具名不属于本协议，新旧子进程也不同，所以用例只写动作（例如 `readFile`），由启动描述里的 `toolCalls` 换成该子进程的工具调用。动作名单随家族增加。

**用例长什么样。** 一个家族一个文件，一个文件共用一个子进程；每个用例只描述“发什么、断言什么”。`scenario` 覆盖标准 ACP 和握手，其余三种登记方式各对应一个方法。下面两个例子是步骤 4 的用例，有简化：

```ts
// cases/lifecycle.conformance.ts
conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionClose,
  async ({ daemon }) => {
    const { sessionClose } = SERVE_CONTROL_EXT_METHODS;
    const sessionId = await daemon.newSession();
    expect(
      await daemon.request(sessionClose, { sessionId, drainTimeoutMs: 5000 }),
    ).toEqual({ sessionId, closed: true });
    await expect(daemon.request(sessionClose, {})).rejects.toMatchObject({
      code: -32602,
    });
  },
);

// cases/turn.conformance.ts
conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.lastUserPrompt,
  async ({ daemon, model }) => {
    const sessionId = await daemon.newSession();
    const marker = model.script(reply('PONG'));

    await daemon.prompt(sessionId, `PING ${marker}`);

    const params = await daemon.nextNotification(
      CHILD_NOTIFICATIONS.lastUserPrompt,
      (notification) => notification['sessionId'] === sessionId,
    );
    expect(params['v']).toBe(1);
    // 和 bridge 一样严格：格式不对的通知 bridge 会丢弃。
    const timestamp = params['timestamp'] as string;
    expect(new Date(timestamp).toISOString()).toBe(timestamp);
  },
);
```

**断言什么。** 每个用例检查 bridge 读取的字段、回显的标识，以及 bridge 对收到的通知所做的校验。非法输入按各方法实际的协议响应来断言。非法的 channel ping 会以 `-32602` 拒绝请求。有来源服务的有效会话调用 `qwen/session/sources/remove` 时，如果 `sourceId` 为空，请求会正常返回 `{ sourceError: { code: 'invalid_source', message } }`。方法表的结果类型要包含这种返回值，用例要在 bridge 将它转成本地错误前检查原始响应。daemon 依赖消息先后的地方，例如生成过程的事件要先于结果到达，用例比较的是它们在子进程输出里的位置。SDK 不等上一条消息处理完就开始处理下一条，所以处理函数和 Promise 的执行顺序说明不了先后。

场景用例覆盖握手及其回显、按 daemon 指定的 ID 建会话、一轮带假模型回复的对话、取消一轮后再跑一轮。关闭会话是私有方法，有自己的用例。Goal 用例为它的两条通知各登记一次。它触发一轮自主执行，依次检查 `_qwencode/start_turn` 和 `_qwencode/end_turn` 两条通知，两者的 `source` 都是 `'goal'`，会话 ID 和轮次 ID 也必须相同。一旦收到开始通知，即使 `unsupported` 里列了结束通知，结束通知缺失或不匹配仍会让用例失败。子进程不支持 Goal 轮次时，两条 Goal 通知都不能发。后台任务的准入请求另有独立用例。

**怎样证明用例会失败。** 包里带两个“坏子进程”，都只实现握手、建会话和对话：一个对所有私有方法回 `-32601`，一个对所有私有方法回空对象 `{}`（`packages/serve/src/host.integration.test.ts` 里的假子进程正是这样回的【核实】）。一个元测试对这两个子进程各跑一遍全部用例，任何在它们身上通过的方法用例都算无效，元测试失败。场景用例则必须在两者身上都通过，这说明方法用例失败是因为方法本身，不是夹具的问题。坏子进程还会发出和旧子进程同类的旁路请求，用来钉住假模型的匹配规则。另有三遍检查下一段的规则：坏子进程分别把自己没有的列进清单、把自己有的也列进清单、缺了能力却不列。新增用例时这道检查自动覆盖。

**怎样记录不支持的方法。** 每个用例按方向和消息种类到 `unsupported` 的对应分组里查名字。名字的类型是 `child/methods.ts` 里全部名字的并集。daemon 提出、子进程可以不接受的能力（活跃工作心跳、存活探测、启动画像、会话退役回执）单独一组，由握手场景读取：列出的能力不能出现在应答里，没列的必须出现。沿用 `packages/qwen/e2e/helpers/pending.ts` 的约定：列在 `unsupported` 里的方法，对应用例只有在子进程回 `-32601` 时才通过；子进程哪天实现了它，或者失败方式变了，用例变红，提示把这一项从清单里删掉。子进程 → daemon 方向没有 `-32601` 可看，规则是：列在清单里的请求或通知，在触发动作完成后的等待时间内没有收到，用例才算通过；收到了就变红。子进程没有对应工具时同样列入清单。旧子进程的清单必须为空。这样清单始终和实际一致，也可以直接作为裁剪能力通告的输入。`serve/src/capability-parity.ts` 的 Legacy/Managed 对照矩阵是同一思路的先例。

**用例对 daemon 的模拟不能走样。** 用例自己构造握手请求，为防它和真正的 bridge 分叉，`acp-bridge` 里加一个单元测试，断言 `createChannelInitializeRequest()` 的结果和用例发出的请求相等，后者记录在 `conformance/initialize-request.json`。另外保留现有的经过真 daemon 的冒烟（`host.integration.test.ts` 和 Serve A/B）。

**CI。** 对旧子进程的运行加一个根脚本 `test:acp-conformance`，放进 `ci.yml` 里 `Integration Tests (no-AK)` 任务的第二个分片：那里已有构建产物，用的也是假模型，不需要密钥。对新子进程的运行由负责新子进程的团队加进 `harness-ci.yml`。两个坏子进程的元测试不需要构建产物，随包自己的单测运行。

**规模和时间。** 步骤 4 落地时夹具约 1,100 行，是原先估计的两倍。加上轮次控制后约 1,500 行，含元测试和坏子进程。加上假 MCP 服务器和旁路请求的脚本后约 2,100 行，再加上消息顺序的记录和子 agent 相关的动作后约 2,300 行。生命周期文件的 16 个用例约 560 行，轮次控制文件的 18 个约 580 行，批次 6 的 18 个分在两个文件里，约 600 行，历史文件的 9 个约 440 行，MCP 文件的 18 个约 760 行，生成文件的 15 个约 690 行，任务文件的 9 个约 460 行，goal 文件的 4 个约 245 行，子 agent 文件的 5 个约 310 行，子会话文件的 6 个约 290 行，来源文件的 6 个约 325 行，会话记录文件的 2 个约 200 行，skills 文件的 2 个约 175 行，hooks 文件的 4 个约 250 行，扩展文件的 3 个约 205 行，记忆文件的 5 个约 240 行，界面文件的 5 个约 235 行，Live 文件的 5 个约 225 行，channel 文件的 1 个约 155 行，工具守卫文件的 1 个约 60 行。【测量】三张方法表合计 146 项，每项一个 15–40 行的用例，还会增加约 3,000–4,500 行，随家族分批到位。【假设】全套现有 157 个用例。之前在 10 核 Mac 上跑旧子进程约 8 秒，对坏子进程跑一遍 2 到 5 秒。新子进程跑约 80 秒，主要花在等待清单里标记为不支持的消息超时上，每条等 10 秒。【测量】全部用例的运行时间目标仍是 5 分钟以内。

### 为客户端层留的位置

- 客户端与 daemon 那一层以后放在同一个包的 `src/daemon/` 下，用同一种方法表。本设计的目录和出口方式不需要为它改动。
- `status.ts` 里的 `Serve*Status` 类型同时是 daemon 转发给 HTTP 客户端的响应体。它们搬进协议包后，SDK 仍通过 `acp-bridge` 旧路径上的 re-export 得到同样的类型；客户端层开工时再让 SDK 直接引用协议包。
- `src/` 不依赖 `node:*` 和任何 workspace 包，Web Shell 和对外发布的 SDK 以后都能内联它。
- `daemonEventTypes.ts`（SSE 事件名）属于客户端层，这次不搬。

## 交付计划

顺序是：名字 → 一致性夹具 → 按家族交付参数、返回值和用例。和 issue 里“名字、参数和返回值、事件”的顺序相比，这里把一致性夹具提到了类型之前，并让每个家族的类型和用例在同一个 PR 里落地。理由：参数和返回值的类型是读旧子进程的代码写出来的，只有对旧子进程跑通对应用例，才能证明类型描述的是它真正发出的东西。

| 步骤 | 内容                                                                                                                                                                                                                                                                                   | 检查                                                                                                                                                                       | 落地后负责新子进程的团队可以开始              |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 0    | 本设计文档（中英文）进 `docs/design/`。单独一个小 PR 删掉两个只有声明的键。                                                                                                                                                                                                            | 文档格式和链接；删除的键全仓库无引用。                                                                                                                                     | 评审协议范围和“不属于协议”的名单。            |
| 1    | 建包和全部接线；把 `SERVE_STATUS_EXT_METHODS`、`SERVE_CONTROL_EXT_METHODS` 两张表连同注释原样搬进 `child/methods.ts`，`status.ts` 在原处 re-export。依赖边界的 lint 规则和 manifest 测试。                                                                                             | `git diff --color-moved` 只有移动；构建、类型检查；SDK 的 `typecheck:public-surface` 和构建断言；`check:serve-fast-path-bundle` 的输入只多出被搬的文件；Serve A/B 无变化。 | 从不带旧 core 的包引用 104 个名字。           |
| 2    | 其余 41 个名字进协议包：21 个通知、`craft/*`、`_qwencode/*`、`qwen/session/*` 等。已有常量保持原标识符并在原处 re-export，没有常量的通知名进一张新表 `CHILD_NOTIFICATIONS`；子进程和 bridge 里的字面量换成常量。按方向和消息种类记录各表应当覆盖的名字，并加“名字只有一个出处”的检查。 | 改动只是把字面量换成值相同的常量；新检查通过；执行到的测试文件和用例数不变。                                                                                               | 145 个名字全部可引用。                        |
| 3    | 81 个 `_meta` 键和能力键进 `child/meta-keys.ts`。已导出的常量保持原标识符并在原处 re-export，其余的进一张新表 `META_KEYS`，两端的字面量换成常量。定义在旧 core 里的键由 `acp-bridge` 的比对测试钉住。                                                                                  | 同上；比对测试通过。                                                                                                                                                       | 握手和每个标准方法上要带、要认的 `_meta` 键。 |
| 4    | 一致性夹具、两个坏子进程和元测试、旧子进程的启动描述、握手请求的比对测试；四个场景用例，三种登记方式各一个方法用例（关闭会话、轮中队列、最近一条用户提示词）。接入 CI。                                                                                                                | 旧子进程通过；两个坏子进程上场景用例通过，没有方法用例通过；CI 任务运行时间。                                                                                              | 写自己的启动描述，对新子进程跑这些用例。      |
| 5–13 | 每批一个 PR（大的批次拆两个）：各家族的线上类型进 `child/families/`，原处 re-export；方法表加条目；bridge 和 serve 的调用点改用带类型的调用；旧子进程的返回处改用 `childResult`；需要时在 `protocol-core-parity.test.ts` 加断言；家族的一致性用例。                                    | 类型定义只有移动，附录 B 里要重新定义的类型除外；类型检查；家族用例对旧子进程通过、对坏子进程失败；Serve A/B 无变化；随着各家族迁入，对应方法表缺少的键逐步减少。          | 这个家族的方法可以照类型实现并自测。          |
| 14   | 收尾：bridge 的私有请求全部走带类型的调用，为“还没有类型的方法”保留的部分删掉；检查名单清空；包的 README（附录 D 的约定）。                                                                                                                                                            | 见“验收”。                                                                                                                                                                 |                                               |

**家族的分批和顺序**（数量是属于协议的名字数，合计 145）：【测量】

| 批次 | 家族                                                     | 数量 | 为什么排在这里                                                                                                               |
| ---- | -------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------- |
| 5    | 生命周期（10）、轮次控制（17）                           | 27   | 让一个会话经 daemon 跑完一轮所需的全部：存活探测、关闭、切目录、轮次开始和结束、取消、重试状态、轮中队列。新子进程最先需要。 |
| 6    | 上下文和状态（8）、模式和模型（10）                      | 18   | 打开一个会话时读的状态。返回类型大多已在 `status.ts` 里，改动最接近纯移动。                                                  |
| 7    | 历史（9）                                                | 9    | 和会话存储格式这道边界相邻，类型引用 `chatRecordingService.ts`；尽早做，把边界暴露出来。                                     |
| 8    | MCP（16）                                                | 16   |                                                                                                                              |
| 9    | 生成类（15）                                             | 15   | 标题、回顾、旁路问答、通用生成。                                                                                             |
| 10   | 任务和 workflow（9）、子 agent 和子会话（10）、goal（4） | 23   | 含 8 个子进程 → daemon 的请求，新内核需要对应的出站接缝。                                                                    |
| 11   | 来源和产物（12）                                         | 12   |                                                                                                                              |
| 12   | skills 和扩展（4）、hooks（4）、记忆（5）                | 13   | 工作区管理类，不影响会话能否跑起来。                                                                                         |
| 13   | 界面（5）、Live（5）、channel（1）、外部工具守卫（1）    | 12   | 各自依赖专门的宿主能力，放最后。                                                                                             |

统计之后新增的名字归入它所属家族的批次，`qwen/status/session/team` 在批次 10，`qwen/control/compiled-index/reload` 在批次 12。最后几个名字出现时所属家族的批次已经做完，放在批次 13：`qwen/control/channel/prepare_shutdown`、`qwen/control/session/recovered-shells-delivered`、`qwen/control/resolve-session-access`、`qwen/notify/session/llm-request-dispatched` 和 `qwen/notify/session/permission-cancelled`。

批次 5 之后的顺序可以按负责新子进程的团队的实现顺序调整，批次之间没有依赖。

**第一个里程碑是批次 5–7（共 54 个名字）。** 到这里，会话能打开、跑完一轮并读回历史所需的约定已经齐了。先用实际数据核对用例的写法、运行时间和每批的工作量，再决定其余批次的节奏。

**进行期间的规则**（沿用 `docs/design/2026-12-08-serve-package.md` 的做法）：

- 搬走的定义在旧路径留 re-export，引用方不用改；新代码引用新路径。`status.ts` 和 `bridgeTypes.ts` 不是整文件搬走，被搬的定义在原文件里换成 re-export，文件里其余内容不动。
- 定义原样搬；途中发现的问题先单独提 PR 修。
- 未合 PR 改了被搬的定义时，会在旧文件上冲突，由 PR 作者把改动移到新文件。冲突是预期行为：它避免留下两份各自演变的定义。
- 每个家族的 PR 开之前，列出改了该家族定义的未合 PR，在 #21209 里公告；接近合入的先等它合。
- “名字只有一个出处”的检查（步骤 2）是 `scripts/tests/` 里的一个测试：生产代码里，匹配私有方法名模式的字符串字面量只能出现在协议包里。对外发布的 `channels/base` 和 `qwen-live` 保留自己的副本，检查时逐个与协议表比对。另外只放行两处指定文件里的指定名字：`packages/vscode-ide-companion/src/services/acpConnection.ts` 里的 `_qwencode/end_turn`，以及 `packages/core/src/agents/session-agents/contract.ts` 里的 `qwen/control/session/external_record`。检查要确认各处保留的字面量存在，且与协议表对应项的值相同。其余例外是协议外 29 个名字所在的位置。PR 的 CI 在和 main 试合并后的树上运行【假设】，所以在名字搬走之前切出的分支新加字面量，也会在下一次 CI 运行时被拦住。已经跑完 CI 的 PR 不会自动重跑，合入后可能让 main 变红，所以这道检查合入前后要各扫一遍未合 PR。

## 决策与理由

- **新建包，不扩展 `@qwen-code/sdk-protocol`。** `sdk-protocol` 有三处对旧 core 的值 import（`shellResult`、`hook-lifecycle-contract`），依赖 `acp-bridge`，类型上反向引用 SDK 的源码，为此把 `rootDir` 设到了 `packages/`。【核实】它的内容是 SDK 和 Web Shell 共用的 transcript、生命周期 reducer，是客户端一侧的逻辑。把协议放进去，`packages/qwen` 就得连带引入旧 core，和目标直接冲突。
- **普通类型加方法表，不用运行时 schema，也不用生成。** 比较过的三种做法：

  |                      | 普通类型 + 方法表（采用）                         | 运行时 schema（zod）为源                                                              | 从 schema 生成           |
  | -------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------ |
  | 现有类型怎么迁       | 244 个导出类型原样移动，可用 `--color-moved` 评审 | 全部重写成 schema，再推导类型；可选字段、`undefined` 和 `null` 的细微差别容易改变类型 | 同左，另加一套生成工具链 |
  | 和 28 个未合 PR      | 冲突只在被搬的定义上                              | 每个被重写的类型都冲突，而且无法机械地把对方的改动挪过去                              | 同左                     |
  | 依赖                 | 无                                                | 协议包带上 zod（各方都有 zod 4，但版本并不完全一致）                                  | 生成器                   |
  | 两端的漂移           | 类型错误                                          | 类型错误，外加可选的运行时拒绝                                                        | 类型错误                 |
  | 检查外部进程的输出   | 靠一致性用例                                      | schema 可以直接校验                                                                   | 可以生成校验器           |
  | 非 TypeScript 使用方 | 不支持                                            | 不支持                                                                                | 支持                     |

  这一层没有非 TypeScript 的使用方（见“issue 的四个问题”第 4 条），生成没有受益者。schema 唯一的实际好处是校验新子进程的输出，这件事一致性用例已经在做，而且只需要断言 bridge 真正读取的字段。

- **不做运行时校验。** 在产品路径上加校验，会拒绝今天能通过的载荷，这就是线上行为的变化，和“线上不变”冲突。旧子进程已经手写校验入参，bridge 已经把子进程发来的东西当不可信输入解析，两者都保持原样。
- **旧 core 不改，一致性由 `acp-bridge` 里的断言钉住。** 另一种做法是让旧 core 反过来从协议包 `import type`，这样只有一份定义。没有采用：它要改 core 里若干被广泛引用的模块，给 core 的构建图加一个依赖，而旧 core 在这条线上是要被替换的一侧。断言文件只有二十几行，旧 core 退役时整个删掉。
- **`_meta` 键和方法名一起算进协议。** daemon 在握手和每次 `session/prompt` 上带的私有 `_meta` 决定子进程的行为（握手协商、提示来源、重试、附件等），新子进程不认这些键，行为就会不同。它们只是字符串常量，和名字用同一种方式搬。键对应的值的类型，随所属家族在步骤 5–13 里补。
- **用例直连子进程，不经过 daemon。** 经过 daemon 就要带上 serve 和旧 core，负责新子进程的团队无法在自己的包里跑；失败时也分不清是子进程的问题还是 daemon 的问题。代价是用例要自己扮演 daemon，由握手请求的比对测试和现有的 daemon 冒烟来约束。
- **对外发布的包保留副本。** `channel-base` 和 `qwen-live` 发布到 npm，现在都不依赖 private 的 workspace 包。【核实】让它们依赖一个 private 包需要改它们的打包方式，超出本工作范围；副本由检查钉住即可。

## issue 的四个问题

1. **新包还是扩展 `sdk-protocol`：** 新包 `@qwen-code/acp-protocol`，理由见上。
2. **顺序：** 名字 → 一致性夹具 → 按家族交付参数、返回值和用例。事件类型（SSE）属于客户端层，不在这次范围内。
3. **Managed 运行时的 JSON 契约 schema 是否归入：** 不归入。issue 里提到的目录现在是 `packages/serve/src/contracts/`（4 个 schema、12 个样例文件），描述的是 daemon 与 Managed Agent server、运行时代理之间的契约，由 Java 和 serve 的测试按文件路径读取；另一组在 `packages/core/src/managed-runtime/contracts/`，Managed Agent server 的 Java 代码也在用。【核实】那是另一道边界、另一批使用方，搬动还会牵动 Java 一侧的路径。
4. **Python 和 Java SDK 怎样保持一致：** 它们不说这一层协议，这一层不需要做任何事。Python SDK 和 Java 的 `qwencode` 模块说的是 CLI 的 stream-json 协议；Java 的 `client` 模块是通用的标准 ACP 客户端。三者的源码里没有任何一个私有方法名或 `_qwen/` 名字。【核实，grep】标准 ACP 的升级已在 #4227 完成，不依赖本包。等客户端层开工、并且它们确实要说 `_qwen/*` 时，再决定是否从 TypeScript 定义生成 JSON Schema。

## 有意不做的事

- 不给旧子进程的 `extMethodInternal` 重写签名或拆分文件。
- 不改 `channels/base`、`qwen-live`、VS Code 插件的代码。
- 不引入协议版本号或新的能力协商。现有的逐项握手回显和 `-32601` 已经够用。
- 不做按子进程裁剪 daemon 能力通告。
- 不把 `parse*`、`createIdle*`、错误类等行为代码搬进协议包。
- 不合并两处假模型实现。
- 不处理 `sessionArtifacts.ts`、`transcript-replay.ts` 等文件对旧 core 的值依赖。它们是 bridge 的实现，不是协议定义。

## 风险

- **接线点多。** 新包要在 tsconfig 路径、vitest 别名、dev loader、SDK 类型打包、bundle 输入检查、CI 路径过滤等处接入，漏一处的表现各不相同。步骤 1 因此只搬两张表，把接线问题和内容问题分开。【假设：未实际构建】
- **和未合 PR 冲突。** 28 个未合 PR 改了协议相关文件。re-export 让 import 不用改；定义本身的冲突靠公告和按家族分批来控制。
- **类型写错。** 参数和返回值是读代码写出来的，可选字段、`null` 和 `undefined` 容易写错。用例对旧子进程通过是每个家族 PR 的合入条件；与旧 core 的断言再挡一道。
- **用例只能证明被断言的字段。** 没有 schema，就没有“全部字段都对”的保证。用例按 bridge 的读取点来写，覆盖的是 daemon 真正依赖的部分；其余字段的错误要靠类型和评审。如果实践中发现不够，再考虑从类型生成校验器，那时方法表已经在，改动是增量的。
- **用例模拟的 daemon 和真 daemon 分叉。** 握手请求有比对测试；其他请求的参数由同一张方法表约束；另有经过真 daemon 的冒烟。
- **协议之外的隐性约定。** 通知的先后顺序、`session/update` 里 `_meta` 的内容、会话文件格式、启动参数和环境变量、工具名，都会影响 daemon 和客户端，但不在方法表里。前两项只有场景用例覆盖了一部分，后三项是已声明的边界。
- **能力通告和实际支持不一致。** 新子进程缺方法时客户端得到 500。属于负责新子进程的团队的工作，这里只指出并提供清单。
- **`_meta` 键可能还有遗漏。** 81 个来自文本搜索、语法树扫描和逐个读代码，仍可能漏掉经共用函数读写的键。步骤 5–13 给每条消息补类型时，以两端实际读写的字段为准，漏掉的键在那时补进来。
- **CI 时间和稳定性。** 一致性用例要拉起真的旧子进程。一个文件里的用例共用一个子进程。实测时间见“一致性用例”一节；5 分钟的目标能不能守住，看头几批的数据。

## 验证与验收

每个 PR：

- 搬定义的部分只有移动，用 `git diff --color-moved` 评审；
- 构建、类型检查通过，执行到的测试文件和用例数与之前相同；
- bundle 的输入只因被搬的文件和留下的 re-export 而不同；Serve A/B 无变化；
- 超过 5000 行的文件不变长。

全部完成时：

|          | 标准                                                                                                                                                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 依赖     | `@qwen-code/acp-protocol` 的 `dependencies` 为空；`src/` 没有对 `@qwen-code/*` 和 `node:*` 的引用；lint 规则和 manifest 测试在 CI 里运行。                                                                                               |
| 名字     | 145 个名字和之后新增的名字各只有一处定义。“名字只有一个出处”的检查通过，例外名单里只剩步骤 2 列明保留的副本和协议外的名字。                                                                                                              |
| 类型     | 每张方法表的键与各自清单完全一致。bridge、serve 里没有绕过带类型调用的 `extMethod` 调用，只有 serve 发给自己的 worker 的受限轮次例外，它按协议检查参数并解析回答；旧子进程的私有方法返回处没有 `as unknown as Record<string, unknown>`。 |
| 旧 core  | `protocol-core-parity.test.ts` 和 `_meta` 键比对测试通过。                                                                                                                                                                               |
| 一致性   | 旧子进程通过全部用例，`unsupported` 为空。两个坏子进程上场景用例通过，没有方法用例通过。用例在 CI 的 `Integration Tests (no-AK)` 任务里运行。                                                                                            |
| 新子进程 | 在 `packages/qwen` 里只依赖协议包和 ACP SDK，就能写出 `Partial<ChildRequestHandlers>` 并运行一致性用例。协议包的测试里有一个这样的编译样例。                                                                                             |
| 线上     | CLI、hosted、SDK 三套集成测试通过；Serve A/B 无变化。                                                                                                                                                                                    |
| 文档     | 中英文设计文档一致；包的 README 记录附录 D 的约定。                                                                                                                                                                                      |

## 已定事项

以下各条在 2026-12-24 确定，实施中要改动时更新本节。

1. **范围。** 先只做 daemon 与子进程这一层，一致性用例是交付物的一部分。
2. **顺序。** 一致性夹具放在名字之后、类型之前；每个家族的类型和用例在同一个 PR 里落地。
3. **24 个名字不进本协议。** 即仓库里没有调用方的 18 个和只有 VS Code 用的 6 个：daemon 从不发送它们，也不处理它们。它们服务的是直接拉起 `qwen --acp` 的客户端：VS Code 插件、公开项目 [`botiverse/oar`](https://github.com/botiverse/oar)（`qwen/providers/list`、`qwen/providers/connect`），以及 OpenWork 0.2 之前的 Electron 版本。桌面端只通过 `qwen serve` 连接，不受影响。新子进程不实现这些方法，直连的客户端就会失去相应功能，是否保留由负责新子进程的团队决定。
4. **会话存储。** 暂定由负责新子进程的团队处理。

以下各条按本设计的建议执行：

5. **包名和位置。** `packages/acp-protocol`，包名 `@qwen-code/acp-protocol`，daemon 与子进程这一层放在 `src/child/`。
6. **旧 core 与协议的一致性。** 用 `acp-bridge` 里的断言文件，旧 core 不改。
7. **对外发布的包。** `channel-base` 和 `qwen-live` 保留自己的字符串副本，由检查钉住。
8. **清理。** 步骤 1 之前删掉两个只有声明的键；Todo Stop Guard 留下的两个名字由移除工作的第二个 PR 删除，不搬进协议包。
9. **CI。** 旧子进程的一致性运行放进 `Integration Tests (no-AK)`；新子进程的运行由负责它的团队加进 `harness-ci.yml`。

## 附录 A：清单

数量汇总。【测量】

| 分类                            | 数量 |
| ------------------------------- | ---- |
| 生产代码和测试里出现的全部名字  | 189  |
| 只在测试里出现                  | 10   |
| 前缀字符串（用于 `startsWith`） | 5    |
| 生产代码里的名字                | 174  |
| 属于协议                        | 145  |
| 　daemon → 子进程，请求         | 106  |
| 　子进程 → daemon，仅作请求     | 17   |
| 　子进程 → daemon，仅作通知     | 21   |
| 　子进程 → daemon，请求兼通知   | 1    |
| 只有别的客户端用                | 6    |
| 仓库里没有调用方                | 18   |
| 只剩一半                        | 3    |
| 只有声明                        | 2    |

### 属于协议的 145 个名字

家族按名字里的关键字归类，只用于分批，不是协议的一部分。

| 家族                    | daemon → 子进程，请求                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 子进程 → daemon，请求                                                                                                                                                                                                                        | 子进程 → daemon，通知                                                                                                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 生命周期（10）          | `qwen/control/session/cd`<br>`qwen/control/session/close`<br>`qwen/control/session/parent`<br>`qwen/control/session/source`<br>`qwen/control/workspace/change`<br>`qwen/control/workspace/directories`<br>`qwen/control/workspace/reload`<br>`qwen/status/channel/ping`<br>`qwen/status/workspace/resource`                                                                                                                                                                                                                  | —                                                                                                                                                                                                                                            | `qwen/notify/channel/active-work`                                                                                                                                                                                                                     |
| 轮次控制（17）          | `_qwencode/skip_retry_delay`<br>`craft/cancelPendingPrompt`<br>`craft/midTurnSendNow`<br>`qwen/control/session/continue`<br>`qwen/control/session/restrictedTurn`<br>`qwen/control/session/turnSkillLease`<br>`qwen/control/session/turn_status`                                                                                                                                                                                                                                                                             | `_qwencode/start_turn`<br>`_qwencode/publish_video_artifact`<br>`craft/drainMidTurnQueue`<br>`craft/waitForGoalHandoff`                                                                                                                      | `_qwencode/end_turn`<br>`_qwencode/start_turn`<br>`qwen/notify/session/last-user-prompt`<br>`qwen/notify/session/prompt-suggestion`<br>`qwen/notify/session/recency`<br>`qwen/notify/session/retry-status`<br>`qwen/notify/session/terminal-sequence` |
| 上下文和状态（8）       | `qwen/control/session/shell_history`<br>`qwen/status/session/context`<br>`qwen/status/session/context_usage`<br>`qwen/status/session/lsp`<br>`qwen/status/session/stats`<br>`qwen/status/session/supported_commands`<br>`qwen/status/workspace/preflight`<br>`qwen/status/workspace/tools`                                                                                                                                                                                                                                   | —                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                     |
| 模式和模型（10）        | `qwen/control/session/approval_mode`<br>`qwen/control/session/language`<br>`qwen/control/session/model-usage`<br>`qwen/control/user/language`<br>`qwen/control/workspace/model-providers/reload`<br>`qwen/permissions/setRules`<br>`qwen/status/workspace/providers`                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                            | `qwen/notify/daemon/model-route-health`<br>`qwen/notify/session/mode-update`<br>`qwen/notify/session/model-update`                                                                                                                                    |
| 历史（9）               | `qwen/control/session/branch`<br>`qwen/control/session/messages_delete`<br>`qwen/control/session/rewind`<br>`qwen/session/loadUpdates`<br>`qwen/status/session/message_groups`<br>`qwen/status/session/rewind_snapshots`<br>`qwen/status/session/transcript`<br>`qwen/status/session/turn_index`                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                            | `qwen/notify/session/recording-degraded`                                                                                                                                                                                                              |
| MCP（16）               | `qwen/control/session/mcp/runtime-add`<br>`qwen/control/session/mcp/runtime-remove`<br>`qwen/control/workspace/mcp/initialize`<br>`qwen/control/workspace/mcp/manage`<br>`qwen/control/workspace/mcp/reload`<br>`qwen/control/workspace/mcp/restart`<br>`qwen/control/workspace/mcp/runtime-add`<br>`qwen/control/workspace/mcp/runtime-remove`<br>`qwen/session/mcp-app/call`<br>`qwen/session/mcp-app/cancel`<br>`qwen/status/workspace/mcp`<br>`qwen/status/workspace/mcp/resources`<br>`qwen/status/workspace/mcp/tools` | `qwen/control/client_mcp/message`                                                                                                                                                                                                            | `qwen/notify/session/mcp-budget-event`<br>`qwen/notify/session/mcp-changed`                                                                                                                                                                           |
| 生成类（15）            | `qwen/control/session/btw`<br>`qwen/control/session/chapter_title`<br>`qwen/control/session/feedback`<br>`qwen/control/session/generation/cancel`<br>`qwen/control/session/generation/start`<br>`qwen/control/session/recap`<br>`qwen/control/session/side_task`<br>`qwen/control/session/title`<br>`qwen/control/session/title/suggest`<br>`qwen/control/session/title/suggest/cancel`<br>`qwen/control/workspace/generation/cancel`<br>`qwen/control/workspace/generation/start`                                           | —                                                                                                                                                                                                                                            | `qwen/notify/session/generation/event`<br>`qwen/notify/session/title-update`<br>`qwen/notify/workspace/generation/event`                                                                                                                              |
| 任务和 workflow（9）    | `qwen/control/session/task/cancel`<br>`qwen/control/session/task/retry-download`<br>`qwen/control/session/task/workflow-action`<br>`qwen/control/workspace/session-workflow`<br>`qwen/status/session/saved_workflow`<br>`qwen/status/session/task_runtime`<br>`qwen/status/session/tasks`                                                                                                                                                                                                                                    | `qwen/control/scheduled-task/create-current`<br>`qwen/control/workflow/ancestor-trust`                                                                                                                                                       | —                                                                                                                                                                                                                                                     |
| 子 agent 和子会话（10） | `qwen/control/session/fork_agent`<br>`qwen/control/workspace/agents/generate`<br>`qwen/status/session/agent_trace`<br>`qwen/status/session/agents`                                                                                                                                                                                                                                                                                                                                                                           | `qwen/control/autofix-watch/update`<br>`qwen/control/cancel-sub-session-query`<br>`qwen/control/create-sub-session`<br>`qwen/control/query-sub-sessions`<br>`qwen/control/resolve-sub-session-workspace`<br>`qwen/control/session-reference` | —                                                                                                                                                                                                                                                     |
| goal（4）               | `qwen/control/session/goal/clear`<br>`qwen/control/session/goal/control`<br>`qwen/control/session/goal/get`                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                                                                                                                                                                                                                            | `qwen/notify/session/goal-changed`                                                                                                                                                                                                                    |
| 来源和产物（12）        | `qwen/control/session/artifacts/persist`<br>`qwen/control/session/background_notification`<br>`qwen/control/session/external_record`<br>`qwen/control/session/managed-conversation-binding/commit`<br>`qwen/control/session/managed-conversation-binding/release`<br>`qwen/session/sources/copy`<br>`qwen/session/sources/list`<br>`qwen/session/sources/remove`<br>`qwen/session/sources/upsert`<br>`qwen/status/session/resources`                                                                                         | —                                                                                                                                                                                                                                            | `qwen/notify/session/artifact-event`<br>`qwen/notify/session/sources-changed`                                                                                                                                                                         |
| skills 和扩展（4）      | `qwen/control/workspace/extensions/refresh`<br>`qwen/control/workspace/skills/refresh`<br>`qwen/status/workspace/extensions`<br>`qwen/status/workspace/skills`                                                                                                                                                                                                                                                                                                                                                               | —                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                     |
| hooks（4）              | `qwen/control/workspace/hooks/approve`<br>`qwen/control/workspace/hooks/reload`<br>`qwen/status/session/hooks`<br>`qwen/status/workspace/hooks`                                                                                                                                                                                                                                                                                                                                                                              | —                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                     |
| 记忆（5）               | `qwen/control/workspace/memory/dream`<br>`qwen/control/workspace/memory/forget`<br>`qwen/control/workspace/memory/import/plan`<br>`qwen/control/workspace/memory/remember`<br>`qwen/control/workspace/memory/remember/availability`                                                                                                                                                                                                                                                                                          | —                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                     |
| 界面（5）               | `qwen/control/session/mod_row`<br>`qwen/session/generated-ui/state/get`<br>`qwen/session/generated-ui/state/set`                                                                                                                                                                                                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                            | `qwen/notify/session/mod-log`<br>`qwen/notify/session/pr-binding`                                                                                                                                                                                     |
| Live（5）               | `qwen/control/session/live-conversation`<br>`qwen/control/session/live-transcript`                                                                                                                                                                                                                                                                                                                                                                                                                                           | `qwen/control/live/capture-screen-context`<br>`qwen/control/live/speak-to-user`<br>`qwen/control/live/task-tool`                                                                                                                             | —                                                                                                                                                                                                                                                     |
| channel（1）            | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `qwen/control/channel-delivery`                                                                                                                                                                                                              | —                                                                                                                                                                                                                                                     |
| 外部工具守卫（1）       | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `qwen/control/external_tool_guard/prepare`                                                                                                                                                                                                   | —                                                                                                                                                                                                                                                     |

`_qwencode/start_turn` 在子进程发往 daemon 的请求列和通知列各占一项。按不同名字统计时它只算一次，共 145 个名字；按三张方法表的条目统计时两项都算，共 146 项。

### 不属于协议的 29 个名字

| 归属                   | 名字                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 只有 VS Code 用（6）   | `authenticate/update`<br>`deleteSession`<br>`getAccountInfo`<br>`renameSession`<br>`restoreSessionHistory`<br>`rewindSession`                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 仓库里没有调用方（18） | `qwen/permissions/getSettings`<br>`qwen/providers/connect`<br>`qwen/providers/list`<br>`qwen/session/recordTextElements`<br>`qwen/settings/getCore`<br>`qwen/settings/getMemory`<br>`qwen/settings/getMemoryPaths`<br>`qwen/settings/getPath`<br>`qwen/settings/removeHook`<br>`qwen/settings/removeMcpServer`<br>`qwen/settings/setCoreValue`<br>`qwen/settings/setExtensionSetting`<br>`qwen/settings/setHook`<br>`qwen/settings/setMcpServer`<br>`qwen/settings/setMemory`<br>`qwen/skills/delete`<br>`qwen/skills/install`<br>`qwen/skills/setEnabled` |
| 只剩一半（3）          | `_qwencode/slash_command`<br>`craft/claimTodoStopGuardContinuation`<br>`craft/todoStopGuardQueueReleased`                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 只有声明（2）          | `qwen/status/workspace/agents`<br>`qwen/status/workspace/memory`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### 标准 ACP 方法

双方使用的标准 ACP 方法【测量，grep】：bridge 调用 `initialize`、`session/new`、`session/load`、`session/resume`、`session/prompt`、`session/cancel`、`session/set_mode`、`session/set_config_option`；子进程调用 `session/update`、`session/request_permission`、`fs/read_text_file`、`fs/write_text_file`。子进程发出的 `sessionUpdate` 种类都是标准种类。

## 附录 B：`status.ts` 和 `bridgeTypes.ts` 引用的旧 core 类型

共 28 个。【测量】“定义处的 import 数”粗略反映把它搬出 core 的难度：0 表示所在文件本身就是一个不依赖别处的契约文件。

| 类型                                                                                                   | 旧 core 里的定义处                          | 定义处的 import 数 |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------- | ------------------ |
| `GoalControlRequest`、`GoalSnapshotV2`、`GoalStateResponse`、`GoalStatus`                              | `goals/goal-protocol.ts`                    | 0                  |
| `SessionExternalRecordRequest`、`SessionExternalRecordResponse`                                        | `agents/session-agents/contract.ts`         | 0                  |
| `SessionAutomaticMemoryPolicy`、`EffectiveAutomaticMemoryPolicy`                                       | `memory/automatic-memory-policy.ts`         | 0                  |
| `ApprovalMode`（enum）                                                                                 | `config/approval-mode.ts`                   | 1                  |
| `BackgroundNotificationTurn`                                                                           | `utils/background-turn-context.ts`          | 1                  |
| `BundledGeneratedUiStatus`                                                                             | `config/generated-ui.ts`                    | 1                  |
| `ChannelWorkflowOrigin`                                                                                | `utils/invocation-context.ts`               | 1                  |
| `GeneratedUiStateSnapshot`、`GeneratedUiStateWriteResult`                                              | `services/generated-ui-state.ts`            | 2                  |
| `SessionSourceInput`、`SessionSourcesResult`、`SessionSourceUpsertResult`、`SessionSourceRemoveResult` | `services/session-sources.ts`               | 2                  |
| `UsageHistory`                                                                                         | `telemetry/usage-history.ts`                | 4                  |
| `SessionGroupPresetColor`                                                                              | `services/session-organization-service.ts`  | 5                  |
| `SessionPromptReconciliationResult`、`SessionPromptReconciliationTarget`                               | `services/session-prompt-reconciliation.ts` | 6                  |
| `HookEventName`（enum）                                                                                | `hooks/types.ts`                            | 8                  |
| `McpAppToolResult`                                                                                     | `tools/tools.ts`                            | 14                 |
| `VideoTaskSnapshot`                                                                                    | `services/video-task-manager.ts`            | 15                 |
| `ManagedToolV2Client`                                                                                  | `tools/managed-tool-runtime.ts`             | 18                 |
| `TurnResultCode`、`TurnResultErrorPayload`                                                             | `services/chatRecordingService.ts`          | 96                 |

`status.ts` 另有一个值 import：`SkillError`（`skills/types.ts`），用于 `mapDomainErrorToErrorKind`。这个函数和四个错误类留在 `acp-bridge`，不进协议包。

## 附录 C：清单的统计方法

清单由只读源码文本的脚本统计，不需要构建。判定方式：

- 名字来自 `SERVE_*_EXT_METHODS` 两张表、形如 `const X = '<方法名>'` 的常量，以及匹配私有方法名模式的字符串字面量。
- “子进程处理”指名字出现在 `acpAgent.ts` 的 `extMethod` 到分发函数默认分支之间的 `case` 或 `method ===` 行；“bridge 处理”指出现在 `bridgeClient.ts` 的 `extMethod` 或 `extNotification` 里的 `method ===` 行。
- “daemon 有调用方”指 `acp-bridge` 或 `serve` 的非测试代码里，处理位置和定义位置之外还引用了这个名字。只有一处引用的 48 个名字逐个看过，都是真实调用。【核实】
- 它看不到拼接出来的方法名，也看不到改了名的 import。清单里没有发现这两种情况，但不能排除。

## 附录 D：本包 README 要记录、但不由本设计处理的约定

这些是 daemon 拉起子进程时的约定，以基线为准【核实】，现在的约定见 [README](../../packages/acp-protocol/README.md)；新子进程需要适配，由负责新子进程的团队处理：

- **入口。** bridge 用 `process.execPath` 运行 `QWEN_CLI_ENTRY` 指向的脚本，没有设置时用 `process.argv[1]`（`spawnChannel.ts` 453–454 行）。
- **参数。** `--acp`，按配置附加 `--experimental-lsp`、`--restore-ask-user-question`、`--openai-logging-dir=<目录>`（`serve/src/acp-child-extra-args.ts`）；Managed 引擎另有 `--acp-execution-engine managed`。
- **环境变量。** bridge 设置 `QWEN_CODE_NO_RELAUNCH=true`、`QWEN_CODE_SERVE=1`，并从子进程环境里去掉 `QWEN_SERVER_TOKEN` 等几个 daemon 自己的凭据。私有父进程能力通过环境变量 `QWEN_CODE_PRIVATE_ACP_CAPABILITY` 交给子进程，再由 `initialize` 的 `_meta` 出示；子进程据此决定是否信任这个父进程。
- **握手。** 见“可选支持”。
- **工具名。** 新 CLI 的工具名和旧的不同（`run_shell_command` → `Bash` 等，`packages/qwen/src/legacy-tool-names.ts`），会影响客户端的工具渲染和权限规则匹配。
- **会话存储。** daemon 通过旧 core 的 `SessionService` 直接读会话文件。
