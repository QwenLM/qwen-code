# The protocol package between the daemon and the ACP child

[English](2026-12-24-acp-protocol-package.md) | [简体中文](2026-12-24-acp-protocol-package.zh-CN.md)

Status: implemented, tracked by [#21209](https://github.com/QwenLM/qwen-code/issues/21209).

Baseline: upstream `main` at `ab9567c5da5` (2026-12-24). Every line number and count refers to this commit.

Three marks are used:

- **[verified]** confirmed by reading the code at the baseline.
- **[measured]** counted by a script that scans the source text; Appendix C describes the method.
- **[assumption]** no build, type check or test was run. It is a judgement from reading the code, to be checked in the pull request concerned.

## Problem

The daemon (`qwen serve`, `packages/serve`) talks through `packages/acp-bridge` to one ACP child process per workspace (`qwen --acp`, today `packages/cli/src/acp-integration`). Besides the standard ACP methods, the two sides use a set of private methods, notifications and `_meta` fields. The state of that contract today:

- **Each side spells the names itself.** Of the 145 private methods and notifications in use, 41 are outside the two `SERVE_*_EXT_METHODS` tables. For 27 of those there is no shared constant at all: the child and the bridge each write the string literal. 42 names appear as a literal two or more times in production code. [measured]
- **Params and results are unconstrained.** The child's dispatcher, `extMethodInternal` (`acpAgent.ts` lines 10791–17522), takes and returns `Record<string, unknown>`. The file contains 29 `as unknown as Record<string, unknown>` casts, nearly all where a private method returns. The bridge calls through generic functions such as `requestSessionStatus<T>`, `requestWorkspaceStatus<T>` and `invokeWorkspaceCommand<T>`, where the caller fills in the result type `T`; serve sometimes writes an inline type there. [verified] When one side changes a field, the other side gets no type error.
- **The definitions live in files that depend on the old core.** `acp-bridge/src/status.ts` loads the old core at run time because of one value import (`SkillError`). For that reason `integration-tests/fixtures/mock-acp-child/agent.mjs` carries a handwritten copy of `qwen/control/session/close`, and its comment says so. [verified]

Another team will later implement a new child in `packages/qwen` on the Harness kernel (`packages/harness`), with the wire shapes unchanged. `packages/qwen` depends only on the three Harness packages and not on the old core (`@qwen-code/qwen-code-core`). [verified] That team needs a place, free of the old core, that says what each private method takes and returns, and a way to check their child against it, without reading the twenty thousand lines of the old child.

## Today

|                                      | Today                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Names in total                       | 174 private method and notification names appear in production code. Another 10 appear only in tests, and 5 are prefix strings. [measured]                                                                                                                                                                                                                                                                     |
| In this contract                     | 145: 106 requests from the daemon to the child; 17 request-only names and 21 notification-only names from the child to the daemon; `_qwencode/start_turn` is used both as a request and as a notification. Both ends are implemented in this repository. [measured]                                                                                                                                            |
| Outside this contract                | 29, in the four groups listed under "Inventory and ownership". [measured]                                                                                                                                                                                                                                                                                                                                      |
| `SERVE_*_EXT_METHODS`                | 29 + 77 = 106 entries; 104 are in use and 2 are only declared. This 106 and the 106 daemon-to-child requests above are equal by coincidence: 13 entries of the tables go from the child to the daemon, and 15 daemon-to-child names are not in the tables. [measured]                                                                                                                                          |
| `_meta` and capability keys          | 74 keys are mentioned on both the daemon side and the child side. 8 are defined in two or more places and 9 have no constant. This is what a text search finds; after step 3 checked them one by one the number is 81, see "Inventory and ownership". [measured]                                                                                                                                               |
| Types                                | `status.ts` (2,398 lines) exports 114 types and interfaces. `bridgeTypes.ts` (4,188 lines) exports 130 types and interfaces and 91 constants and functions, with wire types and in-process bridge types mixed together. [measured]                                                                                                                                                                             |
| References to the old core           | 29 non-test files of `acp-bridge` import from the old core, in 85 imports, 62 of them values. `status.ts` and `bridgeTypes.ts` reference 28 old core types; see Appendix B. [measured]                                                                                                                                                                                                                         |
| ACP SDK                              | Every side is on `@agentclientprotocol/sdk` 0.22.1. The SDK hands unknown method names to `extMethod` / `extNotification` unchanged, answers `-32601` when those functions are not implemented, and does not rewrite outgoing names. [verified, `dist/acp.js`]                                                                                                                                                 |
| Other code that speaks this protocol | `packages/channels/base` (7 method names and some `_meta` keys, with its own constants), `packages/qwen-live` (3 method names) and `packages/vscode-ide-companion` (starts `qwen --acp` itself and calls 5 unprefixed methods). The first two are published packages: `channel-base` has no workspace runtime dependency, and `qwen-live` depends only on `@qwen-code/sdk`, which is published too. [verified] |
| Open pull requests                   | 28 open pull requests change protocol-related files (counted on 2026-12-24). [measured]                                                                                                                                                                                                                                                                                                                        |

## Goals

- One package defines the private contract between the daemon and the child: method and notification names, their params and results, and the `_meta` and capability keys that belong to the contract.
- The package depends on neither the old core nor `acp-bridge`, so `packages/qwen` can use it directly.
- A name is tied to its params and result. When either end disagrees with the definition, it is a type error.
- A set of conformance cases that can run against any child, which the old child passes first.
- Nothing on the wire changes.

## Non-goals

- The protocol between clients and the daemon (`_qwen/*`, used by the SDK and Web Shell). This design only makes sure it does not get in the way; see "Room for the client layer".
- The session storage format. The daemon reads session files directly through the old core. That is a boundary the new child has to deal with; for now it belongs to the team that owns the new child, and this design does not cover it.
- The switch that picks which child to start, and adapting launch arguments, environment variables and tool names. These also belong to the team that owns the new child. The README of this package records the existing conventions (see Appendix D).
- Run-time validation. See "Decisions and reasons".
- Rewriting the types of the old child's dispatcher. The old child gets minimal changes only.
- Generating bindings for the Python and Java SDKs. They do not speak this layer.

## Design

### The package

A new package, `packages/acp-protocol`, named `@qwen-code/acp-protocol`, private, and bundled into the product as `acp-bridge` is.

```
packages/acp-protocol/
  package.json
  src/
    child/                 the layer between the daemon and the child
      methods.ts           method and notification names
      meta-keys.ts         _meta keys and capability keys
      contract.ts          the three method maps and the types that read them
      families/<family>.ts params and result types of one family
  conformance/             conformance cases, not part of dist
    child-under-test.ts    what a child's description has to provide
    conformance.ts         registers the cases and applies the unsupported lists
    daemon.ts              starts the child and plays the daemon
    fake-model.ts, sandbox.ts
    cases/<family>.conformance.ts
    children/              the old child's description and the bad child
```

- **Exports.** There is no root entry. `exports` is `"./*": "./dist/*"`, and consumers import by path, for example `@qwen-code/acp-protocol/child/methods.js`. `@qwen-code/serve` and `@qwen-code/settings` do the same, and a consumer loads only the modules it uses. `./conformance/*` points at the source instead, so that a child's description can import the type of its default export.
- **Allowed dependencies.** `dependencies` is empty. `@agentclientprotocol/sdk` is a peer dependency, and `src/` may only `import type` from it (standard types such as `AvailableCommand` and `ContentBlock`). `src/` imports no `@qwen-code/*` package and no `node:*` module, so it can be used in a browser later. The conformance cases need the ACP SDK and vitest at run time; these are dev dependencies.
- **What goes in.** `as const` name tables, types, and the version numbers and limits that appear on the wire. Pure functions that both ends must compute identically, such as clamping the heartbeat interval, may go in. Other functions do not: parsing, defaults and error classes are the behavior of one end and stay where they are.
- **How the boundary is enforced.** The repository root has the old core and other packages under `node_modules/@qwen-code/` [verified], so an undeclared import still resolves and the manifest alone does not stop it. Two checks are added. `eslint.config.js` gets a `no-restricted-imports` block for `packages/acp-protocol/src/**` that forbids `@qwen-code/*` and `node:*`; the file already has several blocks of this kind. A test in `scripts/tests/` asserts that the manifest's `dependencies` is empty and that `peerDependencies` holds only the ACP SDK; `cross-package-contracts.test.js` in the same directory is the precedent.
- **Build and test wiring.** The package builds with `scripts/build_package.js`, and `pnpm -r run build` orders it before its consumers by dependency. The consumers (`acp-bridge`, `cli`, `serve`) read it from source, as they read `acp-bridge`: through `paths` in each `tsconfig.json`, the aliases in `vitest.config.ts`, the loader that `scripts/dev.js` generates, and `integration-tests/tsconfig.json`. esbuild reads the CLI's `tsconfig.json`, so the bundle holds one copy. The package's own `test` script runs only the type-level tests, the dependency checks and the meta-test described below, and needs no build output.
- **Wiring to check in the first pull request.** [assumption] About 40 configuration files, scripts and workflows outside `src` mention `acp-bridge`; the first pull request goes through all of them. Two are known to need a change. The SDK's type bundling (`packages/sdk-typescript/scripts/build.js`) asserts on line 588 that the output has no leftover `@qwen-code/(sdk-protocol|acp-bridge|qwen-code-core)`, and the new package joins that assertion. The inline list of `dts-bundle-generator` does not hold `acp-bridge`, so the new package does not need to be in it either. `check:serve-fast-path-bundle` compares the bundle's inputs, which gain one file once the name tables leave `status.ts`.

### Inventory and ownership

Appendix A lists every name by family and direction. Ownership:

| Group                        | Count | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Treatment                                                                                                                                                                                                                                   |
| ---------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In the contract              | 145   | Requests and notifications implemented at both ends in this repository.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | All go into the protocol package.                                                                                                                                                                                                           |
| Used only by other clients   | 6     | `deleteSession`, `renameSession`, `rewindSession`, `restoreSessionHistory` and `getAccountInfo`, which the VS Code extension calls directly, and `authenticate/update`, which it receives. The bridge neither calls nor handles them. [verified]                                                                                                                                                                                                                                                                                                                                               | Not in this contract. They are the old child's interface for editors and stay where they are. Appendix A lists them separately.                                                                                                             |
| No caller in this repository | 18    | 11 `qwen/settings/*`, 3 `qwen/skills/*`, `qwen/providers/{list,connect}`, `qwen/permissions/getSettings` and `qwen/session/recordTextElements`. The child handles them, and only tests in this repository call them. The Electron desktop app used to call all 18 on a `qwen --acp` it started itself (#4728). It left the repository in #9085 and continued as `modelstudioai/openwork`, whose public main has started `qwen serve` instead since 0.2. One public project still connects directly, `botiverse/oar`, and uses only `qwen/providers/list` and `connect`. [verified, 2026-12-24] | Not in this contract; they stay in the old child. Appendix A lists them separately so that the team that owns the new child can decide whether to keep them.                                                                                |
| Half removed                 | 3     | `craft/todoStopGuardQueueReleased` (the bridge still sends it, the child no longer handles it), `craft/claimTodoStopGuardContinuation` (the bridge and channels still handle it, the child no longer sends it), and `_qwencode/slash_command` (the VS Code extension handles it, nobody sends it). [verified]                                                                                                                                                                                                                                                                                  | The first two are the bridge half that #22116 left when it removed the Todo Stop Guard. The second pull request of that work deletes them, and they do not enter the package. The third belongs to the VS Code extension and is left alone. |
| Declared only                | 2     | `workspaceMemory` and `workspaceAgents` in `SERVE_STATUS_EXT_METHODS`: no handler, no caller, and no test refers to them. [measured]                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A small separate pull request deletes both keys before the tables move.                                                                                                                                                                     |

**`_meta` keys.** 81 keys are in the contract. The rule: the key has a private name (a `qwen` prefix, or a constant of its own), one end writes it into an ACP message to the other, and the other end reads it by name. Of the 74 keys the text search found, 2 do not qualify: `qwen` is the wrapper of the HTTP client layer, and `qwen.submittedPrompt` is removed by the daemon before it forwards a prompt, so the old child reads it only when its parent is not the daemon. The search missed 9, because shared functions read and write them or because they have no constant: `qwen.automaticMemoryOptOut`, `qwenSameHostStaging`, `qwenCode/reasoning`, `qwenModelSwitch`, `qwenDiscreteMessage`, `qwenTranscript`, `qwen.session.recordId`, `qwenInteractionKind` and `qwenQuestions`. [verified]

Two groups are not among the 81:

- Plain field names inside `_meta`, such as `source`, `toolName` and `backgroundTurn`. They are fields of the message that carries them, and their types are added with their families in steps 5–13.
- Keys the daemon forwards without reading. From the child to clients: `qwen.channel.taskOutput`, `qwen.channel.taskResult`, `qwen.channel.taskResultPartial`, `turnNotice`, `qwen.workflowMode`, `qwenTodo`, `qwenTodoPlan`, `qwenTodoApproval` and `qwenSessionWorkflow`. From clients to the child: `qwen.clientType` and `qwen.toolCeiling`. They are agreements between a client and the child. A new child that supports the features behind them needs to know these keys too.

### The shape of the definitions

Names are `as const` tables, params and results are plain TypeScript types, and a "method map" interface ties them together, with the name constants as its keys:

```ts
// child/methods.ts — both tables move as they are, identifiers unchanged
export const SERVE_STATUS_EXT_METHODS = {
  channelPing: 'qwen/status/channel/ping',
  sessionContext: 'qwen/status/session/context',
  // ...
} as const;

// child/families/lifecycle.ts
export interface LifecycleRequests {
  /** The daemon's channel liveness probe. The child returns `nonce` unchanged. */
  [SERVE_STATUS_EXT_METHODS.channelPing]: {
    params: { v: typeof CHANNEL_LIVENESS_VERSION; nonce: number };
    result: { v: typeof CHANNEL_LIVENESS_VERSION; nonce: number };
  };
}

// child/contract.ts
export interface DaemonToChildRequests
  extends LifecycleRequests,
    ContextStatusRequests /* one per family */ {}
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

/** The new child writes its handler table with this type and omits what it lacks. */
export type ChildRequestHandlers = {
  [M in keyof DaemonToChildRequests]: (
    params: ParamsOf<DaemonToChildRequests, M>,
  ) => Promise<ResultOf<DaemonToChildRequests, M>>;
};
```

A property access used as a computed key in an interface must have a literal type, and an `as const` table meets that. A minimal sample was type-checked with the repository's TypeScript 7.0.2: the computed keys, the interface merging, `Partial<ChildRequestHandlers>` and the completeness assertion all compile, and a misspelled result field is an error. [verified]

**How each end gets type errors:**

- **The daemon end.** `acp-bridge` gains a small module with the only cast of an `extMethod` result:

  ```ts
  export function requestChild<M extends keyof DaemonToChildRequests>(
    connection: Pick<ClientSideConnection, 'extMethod'>,
    method: M,
    params: ParamsOf<DaemonToChildRequests, M>,
  ): Promise<ResultOf<DaemonToChildRequests, M>>;
  ```

  `requestSessionStatus`, `requestWorkspaceStatus` and `invokeWorkspaceCommand` change from `method: string` plus a caller-supplied `<T>` to `M extends ...`, and the method map gives the result type. Call sites in serve that pass `<T>` drop it. While the families were being moved, `invokeWorkspaceCommand` and `queryWorkspaceStatus` also accepted a method without types; step 14 removed that. Changing a field in the contract breaks the compilation of the bridge or serve code that reads it.

- **The old child.** Only two changes. Where a private method returns, `as unknown as Record<string, unknown>` becomes a small typed function, `childResult(method, value)`, which requires `value` to be `ResultOf<...>`, returns `Record<string, unknown>`, and holds the only cast. (`satisfies` alone does not work: an interface type has no index signature and cannot be assigned to `Record<string, unknown>`, which is why the casts exist today.) [verified on the minimal sample] Notifications and requests to the daemon go through small typed wrappers, `notifyDaemon(connection, method, params)` and `requestDaemon(connection, method, params)`. The handwritten param validation (293 `RequestError.invalidParams` in `acpAgent.ts`) and the dispatcher's signature stay. `acpAgent.ts` is over 5,000 lines and must not grow; these edits add no lines, and the wrappers live in a new module.
- **The new child.** It writes a handler table of type `Partial<ChildRequestHandlers>`, with typed params and results. A missing key means the method is not supported.
- **The bridge, handling what the child sends.** Params are still parsed by hand as untrusted input, as they are now. Results gain `satisfies`.
- **Completeness.** Step 2 records the expected names from each of the three columns in Appendix A. Each method map must have exactly the keys in its own column. Track missing keys separately during migration. A negative type test removes `_qwencode/start_turn` from each child-to-daemon map in turn and must fail the corresponding check.

**Standard ACP is not defined again.** The types of `initialize`, `session/new`, `session/prompt`, `session/update` and the other standard methods come from the ACP SDK. This package does not redeclare them; it only types the private `_meta` attached to them. The upgrade to ACP SDK 0.22.1 (#4227, completed) changed only standard method names, which do not overlap with the private names defined here.

That upgrade also gave the old child the standard methods `session/close`, `session/fork` and `session/delete`. The bridge does not call them: it closes and branches a session with the private `qwen/control/session/close` and `qwen/control/session/branch`. [verified] The contract records what the daemon sends today, so a new child has to implement the private names even if it already has the standard ones. Moving the daemon to the standard methods would change the wire and is a separate decision.

### Freeing types from the old core

There is one rule: **the protocol package decides the wire shape and never imports the old core; the old core itself does not change; one file in `acp-bridge`, which depends on both, pins that they agree.**

- Types: `acp-bridge/src/protocol-core-parity.test.ts` compares each protocol type with the intended wire projection of its old core type. Require the same keys, optionality and value types, including nested objects and union members. A negative type test omits `clearedGoal` from the protocol copy of `GoalSnapshotV2` and must fail the comparison. Compare the old core's string enums (`ApprovalMode`, `HookEventName`) through their literal values, such as `` `${ApprovalMode}` ``.
- Values (the `_meta` keys defined in the old core, such as `PRIVATE_PARENT_CAPABILITY_META_KEY`): a unit test in `acp-bridge` compares the strings one by one.
- When the old core changes a shape, the type check of `acp-bridge` fails and names the type. The author then either changes the contract too, in which case the conformance cases show whether the wire really changed, or reverts.
- When the old core is retired, that file and that test are deleted.

Appendix B lists the 28 old core types that `status.ts` and `bridgeTypes.ts` reference. Not all of them appear on the wire (`ManagedToolV2Client`, for example, is an in-process interface). Each family's pull request decides which ones the package has to define. `TurnResultCode` and `TurnResultErrorPayload` are defined in `chatRecordingService.ts`, `McpAppToolResult` in `tools.ts`, and `VideoTaskSnapshot` in `video-task-manager.ts`, all heavy modules. Their new definitions must describe the fields that are actually sent and not copy the whole type.

### Optional support

The new child will not implement every method on its first day. The wire already has two ways to say "not supported", and neither needs new behavior:

1. **The method does not exist: JSON-RPC error `-32601`.** When a child does not implement `extMethod`, or its dispatcher reaches the default branch, the SDK and the old child both answer this. [verified, `acpAgent.ts` line 17520; SDK `acp.js` lines 180–183]
2. **The handshake does not echo it.** In the `_meta` of `initialize` the daemon offers the heartbeat, the channel liveness probe, the retirement receipt and others, and the child echoes what it supports in the `_meta` of its response. The bridge treats anything not echoed as unsupported. [verified, `channel-handshake.ts`] There is one hard requirement: when the daemon has the external tool guard enabled, the child must answer `qwen-code/external-tool-guard-ready`, or the start fails.

What the daemon does today when it receives `-32601` [verified]:

- `craft/cancelPendingPrompt`: it falls back to the standard `session/cancel` (`session-control-plane.ts` lines 4572–4580). This is the only place in the bridge that handles the code specially.
- Other requests: the error is thrown upwards unchanged. The common error handling of the routes (`serve/src/server/error-response.ts`) has no branch for `-32601` and ends in HTTP 500. Some routes handle errors themselves; those were not read one by one.
- Notifications: the bridge drops unknown notifications. Known notifications can change session state. A Goal `_qwencode/start_turn` sets `goalTurnActive`; the matching `_qwencode/end_turn` clears it and signals that queued work can resume. While the flag is set, idle eviction skips the session.
- The other direction uses the same convention. When the child requests `craft/drainMidTurnQueue` and gets `-32601`, it stops draining the mid-turn queue for that session (according to comments in the bridge and `qwen-live`; the child's side was not read). The bridge also answers `-32601` to sub-session, Live and other requests from the child when the host has not connected the feature (`extMethod` in `bridgeClient.ts`). The `qwen-live` adapter keeps the feature off when `qwen/control/session/live-conversation` answers `-32601`.

The capabilities that the daemon advertises to clients (`serve/src/capabilities.ts`) are a static table of the daemon's own and do not look at what the child supports. When the new child lacks a method, clients still see the capability and get a 500 when they use it. Trimming the advertised capabilities per child belongs with the switch that picks the child. This design only provides the input: each child's `unsupported` list in the conformance cases.

### Conformance cases

**Where they live and how they run.** The cases are in `packages/acp-protocol/conformance/`, run from source with vitest, and are not part of `dist`. They start the child directly, speak ACP over standard input and output (the SDK's `ClientSideConnection`) and play the daemon themselves. No real daemon is involved, so the old core is not needed. `integration-tests/cli/acp-agent-loop-parity.test.ts` already connects to the old child this way with a fake model, which shows that it works. [verified] `npm run test:acp-conformance` runs them against `dist/cli.js`, so the bundle has to be built first.

**How any child is started.** Each child provides a description, the default export of a module. The environment variable `QWEN_ACP_CONFORMANCE_CHILD` holds the path of that module; without it, the old child's is used:

```ts
export interface ChildUnderTest {
  name: string;
  /**
   * The command that starts the child. `env` has the variables the daemon
   * sets and an isolated HOME.
   */
  launch(sandbox: {
    home: string;
    cwd: string;
    /** Every model request must go here. Set up two models, for a switch. */
    modelBaseUrl: string;
    /** An OpenAI Videos service; `env` makes Node.js trust its certificate. */
    videoBaseUrl: string;
    /**
     * A shell command to set up as a hook on the user's prompts. It prints
     * `{"terminalSequence": "…"}`.
     */
    promptHook: string;
    /** One for a hook that runs after each tool call that worked. */
    toolHook: string;
    env: Record<string, string>;
  }): Launch | Promise<Launch>;
  /** The child's tool call for each action; leave out what it has no tool for. */
  toolCalls: {
    [A in keyof Actions]?: (input: Actions[A]) => ToolCall;
  };
  /** What the child does not support yet, each with the reason or a link. */
  unsupported: {
    capabilities?: Partial<Record<OptionalCapability, string>>;
    daemonToChildRequests?: Partial<Record<MethodName, string>>;
    childToDaemonRequests?: Partial<Record<MethodName, string>>;
    childToDaemonNotifications?: Partial<Record<MethodName, string>>;
  };
  /** How long to wait for a message from the child; 10 seconds by default. */
  waitMs?: number;
}
```

The old child's description is `conformance/children/legacy-cli.ts`. It points the child at the fake model with environment variables and a settings file only, and imports nothing from the old core. The team that owns the new child keeps its description in `packages/qwen`.

**Fake model and sandbox.** `packages/qwen/e2e/helpers/` already has a version without dependencies: `fake-model.ts` (201 lines, an OpenAI-compatible service that replays a script in request order) and `sandbox.ts` (a separate HOME, project directory and git configuration). [verified] The conformance cases have a trimmed copy of each. Those files belong to the package of the team that owns the new child, so they are copied first; merging them can be discussed once the cases are stable.

**The fake model cannot replay in request order.** The two children send different numbers of model requests in different orders, because side requests for titles, suggestions, memory and so on have their own timing. Replaying in order would give a scripted reply to the wrong request. The fake model matches by content instead. The prompt of a case ends with a unique marker. A request belongs to the scripted conversation when it offers tools and what it adds after the last model answer is that prompt or the result of a scripted tool call. Every other request gets the same short text. A looser rule does not hold: the old child's memory request offers a tool and quotes the prompt inside a text of its own, and its suggestion request repeats the whole conversation with one more instruction. [verified] A Goal turn is the exception: the child writes its prompt and quotes the objective in it, so a case that scripts one asks for the looser rule. Recaps and general generation are the other exception: their requests offer no tools, so a case that is about one sets the answer for all requests without tools that contain its marker.

**Fake MCP server.** The MCP cases need servers to connect to. `fake-mcp-server.ts` offers fixed tools, resources and prompts over HTTP, without dependencies. Every path of it is a server of its own, so one process serves all cases and counts how often a child connects to each. For a server that a client of the daemon hosts, the case passes the messages it gets from the child to the same answers.

**Other fixtures.** Three messages need more than a model. A video is only published after the child has generated one, so the cases run an OpenAI Videos service over HTTPS, with a self-signed certificate that the child's environment trusts. A terminal sequence comes from a user's hook, so the child's description sets up the hook command it is given. A second command is for a hook after each tool call: artifacts that such a hook names for a call from an MCP app reach the daemon in a notification. Each case decides what that hook prints. The imitated daemon allows every tool call that asks for permission, unless the case decides about them.

**Settings and files.** The cases about MCP servers, skills, hooks and extensions change the settings, or add a skill or an extension, while the child runs, and then have the child read them again, as the daemon does. The two children use different fields and directories for some of them. Such a case writes both, so it stays the same for every child.

**A second start.** Two messages are about the end of a child: the daemon announces that it will stop it, and the next child tells what became of the shells. Such a case stops the child and starts it again with the same files, and the rest of its file goes on with the new one.

**Methods that need the model to call a tool.** 39 names go from the child to the daemon. Some of them (creating a sub-session, scheduling a task in the current session, channel delivery, Live and others) are sent only after the model calls a certain tool. Tool names are not part of this contract and differ between the two children, so a case names only the action (for example `readFile`), and `toolCalls` in the description turns it into that child's tool call. The list of actions grows with the families.

**What a case looks like.** One file per family, and one child shared by the cases of a file. A case only says what to send and what to assert. A `scenario` covers standard ACP and the handshake; the other three kinds each belong to one method. The two examples below are cases of step 4, simplified:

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
    // As strict as the bridge, which drops any other format.
    const timestamp = params['timestamp'] as string;
    expect(new Date(timestamp).toISOString()).toBe(timestamp);
  },
);
```

**What is asserted.** Each case checks the fields the bridge reads, echoed identifiers, and the validation it applies to incoming notifications. Negative cases follow each method’s wire response. An invalid channel ping rejects with `-32602`. On a valid session with a source service, `qwen/session/sources/remove` with an empty `sourceId` resolves with `{ sourceError: { code: 'invalid_source', message } }`. Include that error result in the method map and assert it on the resolved response before the bridge converts it to a local error. Where the daemon depends on the order of messages, as with the events of a generation, which it wants before the result, the case compares their positions in the child's output. The SDK starts on the next message before it is done with the last one, so the order in which handlers and promises run proves nothing.

The scenarios cover the handshake and its echo, session creation under the id the daemon asks for, one turn with a fake reply, and a cancelled turn followed by another one. Closing a session is a private method and has a case of its own. The Goal case, registered once for each of its two notifications, triggers an autonomous turn and observes both `_qwencode/start_turn` and `_qwencode/end_turn` notifications with `source: 'goal'` and the same session and turn IDs, in order. Once start arrives, a missing or mismatched end fails the case even if end is listed in `unsupported`. A child without Goal turns must emit neither Goal notification. The background-admission request has its own case.

**Proving that a case can fail.** The package has two "bad children" that implement only the handshake, session creation and prompting. One answers `-32601` to every private method, the other answers an empty object `{}` (which is what the fake child in `packages/serve/src/host.integration.test.ts` does [verified]). A meta-test runs every case against both. A method case that passes on either child is invalid and fails the meta-test. The scenarios have to pass on both, which shows that the method cases fail because of the method and not because of the fixtures. The bad children also send side requests like the old child's, which pins the matching rule of the fake model. Three more runs check the rules of the next paragraph on a bad child that lists what it lacks, lists what it has, or leaves out what it lacks. New cases are covered automatically.

**Recording unsupported methods.** Each case looks up the name in the `unsupported` group for its direction and message kind. The name type is the union of all names in `child/methods.ts`. The capabilities that the daemon offers and a child may leave out (active-work heartbeat, liveness, startup profile, retirement receipt) have a group of their own, which the handshake scenario reads: a listed one must be missing from the answer, any other must be there. The convention of `packages/qwen/e2e/helpers/pending.ts` applies: the case of a method listed in `unsupported` passes only when the child answers `-32601`. Once the child implements the method, or fails in another way, the case turns red and asks for the entry to be removed. Names that go from the child to the daemon have no `-32601` to look at, so the rule there is that the case of a listed request or notification passes only when nothing arrives within the waiting time after the triggering action; if it arrives, the case turns red. A child without a matching tool lists the name as well. The old child's list must be empty. The list therefore always matches reality and can be used directly as the input for trimming capabilities. The Legacy/Managed matrix in `serve/src/capability-parity.ts` is a precedent for the idea.

**Keeping the imitated daemon honest.** The cases build the handshake request themselves. To stop it from drifting away from the real bridge, a unit test in `acp-bridge` asserts that the result of `createChannelInitializeRequest()` equals the request the cases send, which is recorded in `conformance/initialize-request.json`. The existing smoke tests through a real daemon stay (`host.integration.test.ts` and Serve A/B).

**CI.** A root script, `test:acp-conformance`, runs the cases against the old child in the second shard of the `Integration Tests (no-AK)` job of `ci.yml`, which already has the build output, uses a fake model and needs no keys. The team that owns the new child adds its run to `harness-ci.yml`. The meta-test with the two bad children needs no build output and runs with the package's own unit tests.

**Size and time.** With step 4 the fixtures were about 1,100 lines, twice the estimate. Turn control brings them to about 1,500, including the meta-test and the bad child. The fake MCP server and the scripted side requests bring them to about 2,100, and tracking message order and adding agent actions brings them to about 2,300. The 16 cases of the lifecycle file are about 560 lines, the 18 of the turn control file about 580, the 18 of batch 6, in two files, about 600, the 9 of the history file about 440, the 18 of the MCP file about 760, the 15 of the generation file about 690, the 9 of the tasks file about 460, the 4 of the goal file about 245, the 5 of the agents file about 310, the 6 of the sub-sessions file about 290, the 6 of the sources file about 325, the 2 of the session records file about 200, the 2 of the skills file about 175, the 4 of the hooks file about 250, the 3 of the extensions file about 205, the 5 of the memory file about 240, the 5 of the UI file about 235, the 5 of the Live file about 225, the one of the channel file about 155, and the one of the tool guard file about 60. [measured] One case for each of the 146 entries across the three maps at 15–40 lines adds about 3,000–4,500 lines, arriving in batches with the families. [assumption] The suite now contains 157 cases. In earlier runs, the old child took about 8 seconds on a 10-core Mac, and one run against a bad child took 2 to 5 seconds. The new child took about 80 seconds, mostly waiting out the 10-second timeouts for messages listed as unsupported. [measured] The target for a full run stays under 5 minutes.

### Room for the client layer

- The layer between clients and the daemon will later go into `src/daemon/` of the same package, with the same kind of method map. The directories and exports of this design do not have to change for it.
- The `Serve*Status` types in `status.ts` are also the response bodies that the daemon forwards to HTTP clients. After they move into the package, the SDK gets the same types through the re-export at the old `acp-bridge` path; the SDK switches to the package when work on the client layer starts.
- `src/` depends on neither `node:*` nor any workspace package, so Web Shell and the published SDK can inline it later.
- `daemonEventTypes.ts` (SSE event names) belongs to the client layer and does not move now.

## Delivery plan

The order is names → conformance fixtures → params, results and cases family by family. Compared with the issue's order (names, params and results, events), the fixtures come before the types, and the types and cases of a family land in the same pull request. The reason: the param and result types are written by reading the old child's code, and only a passing case against the old child proves that a type describes what it really sends.

| Step | Contents                                                                                                                                                                                                                                                                                                                                                                                                                               | Checks                                                                                                                                                                                                                                  | What the team that owns the new child can start on                                          |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 0    | This design document, in both languages, under `docs/design/`. A small separate pull request deletes the two keys that are only declared.                                                                                                                                                                                                                                                                                              | Document formatting and links; nothing in the repository refers to the deleted keys.                                                                                                                                                    | Reviewing the scope of the contract and the list of names outside it.                       |
| 1    | The package and all of its wiring. `SERVE_STATUS_EXT_METHODS` and `SERVE_CONTROL_EXT_METHODS` move into `child/methods.ts` with their comments, and `status.ts` re-exports them. The lint rule and the manifest test for the dependency boundary.                                                                                                                                                                                      | `git diff --color-moved` shows only moves; build and type check; the SDK's `typecheck:public-surface` and build assertion; the inputs of `check:serve-fast-path-bundle` gain only the moved file; no change in Serve A/B.               | Using 104 names from a package without the old core.                                        |
| 2    | The other 41 names: the 21 notifications, `craft/*`, `_qwencode/*`, `qwen/session/*` and so on. Existing constants keep their identifiers and are re-exported in place; notification names without a constant go into a new table, `CHILD_NOTIFICATIONS`; literals in the child and the bridge become constants. Record expected names per direction and message kind for the coverage checks. Add the "one home for each name" check. | The change only replaces literals with constants of the same value; the new check passes; the test files and cases that run stay the same.                                                                                              | Using all 145 names.                                                                        |
| 3    | The 81 `_meta` and capability keys go into `child/meta-keys.ts`. Exported constants keep their identifiers and are re-exported in place; the others go into a new table, `META_KEYS`, and literals at both ends become constants. Keys defined in the old core are pinned by the comparison test in `acp-bridge`.                                                                                                                      | As above; the comparison test passes.                                                                                                                                                                                                   | Knowing which `_meta` keys to send and accept in the handshake and on each standard method. |
| 4    | The conformance fixtures, the two bad children and the meta-test, the old child's description, the handshake comparison test, four scenarios, and one method case for each of the three ways to register one (closing a session, the mid-turn queue, the last user prompt). CI.                                                                                                                                                        | The old child passes; on the two bad children the scenarios pass and no method case does; run time of the CI job.                                                                                                                       | Writing a description for the new child and running the cases against it.                   |
| 5–13 | One pull request per batch, two for a large one: the wire types of its families move into `child/families/` and are re-exported in place; the method maps gain their entries; call sites in the bridge and serve use the typed call; the old child's returns use `childResult`; assertions are added to `protocol-core-parity.test.ts` where needed; the conformance cases of the families.                                            | Type definitions only move, except the types from Appendix B that are defined anew; type check; the cases pass on the old child and fail on the bad ones; no change in Serve A/B; each map has fewer missing keys as its families land. | Implementing the methods of these families from their types and testing them.               |
| 14   | Closing: every private request of the bridge goes through the typed call, what it kept for methods without types is deleted, the check's list is empty, and the package has its README (the conventions of Appendix D).                                                                                                                                                                                                                | See "Validation and acceptance".                                                                                                                                                                                                        |                                                                                             |

**Batches and their order** (the count is the number of names in the contract, 145 in all): [measured]

| Batch | Families                                                            | Count | Why here                                                                                                                                                                                                       |
| ----- | ------------------------------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5     | Lifecycle (10), turn control (17)                                   | 27    | Everything a session needs to run one turn through the daemon: liveness probe, close, change of directory, start and end of a turn, cancelling, retry status, mid-turn queue. The new child needs these first. |
| 6     | Context and status (8), mode and model (10)                         | 18    | The state read when a session is opened. Most result types are in `status.ts` already, so this is closest to a pure move.                                                                                      |
| 7     | History (9)                                                         | 9     | Next to the session storage boundary, and its types reference `chatRecordingService.ts`. Doing it early brings that boundary into view.                                                                        |
| 8     | MCP (16)                                                            | 16    |                                                                                                                                                                                                                |
| 9     | Generation (15)                                                     | 15    | Titles, recaps, side questions, general generation.                                                                                                                                                            |
| 10    | Tasks and workflows (9), sub-agents and sub-sessions (10), goal (4) | 23    | Holds 8 requests from the child to the daemon, for which the new kernel needs outbound hooks.                                                                                                                  |
| 11    | Sources and artifacts (12)                                          | 12    |                                                                                                                                                                                                                |
| 12    | Skills and extensions (4), hooks (4), memory (5)                    | 13    | Workspace management; a session runs without it.                                                                                                                                                               |
| 13    | UI (5), Live (5), channel (1), external tool guard (1)              | 12    | Each needs a special host feature, so these come last.                                                                                                                                                         |

A name that is added after this count joins the batch of its family. `qwen/status/session/team` is in batch 10, `qwen/control/compiled-index/reload` in batch 12. The last names came after the batch of their family and are in batch 13: `qwen/control/channel/prepare_shutdown`, `qwen/control/session/recovered-shells-delivered`, `qwen/control/resolve-session-access`, `qwen/notify/session/llm-request-dispatched` and `qwen/notify/session/permission-cancelled`.

After batch 5 the order can follow the order in which the new child is implemented. The batches do not depend on one another.

**The first milestone is batches 5–7, 54 names.** At that point the contract covers what it takes to open a session, run a turn and read the history back. The shape of the cases, the run time and the effort per batch are checked against real numbers there, and the pace of the remaining batches is decided afterwards.

**Rules while this is in progress**, as in `docs/design/2026-12-08-serve-package.md`:

- A moved definition leaves a re-export at its old path, so consumers do not change; new code uses the new path. `status.ts` and `bridgeTypes.ts` do not move as files. A moved definition is replaced by a re-export in the original file, and the rest of the file stays as it is.
- Definitions move unchanged. A problem found on the way is fixed first, in its own pull request.
- An open pull request that changes a moved definition conflicts in the old file, and its author carries the change to the new file. The conflict is intended: it prevents two copies that drift apart.
- Before the pull request of a family opens, the open pull requests that change its definitions are listed on #21209. One that is about to merge goes first.
- The "one home for each name" check of step 2 is a test in `scripts/tests/`: in production code, a string literal that matches the pattern of a private method name may appear only in the protocol package. Compare retained copies in the published `channels/base` and `qwen-live` packages with the protocol tables. Also pin two specific file/name pairs to their table entries: `_qwencode/end_turn` in `packages/vscode-ide-companion/src/services/acpConnection.ts` and `qwen/control/session/external_record` in `packages/core/src/agents/session-agents/contract.ts`. Check that each retained literal is present and equals its protocol value. The other exceptions are the locations of the 29 names outside the contract. Pull request CI runs on a trial merge with main [assumption], so a new literal on a branch cut before the move is caught by its next CI run. A pull request whose CI has already finished does not run again and could turn main red when it merges, so the open pull requests are scanned once before and once after this check merges.

## Decisions and reasons

- **A new package, not an extension of `@qwen-code/sdk-protocol`.** `sdk-protocol` has three value imports from the old core (`shellResult`, `hook-lifecycle-contract`), depends on `acp-bridge`, and references the SDK's source in its types, for which its `rootDir` is set to `packages/`. [verified] It holds the transcript and lifecycle reducers that the SDK and Web Shell share, which is client-side logic. With the contract in there, `packages/qwen` would pull in the old core, which defeats the goal.
- **Plain types with method maps, no run-time schemas and no generation.** The three options compared:

  |                                       | Plain types + method maps (chosen)                                           | Run-time schemas (zod) as the source                                                                                                   | Generated from a schema              |
  | ------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
  | Migrating the existing types          | 244 exported types move as they are and can be reviewed with `--color-moved` | Every type is rewritten as a schema and inferred back; optional fields and the difference between `undefined` and `null` change easily | The same, plus a generator toolchain |
  | The 28 open pull requests             | Conflicts only at moved definitions                                          | Every rewritten type conflicts, and an author's change cannot be carried over mechanically                                             | The same                             |
  | Dependencies                          | None                                                                         | The package carries zod (every side has zod 4, but not the same version everywhere)                                                    | A generator                          |
  | Drift between the ends                | Type error                                                                   | Type error, plus an optional run-time rejection                                                                                        | Type error                           |
  | Checking an external process's output | Conformance cases                                                            | The schema can validate it                                                                                                             | A validator can be generated         |
  | Users outside TypeScript              | Not supported                                                                | Not supported                                                                                                                          | Supported                            |

  This layer has no users outside TypeScript (see point 4 under "The issue's four questions"), so nobody benefits from generation. The one real benefit of schemas is checking the new child's output. The conformance cases already do that, and they only need to assert the fields that the bridge really reads.

- **No run-time validation.** Validation in the product path would reject payloads that pass today. That is a change of wire behavior and contradicts "nothing on the wire changes". The old child already validates params by hand, and the bridge already parses what the child sends as untrusted input. Both stay as they are.
- **The old core does not change, and assertions in `acp-bridge` pin the agreement.** The alternative is for the old core to `import type` from the protocol package, leaving a single definition. It was not chosen: it changes several widely used core modules and adds a dependency to core's build graph, while the old core is the side to be replaced here. The assertion file is a few dozen lines at most and is deleted as a whole when the old core is retired.
- **`_meta` keys count as part of the contract, like method names.** The private `_meta` that the daemon sends in the handshake and with each `session/prompt` decides how the child behaves (handshake negotiation, prompt origin, retries, attachments and so on). A new child that does not know these keys behaves differently. They are only string constants and move the same way as the names. The types of their values are added with their families in steps 5–13.
- **The cases connect to the child directly and do not go through the daemon.** Going through the daemon would bring in serve and the old core, and the team that owns the new child could not run the cases in its own package. A failure would also not say whether the child or the daemon is at fault. The price is that the cases have to play the daemon; the handshake comparison test and the existing smoke tests through a daemon keep that in check.
- **Published packages keep their copies.** `channel-base` and `qwen-live` are published to npm and depend on no private workspace package today. [verified] Making them depend on one would require changing how they are bundled, which is beyond this work. Copies pinned by a check are enough.

## The issue's four questions

1. **A new package or an extension of `sdk-protocol`:** a new package, `@qwen-code/acp-protocol`, for the reasons above.
2. **The order:** names → conformance fixtures → params, results and cases family by family. The event types (SSE) belong to the client layer and are out of scope here.
3. **Whether the JSON contract schemas of the Managed runtime belong in it:** no. The directory named in the issue is now `packages/serve/src/contracts/` (4 schemas and 12 sample files). It describes the contract between the daemon, the Managed Agent server and the runtime agent, and tests in Java and in serve read it by file path. A second group is in `packages/core/src/managed-runtime/contracts/`, which the Java code of the Managed Agent server uses as well. [verified] That is another boundary with other users, and moving them would also affect paths on the Java side.
4. **How the Python and Java SDKs stay in step:** they do not speak this layer, so nothing is needed for it. The Python SDK and the Java `qwencode` module speak the CLI's stream-json protocol; the Java `client` module is a general client for standard ACP. None of the three contains a private method name or a `_qwen/` name in its source. [verified by text search] Standard ACP was upgraded in #4227 and does not depend on this package. Whether to generate JSON Schema from the TypeScript definitions is decided when work on the client layer starts and these SDKs actually need to speak `_qwen/*`.

## Deliberately left out

- Rewriting the signature of the old child's `extMethodInternal`, or splitting its file.
- Changing the code of `channels/base`, `qwen-live` or the VS Code extension.
- A protocol version number or a new capability negotiation. The existing per-item handshake echo and `-32601` are enough.
- Trimming the capabilities that the daemon advertises per child.
- Moving behavior such as `parse*`, `createIdle*` and the error classes into the package.
- Merging the two fake model implementations.
- The value dependencies on the old core in files such as `sessionArtifacts.ts` and `transcript-replay.ts`. They are the bridge's implementation, not protocol definitions.

## Risks

- **Many wiring points.** The new package has to be connected in the tsconfig paths, the vitest aliases, the dev loader, the SDK's type bundling, the bundle input check, the CI path filters and more, and each one fails differently when it is missed. Step 1 therefore moves only two tables, which separates wiring problems from content problems. [assumption: nothing was built]
- **Conflicts with open pull requests.** 28 open pull requests change protocol-related files. Thanks to the re-exports, imports do not have to change; conflicts in the definitions themselves are contained by the announcements and by going family by family.
- **Wrong types.** The param and result types are written by reading code, and optional fields, `null` and `undefined` are easy to get wrong. Passing the cases on the old child is a condition for merging each family, and the assertions against the old core are a second barrier.
- **Cases prove only the fields they assert.** Without a schema there is no guarantee that every field is right. The cases follow the places where the bridge reads, so they cover what the daemon really depends on; mistakes in other fields are left to the types and to review. If that turns out not to be enough, a validator can be generated from the types later. The method maps will already exist, so the change is incremental.
- **The imitated daemon drifts from the real one.** The handshake request has a comparison test, the params of other requests are constrained by the same method maps, and the smoke tests go through a real daemon.
- **Unwritten conventions outside the contract.** The order of notifications, the content of `_meta` in `session/update`, the session file format, launch arguments and environment variables, and tool names all affect the daemon and its clients but are not in the method maps. The scenarios cover only part of the first two; the last three are declared boundaries.
- **Advertised capabilities differ from actual support.** When the new child lacks a method, clients get a 500. That belongs to the team that owns the new child; this design only points it out and provides the list.
- **Some `_meta` keys may still be missing.** The 81 come from a text search, a syntax-tree scan and reading the code, which can still miss a key that shared functions read and write. When steps 5–13 add the types of each message, the fields both ends really read and write decide, and a missed key is added then.
- **CI time and stability.** The conformance cases start a real old child. The cases of a file share one child. The measured times are under "Conformance cases"; the first batches show whether the target of 5 minutes holds.

## Validation and acceptance

For every pull request:

- the moved definitions are moves only, reviewed with `git diff --color-moved`;
- build and type check pass, and the test files and cases that ran before still run;
- the bundle's inputs differ only by the moved files and the re-exports left behind, and Serve A/B shows no change;
- files over 5,000 lines do not grow.

When everything is done:

|               | Criterion                                                                                                                                                                                                                                                                                                                                                         |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dependencies  | The `dependencies` of `@qwen-code/acp-protocol` is empty; `src/` references neither `@qwen-code/*` nor `node:*`; the lint rule and the manifest test run in CI.                                                                                                                                                                                                   |
| Names         | Each of the 145 names, and each one added since, is defined in one place. The "one home for each name" check passes, and its exceptions hold only the retained copies and out-of-scope names listed in step 2.                                                                                                                                                    |
| Types         | The keys of each map match its own inventory. No `extMethod` call in the bridge or serve bypasses the typed call. The one exception is the restricted turn, which serve sends to a worker of its own: it checks the params against the contract and parses the reply. No private method of the old child returns through `as unknown as Record<string, unknown>`. |
| Old core      | `protocol-core-parity.test.ts` and the comparison test for `_meta` keys pass.                                                                                                                                                                                                                                                                                     |
| Conformance   | The old child passes every case with an empty `unsupported` list. On the two bad children the scenarios pass and no method case does. The cases run in the `Integration Tests (no-AK)` job.                                                                                                                                                                       |
| New child     | With only the protocol package and the ACP SDK as dependencies, `packages/qwen` can write a `Partial<ChildRequestHandlers>` and run the conformance cases. The package's tests contain a sample of this that compiles.                                                                                                                                            |
| Wire          | The CLI, hosted and SDK integration tests pass, and Serve A/B shows no change.                                                                                                                                                                                                                                                                                    |
| Documentation | The design documents in both languages match, and the package's README records the conventions of Appendix D.                                                                                                                                                                                                                                                     |

## Settled points

These were settled on 2026-12-24. This section is updated if one of them has to change during the work.

1. **Scope.** Only the layer between the daemon and the child for now, with the conformance cases as part of the deliverable.
2. **Order.** The conformance fixtures come after the names and before the types; the types and cases of a family land in the same pull request.
3. **24 names stay outside the contract:** the 18 without a caller in this repository and the 6 used only by the VS Code extension. The daemon never sends or handles them. They serve clients that start `qwen --acp` themselves: the VS Code extension, the public project [`botiverse/oar`](https://github.com/botiverse/oar) (`qwen/providers/list`, `qwen/providers/connect`), and the Electron versions of OpenWork before 0.2. The desktop app connects only through `qwen serve` and is not affected. If the new child does not implement these methods, clients that connect directly lose the matching features; the team that owns the new child decides whether to keep them.
4. **Session storage.** For now it belongs to the team that owns the new child.

These follow the recommendations of this design:

5. **Package name and location.** `packages/acp-protocol`, named `@qwen-code/acp-protocol`, with the layer between the daemon and the child in `src/child/`.
6. **Agreement between the old core and the contract.** The assertion file in `acp-bridge`; the old core does not change.
7. **Published packages.** `channel-base` and `qwen-live` keep their own string copies, pinned by the check.
8. **Cleanup.** The two keys that are only declared are deleted before step 1. The two names left by the Todo Stop Guard are deleted by the second pull request of its removal and do not enter the package.
9. **CI.** The old child's conformance run goes into `Integration Tests (no-AK)`; the team that owns the new child adds its run to `harness-ci.yml`.

## Appendix A: Inventory

Totals. [measured]

| Group                                           | Count |
| ----------------------------------------------- | ----- |
| All names found in production code and tests    | 189   |
| Only in tests                                   | 10    |
| Prefix strings (used with `startsWith`)         | 5     |
| Names in production code                        | 174   |
| In the contract                                 | 145   |
| — daemon → child, request                       | 106   |
| — child → daemon, request only                  | 17    |
| — child → daemon, notification only             | 21    |
| — child → daemon, both request and notification | 1     |
| Used only by other clients                      | 6     |
| No caller in this repository                    | 18    |
| Half removed                                    | 3     |
| Declared only                                   | 2     |

### The 145 names in the contract

Families are assigned by keywords in the names. They only serve to form batches and are not part of the contract.

| Family                           | daemon → child, request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | child → daemon, request                                                                                                                                                                                                                      | child → daemon, notification                                                                                                                                                                                                                          |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lifecycle (10)                   | `qwen/control/session/cd`<br>`qwen/control/session/close`<br>`qwen/control/session/parent`<br>`qwen/control/session/source`<br>`qwen/control/workspace/change`<br>`qwen/control/workspace/directories`<br>`qwen/control/workspace/reload`<br>`qwen/status/channel/ping`<br>`qwen/status/workspace/resource`                                                                                                                                                                                                                  | —                                                                                                                                                                                                                                            | `qwen/notify/channel/active-work`                                                                                                                                                                                                                     |
| Turn control (17)                | `_qwencode/skip_retry_delay`<br>`craft/cancelPendingPrompt`<br>`craft/midTurnSendNow`<br>`qwen/control/session/continue`<br>`qwen/control/session/restrictedTurn`<br>`qwen/control/session/turnSkillLease`<br>`qwen/control/session/turn_status`                                                                                                                                                                                                                                                                             | `_qwencode/start_turn`<br>`_qwencode/publish_video_artifact`<br>`craft/drainMidTurnQueue`<br>`craft/waitForGoalHandoff`                                                                                                                      | `_qwencode/end_turn`<br>`_qwencode/start_turn`<br>`qwen/notify/session/last-user-prompt`<br>`qwen/notify/session/prompt-suggestion`<br>`qwen/notify/session/recency`<br>`qwen/notify/session/retry-status`<br>`qwen/notify/session/terminal-sequence` |
| Context and status (8)           | `qwen/control/session/shell_history`<br>`qwen/status/session/context`<br>`qwen/status/session/context_usage`<br>`qwen/status/session/lsp`<br>`qwen/status/session/stats`<br>`qwen/status/session/supported_commands`<br>`qwen/status/workspace/preflight`<br>`qwen/status/workspace/tools`                                                                                                                                                                                                                                   | —                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                     |
| Mode and model (10)              | `qwen/control/session/approval_mode`<br>`qwen/control/session/language`<br>`qwen/control/session/model-usage`<br>`qwen/control/user/language`<br>`qwen/control/workspace/model-providers/reload`<br>`qwen/permissions/setRules`<br>`qwen/status/workspace/providers`                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                            | `qwen/notify/daemon/model-route-health`<br>`qwen/notify/session/mode-update`<br>`qwen/notify/session/model-update`                                                                                                                                    |
| History (9)                      | `qwen/control/session/branch`<br>`qwen/control/session/messages_delete`<br>`qwen/control/session/rewind`<br>`qwen/session/loadUpdates`<br>`qwen/status/session/message_groups`<br>`qwen/status/session/rewind_snapshots`<br>`qwen/status/session/transcript`<br>`qwen/status/session/turn_index`                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                            | `qwen/notify/session/recording-degraded`                                                                                                                                                                                                              |
| MCP (16)                         | `qwen/control/session/mcp/runtime-add`<br>`qwen/control/session/mcp/runtime-remove`<br>`qwen/control/workspace/mcp/initialize`<br>`qwen/control/workspace/mcp/manage`<br>`qwen/control/workspace/mcp/reload`<br>`qwen/control/workspace/mcp/restart`<br>`qwen/control/workspace/mcp/runtime-add`<br>`qwen/control/workspace/mcp/runtime-remove`<br>`qwen/session/mcp-app/call`<br>`qwen/session/mcp-app/cancel`<br>`qwen/status/workspace/mcp`<br>`qwen/status/workspace/mcp/resources`<br>`qwen/status/workspace/mcp/tools` | `qwen/control/client_mcp/message`                                                                                                                                                                                                            | `qwen/notify/session/mcp-budget-event`<br>`qwen/notify/session/mcp-changed`                                                                                                                                                                           |
| Generation (15)                  | `qwen/control/session/btw`<br>`qwen/control/session/chapter_title`<br>`qwen/control/session/feedback`<br>`qwen/control/session/generation/cancel`<br>`qwen/control/session/generation/start`<br>`qwen/control/session/recap`<br>`qwen/control/session/side_task`<br>`qwen/control/session/title`<br>`qwen/control/session/title/suggest`<br>`qwen/control/session/title/suggest/cancel`<br>`qwen/control/workspace/generation/cancel`<br>`qwen/control/workspace/generation/start`                                           | —                                                                                                                                                                                                                                            | `qwen/notify/session/generation/event`<br>`qwen/notify/session/title-update`<br>`qwen/notify/workspace/generation/event`                                                                                                                              |
| Tasks and workflows (9)          | `qwen/control/session/task/cancel`<br>`qwen/control/session/task/retry-download`<br>`qwen/control/session/task/workflow-action`<br>`qwen/control/workspace/session-workflow`<br>`qwen/status/session/saved_workflow`<br>`qwen/status/session/task_runtime`<br>`qwen/status/session/tasks`                                                                                                                                                                                                                                    | `qwen/control/scheduled-task/create-current`<br>`qwen/control/workflow/ancestor-trust`                                                                                                                                                       | —                                                                                                                                                                                                                                                     |
| Sub-agents and sub-sessions (10) | `qwen/control/session/fork_agent`<br>`qwen/control/workspace/agents/generate`<br>`qwen/status/session/agent_trace`<br>`qwen/status/session/agents`                                                                                                                                                                                                                                                                                                                                                                           | `qwen/control/autofix-watch/update`<br>`qwen/control/cancel-sub-session-query`<br>`qwen/control/create-sub-session`<br>`qwen/control/query-sub-sessions`<br>`qwen/control/resolve-sub-session-workspace`<br>`qwen/control/session-reference` | —                                                                                                                                                                                                                                                     |
| Goal (4)                         | `qwen/control/session/goal/clear`<br>`qwen/control/session/goal/control`<br>`qwen/control/session/goal/get`                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                                                                                                                                                                                                                            | `qwen/notify/session/goal-changed`                                                                                                                                                                                                                    |
| Sources and artifacts (12)       | `qwen/control/session/artifacts/persist`<br>`qwen/control/session/background_notification`<br>`qwen/control/session/external_record`<br>`qwen/control/session/managed-conversation-binding/commit`<br>`qwen/control/session/managed-conversation-binding/release`<br>`qwen/session/sources/copy`<br>`qwen/session/sources/list`<br>`qwen/session/sources/remove`<br>`qwen/session/sources/upsert`<br>`qwen/status/session/resources`                                                                                         | —                                                                                                                                                                                                                                            | `qwen/notify/session/artifact-event`<br>`qwen/notify/session/sources-changed`                                                                                                                                                                         |
| Skills and extensions (4)        | `qwen/control/workspace/extensions/refresh`<br>`qwen/control/workspace/skills/refresh`<br>`qwen/status/workspace/extensions`<br>`qwen/status/workspace/skills`                                                                                                                                                                                                                                                                                                                                                               | —                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                     |
| Hooks (4)                        | `qwen/control/workspace/hooks/approve`<br>`qwen/control/workspace/hooks/reload`<br>`qwen/status/session/hooks`<br>`qwen/status/workspace/hooks`                                                                                                                                                                                                                                                                                                                                                                              | —                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                     |
| Memory (5)                       | `qwen/control/workspace/memory/dream`<br>`qwen/control/workspace/memory/forget`<br>`qwen/control/workspace/memory/import/plan`<br>`qwen/control/workspace/memory/remember`<br>`qwen/control/workspace/memory/remember/availability`                                                                                                                                                                                                                                                                                          | —                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                     |
| UI (5)                           | `qwen/control/session/mod_row`<br>`qwen/session/generated-ui/state/get`<br>`qwen/session/generated-ui/state/set`                                                                                                                                                                                                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                            | `qwen/notify/session/mod-log`<br>`qwen/notify/session/pr-binding`                                                                                                                                                                                     |
| Live (5)                         | `qwen/control/session/live-conversation`<br>`qwen/control/session/live-transcript`                                                                                                                                                                                                                                                                                                                                                                                                                                           | `qwen/control/live/capture-screen-context`<br>`qwen/control/live/speak-to-user`<br>`qwen/control/live/task-tool`                                                                                                                             | —                                                                                                                                                                                                                                                     |
| Channel (1)                      | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `qwen/control/channel-delivery`                                                                                                                                                                                                              | —                                                                                                                                                                                                                                                     |
| External tool guard (1)          | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `qwen/control/external_tool_guard/prepare`                                                                                                                                                                                                   | —                                                                                                                                                                                                                                                     |

`_qwencode/start_turn` appears in both child-to-daemon columns. It counts once among the 145 distinct names and once in each of the two maps (146 entries across all three maps).

### The 29 names outside the contract

| Group                                  | Names                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Used only by the VS Code extension (6) | `authenticate/update`<br>`deleteSession`<br>`getAccountInfo`<br>`renameSession`<br>`restoreSessionHistory`<br>`rewindSession`                                                                                                                                                                                                                                                                                                                                                                                                                              |
| No caller in this repository (18)      | `qwen/permissions/getSettings`<br>`qwen/providers/connect`<br>`qwen/providers/list`<br>`qwen/session/recordTextElements`<br>`qwen/settings/getCore`<br>`qwen/settings/getMemory`<br>`qwen/settings/getMemoryPaths`<br>`qwen/settings/getPath`<br>`qwen/settings/removeHook`<br>`qwen/settings/removeMcpServer`<br>`qwen/settings/setCoreValue`<br>`qwen/settings/setExtensionSetting`<br>`qwen/settings/setHook`<br>`qwen/settings/setMcpServer`<br>`qwen/settings/setMemory`<br>`qwen/skills/delete`<br>`qwen/skills/install`<br>`qwen/skills/setEnabled` |
| Half removed (3)                       | `_qwencode/slash_command`<br>`craft/claimTodoStopGuardContinuation`<br>`craft/todoStopGuardQueueReleased`                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Declared only (2)                      | `qwen/status/workspace/agents`<br>`qwen/status/workspace/memory`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### Standard ACP methods

Used by the two sides [measured by text search]: the bridge calls `initialize`, `session/new`, `session/load`, `session/resume`, `session/prompt`, `session/cancel`, `session/set_mode` and `session/set_config_option`; the child calls `session/update`, `session/request_permission`, `fs/read_text_file` and `fs/write_text_file`. Every kind of `sessionUpdate` that the child sends is a standard one.

## Appendix B: Old core types referenced by `status.ts` and `bridgeTypes.ts`

28 in all. [measured] "Imports of that file" gives a rough idea of how hard the type is to take out of core: 0 means the file is a contract file that depends on nothing else.

| Type                                                                                                   | Defined in the old core at                  | Imports of that file |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------- | -------------------- |
| `GoalControlRequest`, `GoalSnapshotV2`, `GoalStateResponse`, `GoalStatus`                              | `goals/goal-protocol.ts`                    | 0                    |
| `SessionExternalRecordRequest`, `SessionExternalRecordResponse`                                        | `agents/session-agents/contract.ts`         | 0                    |
| `SessionAutomaticMemoryPolicy`, `EffectiveAutomaticMemoryPolicy`                                       | `memory/automatic-memory-policy.ts`         | 0                    |
| `ApprovalMode` (enum)                                                                                  | `config/approval-mode.ts`                   | 1                    |
| `BackgroundNotificationTurn`                                                                           | `utils/background-turn-context.ts`          | 1                    |
| `BundledGeneratedUiStatus`                                                                             | `config/generated-ui.ts`                    | 1                    |
| `ChannelWorkflowOrigin`                                                                                | `utils/invocation-context.ts`               | 1                    |
| `GeneratedUiStateSnapshot`, `GeneratedUiStateWriteResult`                                              | `services/generated-ui-state.ts`            | 2                    |
| `SessionSourceInput`, `SessionSourcesResult`, `SessionSourceUpsertResult`, `SessionSourceRemoveResult` | `services/session-sources.ts`               | 2                    |
| `UsageHistory`                                                                                         | `telemetry/usage-history.ts`                | 4                    |
| `SessionGroupPresetColor`                                                                              | `services/session-organization-service.ts`  | 5                    |
| `SessionPromptReconciliationResult`, `SessionPromptReconciliationTarget`                               | `services/session-prompt-reconciliation.ts` | 6                    |
| `HookEventName` (enum)                                                                                 | `hooks/types.ts`                            | 8                    |
| `McpAppToolResult`                                                                                     | `tools/tools.ts`                            | 14                   |
| `VideoTaskSnapshot`                                                                                    | `services/video-task-manager.ts`            | 15                   |
| `ManagedToolV2Client`                                                                                  | `tools/managed-tool-runtime.ts`             | 18                   |
| `TurnResultCode`, `TurnResultErrorPayload`                                                             | `services/chatRecordingService.ts`          | 96                   |

`status.ts` also has one value import, `SkillError` (`skills/types.ts`), used by `mapDomainErrorToErrorKind`. That function and the four error classes stay in `acp-bridge` and do not enter the package.

## Appendix C: How the inventory was counted

A script that only reads source text made the inventory; no build is needed. Its rules:

- Names come from the two `SERVE_*_EXT_METHODS` tables, from constants of the form `const X = '<method name>'`, and from string literals that match the pattern of a private method name.
- "Handled by the child" means that the name appears on a `case` or `method ===` line between `extMethod` and the default branch of the dispatcher in `acpAgent.ts`. "Handled by the bridge" means a `method ===` line in `extMethod` or `extNotification` of `bridgeClient.ts`.
- "Has a caller in the daemon" means that non-test code in `acp-bridge` or `serve` refers to the name somewhere other than where it is handled or defined. The 48 names with a single reference were read one by one, and all of them are real calls. [verified]
- It cannot see method names built by concatenation, or renamed imports. Neither was found in the inventory, but they cannot be ruled out.

## Appendix D: Conventions for the package's README that this design does not handle

These are the conventions at the baseline for how the daemon starts the child [verified]; the [README](../../packages/acp-protocol/README.md) has the current ones. The new child has to adapt to them, which belongs to the team that owns it:

- **Entry.** The bridge runs the script that `QWEN_CLI_ENTRY` points to with `process.execPath`, or `process.argv[1]` when it is not set (`spawnChannel.ts` lines 453–454).
- **Arguments.** `--acp`, plus `--experimental-lsp`, `--restore-ask-user-question` and `--openai-logging-dir=<directory>` depending on the configuration (`serve/src/acp-child-extra-args.ts`). The Managed engine adds `--acp-execution-engine managed`.
- **Environment variables.** The bridge sets `QWEN_CODE_NO_RELAUNCH=true` and `QWEN_CODE_SERVE=1`, and removes `QWEN_SERVER_TOKEN` and a few other credentials of the daemon's own from the child's environment. The private parent capability reaches the child through `QWEN_CODE_PRIVATE_ACP_CAPABILITY` and is then presented in the `_meta` of `initialize`; the child uses it to decide whether to trust this parent.
- **Handshake.** See "Optional support".
- **Tool names.** The new CLI's tool names differ from the old ones (`run_shell_command` → `Bash` and others, `packages/qwen/src/legacy-tool-names.ts`), which affects how clients render tools and how permission rules match.
- **Session storage.** The daemon reads session files directly through the old core's `SessionService`.
