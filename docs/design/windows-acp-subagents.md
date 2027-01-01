# External ACP subagents on Windows

[English](windows-acp-subagents.md) | [简体中文](windows-acp-subagents.zh-CN.md)

## Problem and scope

[Issue #11512](https://github.com/QwenLM/qwen-code/issues/11512) tracks a
Windows startup failure. The ACP executor rejects every command before the
handshake, including a direct path to an executable. Simply removing the guard
leaves npm adapters broken because Windows installs a batch launcher beside an
extensionless shell script.

Enable native Windows launches for `executor.kind: acp`, including the built-in
`claude-code` agent. Keep the existing trust, safe mode, permission and time
limit checks. The Codex app-server executor retains its own platform check.
POSIX, including WSL, keeps its existing launch path.

## Command resolution

Resolve an explicit path against the target workspace. Reject roots, trailing
separators and final `.` or `..` segments before looking up extensions so a
directory cannot select a neighboring executable. For a bare name, search
absolute directories on the sanitized child `PATH` in order. Never implicitly
search the workspace. Honor the order of supported extensions in `PATHEXT`
and skip extensionless shell scripts. If `PATHEXT` is absent, try `.COM`, `.EXE`,
`.BAT` and `.CMD` in that order. If it is empty, the command must include
its extension. Skip inaccessible directories and launchers that disappear
or become inaccessible during a PATH search.
Report errors for explicit paths and the first readable launcher, including
its target, so a broken launcher cannot silently select another installation.

The program probe caches results for 60 seconds. Read the Windows `PATH`
and `PATHEXT` keys case-insensitively for both the lookup and the cache.
Changing either value must refresh the result immediately.

Spawn a native `.exe` or `.com` directly. For a standard npm or pnpm Node
launcher, resolve the quoted JavaScript entry point relative to the launcher
and pass its absolute path to the installation's JavaScript interpreter. A
compiled CLI cannot run arbitrary scripts. Append the original arguments
unchanged to preserve empty arguments, quotes, spaces and shell
metacharacters without starting a command interpreter. Reject unsupported
batch launchers and direct script paths with instructions to set
`executor.command` to the resolved interpreter path and put the script
first in `executor.args`. The interpreter may be outside `PATH`. If the
installation has no interpreter, ask for an absolute interpreter path.
Check the full npm or pnpm wrapper before resolving its target. A launcher
larger than 64 KiB is rejected before reading it. Older cmd-shim wrappers can
start their local environment in the fallback branch. npm 12 updates
`PATHEXT` on the invocation line. Earlier npm versions do so in the fallback
branch. Accept one update in the position the generator uses.

An isolated pnpm installation can prepend absolute module directories to
`NODE_PATH`. Require both branches of its generated block to specify the same
directories. Prepend them only in the sanitized child environment. Preserve
the inherited value once, regardless of key casing. Reject extra commands,
unknown environment assignments and flags. A recognized
Node launcher may target an extensionless script. Report a missing target by
path.

## Lifetime and verification

The adapter owns the stdio pipes directly. The existing process registry
tracks the live root and uses Windows `taskkill /T /F` to terminate its tree
during disposal. The external ACP executor uses asynchronous termination.
If the root exits before cleanup starts, the executor reports an unverified
tree through an error event. Disposal closes the host's output pipes even if
a surviving descendant inherited their write ends. The stderr forwarder
prints its last buffered line once, even without a trailing newline or EOF.
Ordinary channels and managed workers can still release their resources
after an unexpected exit.
Callers that use synchronous shutdown skip an exited PID even when asynchronous
cleanup is still pending.
A failed spawn owns no tree. A detached descendant can outlive its root.
Keep the adapter alive while it owns children.

Check the Windows spawn arguments on every test platform. On Windows, run an
ACP handshake and a prompt with a native command and npm and pnpm
launcher fixtures in a directory with spaces and non-ASCII characters. Check that internal credentials are
absent, arguments arrive literally, and disposal stops a live peer and its
descendant. A missing command or an unsupported launcher must fail before
spawning. Verify the Codex platform error separately.
