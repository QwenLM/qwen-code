# `@qwen-code/acp-protocol`

The private contract between the `qwen serve` daemon and its ACP child: the names of the methods and notifications they exchange, the keys they put into `_meta`, the types of what these carry, and conformance cases that show whether a child keeps to it. Standard ACP comes from `@agentclientprotocol/sdk` and is not repeated here.

The package is private and is bundled into the CLI. Its [design](../../docs/design/2026-12-24-acp-protocol-package.md) has the reasons behind it and the inventory of the names.

## What is where

| Path                      | Holds                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `src/child/methods.ts`    | The names of the methods and notifications.                                                          |
| `src/child/meta-keys.ts`  | The private `_meta` keys, grouped by the message that carries them.                                  |
| `src/child/families/*.ts` | What each message carries, one file per subject.                                                     |
| `src/child/contract.ts`   | The three maps from a name to its types, one per direction and kind, and the types that read them.   |
| `src/transcript/`         | Reads session files of the new CLI. It is shared by the daemon and the new child, not a wire format. |
| `conformance/`            | The conformance cases. They are not part of the build output.                                        |

There is no root entry. Import by path, for example `@qwen-code/acp-protocol/child/methods.js`.

`src/` imports only its own modules and types from the ACP SDK. A lint rule and `scripts/tests/acp-protocol-boundary.test.js` check this. The package holds names, types, limits, and functions that both ends must compute alike. What only one end does, such as parsing a message, stays at that end.

The types say what the other end promises. They do not check it, so each end still validates what it cannot trust. These helpers tie the calls to the types:

- the daemon sends with `requestChild` (`packages/acp-bridge/src/channel/request-child.ts`);
- the old child answers with `childResult` and sends with `requestDaemon` and `notifyDaemon` (`packages/cli/src/acp-integration/child-protocol.ts`);
- a new child can type its handlers as `Partial<ChildRequestHandlers>`, and leaves out what it does not support.

## Adding or changing a message

1. Add the name to `methods.ts`, and to the list of its direction in `methods.test.ts`. Production code does not spell it anywhere else, apart from the copies that `scripts/tests/acp-protocol-names.test.js` lists.
2. Add its params and result to the map in the file of its family. The type test in `methods.test.ts` fails for a name without types. A new family also goes into `contract.ts`.
3. If the old core has a type for the same data, compare the two in `packages/acp-bridge/src/protocol-core-parity.test.ts`.
4. Add a conformance case.
5. If the new child does not have the message yet, list it as unsupported in `packages/qwen/e2e/conformance-child.ts`.

## Conformance cases

The cases play the daemon. They start a real child with a fake model and an isolated home directory, and need no network and no keys.

```bash
# The old child, from the bundled CLI. Needs `npm run build && npm run bundle`.
npm run test:acp-conformance

# The new child. Needs `npm run build`.
npm --workspace packages/qwen run test:conformance

# Only the files whose name contains "live"
npm run test:acp-conformance -- live
```

To run them against another child, describe it in a module whose default export is a `ChildUnderTest` (`conformance/child-under-test.ts`), and set `QWEN_ACP_CONFORMANCE_CHILD` to the path of that module.

**A child that lacks a message** lists it under `unsupported`. The case then passes only while the message is really missing: the child answers the request with `-32601`, or never sends the request or notification. It fails as soon as the child has the message, so the list cannot go stale.

**When you write a case:**

- Check what the other end reads, not the wording of a text.
- Send the message that the case is about before anything else that a child may leave out. The package's unit tests run every case against two children that have none of the private methods, one that refuses them and one that answers `{}`. A case that belongs to a message has to fail on both.
- To have the model use a tool, name an action (`act`). Each child maps the actions to its own tools.

## How the daemon starts the child

A child has to accept the following. The code is in `packages/acp-bridge/src/channel/`.

- **Entry.** The daemon runs the script in `QWEN_CLI_ENTRY`, or its own entry script when that is not set, with its own Node.js executable. The working directory is the workspace. The two speak newline-delimited JSON over stdin and stdout, so nothing else may be printed to stdout.
- **Arguments.** `--acp`, and depending on the configuration `--experimental-lsp`, `--restore-ask-user-question` and `--openai-logging-dir=<directory>`. The Managed engine adds `--acp-execution-engine managed`.
- **Environment.** The child inherits the daemon's environment without the daemon's own credentials, such as `QWEN_SERVER_TOKEN`. `QWEN_CODE_NO_RELAUNCH=true` tells it not to start itself again, `QWEN_CODE_SERVE=1` that a daemon started it.
- **Trust.** `QWEN_CODE_PRIVATE_ACP_CAPABILITY` holds a secret that is new for each child. The daemon repeats it in the `_meta` of `initialize`, which proves to the child that the other end is the process that started it.
- **Handshake.** In the `_meta` of `initialize` the daemon offers the active work heartbeat, the liveness probe, the startup profile and the retirement receipts. A child that supports one of them answers with the same key, and the daemon treats the others as unsupported. When the external tool guard is on, the child has to confirm it, or the start fails.
- **Methods it does not have.** The child answers `-32601`. For a few methods the daemon has a fallback, such as the standard `session/cancel` for `craft/cancelPendingPrompt`. The other requests fail, which a client of the daemon usually sees as an HTTP 500.
- **Tool names.** Clients render tool calls, and permission rules match them, by the tool's name. The new CLI uses other names than the old one, for example `Bash` instead of `run_shell_command`.
- **Session files.** The daemon also reads the stored sessions itself, through `SessionService` of the old core, without asking the child.
