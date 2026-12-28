# Beta release of the new CLI as a single file

[English](2026-12-25-qwen-next-beta.md) | [简体中文](2026-12-25-qwen-next-beta.zh-CN.md)

Status: implemented. The first run of the release workflow on all three platforms, and the first notarization, are still to come.

## Problem

The new CLI in `packages/qwen` (`@qwen-code/qwen-code-next`), built on the kernel in `packages/harness`, can only be run from a checkout of this repository. People outside the project cannot try it.

## Goals

- One executable named `qwen` that needs neither Node nor Bun on the user's machine.
- Platforms: darwin-arm64, linux-x64 and linux-arm64 with glibc.
- `qwen serve` and `qwen daemon` are included and marked experimental.
- Versions `1.0.0-beta.N`, released by hand as GitHub prereleases tagged `qwen-next-v1.0.0-beta.N`.

## Non-goals

- Windows, Intel Macs and musl.
- Publishing to npm.
- Any change to the 0.x release workflow, its npm tags or the Bun AOT preview.
- Changes to `packages/harness`, which is synced from upstream. What the executable needs changed there is changed while compiling.

## The three parts

1. **Build script and embedded resources.** `scripts/build-qwen-aot.ts` compiles the executable, with the native modules, the built-in skills and PDFium inside. The e2e suite can test an executable.
2. **`serve` in a single file.** Web Shell is embedded, and the daemon starts its child processes from the executable or says that a feature is not supported there.
3. **Release.** The manual workflow, macOS signing and notarization, third-party notices and the install script.

## Why a single file compiled ahead of time

The Bun AOT preview of the 0.x CLI is a directory: an executable, a Bun runtime and a `node_modules`. A single file is easier to download, move, replace and remove, and it cannot be half updated.

AOT turns the JavaScript into machine code, so nothing is parsed or compiled at startup. The costs are:

- The file is large, about 360 MB on darwin-arm64, 56 MB of it Web Shell.
- Bun cannot cross-compile it, so every platform needs its own build machine, with about 4 GB of free memory.
- Bun marks AOT as experimental. The build pins Bun 1.5.0 and checks its SHA-512, the same pins the 0.x preview uses.

## Part 1: design

### Build script

```bash
npm run build
npx tsx scripts/build-qwen-aot.ts --version 1.0.0-beta.1 --outfile <path>
```

The script builds for the machine it runs on and refuses any other platform, and musl. It downloads the pinned Bun with `npm pack`, checks it, and compiles with it. It then starts the result outside the repository, without Node or Bun on `PATH`, to check both version commands and render a PDF page.

There are two entry points: `packages/qwen/src/aot/entry.ts` and the code mode worker of the kernel. `aot/entry.ts` runs in this order:

1. Turn on zod's `jitless` parsers. By default zod generates parsers with `new Function`, which an executable without a JIT can only interpret. zod reads the setting when a schema is created, so this comes first. The dependency tree has several copies of zod 4; they share one global configuration object.
2. Unpack the native modules with the bootstrap of the kernel.
3. Load `main.ts`, the same entry that Node uses.

Compiler options that matter:

- `aotAllowCodeFromDisk` is on. sharp, Photon and the clipboard module are loaded from the directory they are unpacked to, and an AOT executable refuses that otherwise.
- `.env` and `bunfig.toml` in the current directory are not loaded.
- Optional packages that are not embedded (`keytar`, `node-pty`, `@teddyzhu/clipboard` and `@qwen-code/audio-capture`) are replaced by a module that throws. If they stayed external, the executable would look them up in the `node_modules` of the directory it is started in, and an untrusted project could run code that way.

### Changes to the kernel while compiling

A Bun plugin gives some compiled kernel modules other contents. Nothing is written to the repository. The build fails if a piece of text to replace does not occur exactly once, or if a replaced module does not end up in the executable, so an upstream sync cannot silently undo a change.

| Module                                      | Change                                                                                 | Why                                                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Generated native module and asset manifests | Filled in                                                                              | They are empty stubs in the repository                                                                 |
| Generated version, in core and cli          | The version given to the build                                                         | It is fixed to `1.0.0-rc.0`                                                                            |
| Code mode runtime                           | Path of the worker                                                                     | It names the path in the upstream build                                                                |
| `runCli`, import of the PDF process         | Resolved to the compiled file                                                          | The path only holds in the sources                                                                     |
| PDF feature gate                            | PDFium is on by default                                                                | Poppler cannot be assumed. `tools.pdfWasmEnabled` and `QWEN_ENABLE_PDF_WASM` still win                 |
| Guard for MCP servers                       | `--eval` becomes `--internal-stdio-guard`                                              | The executable has no `--eval`, so servers outlived a killed CLI                                       |
| Bootstrap of the native modules             | The key covers file contents; native packages are only looked up in the unpacked files | A rebuild of one version kept using old files, and a project could supply a package that fails to load |
| Lookup of ripgrep                           | Only the unpacked directory that the bootstrap checked                                 | It also ran one from a directory of another user or from the project                                   |
| PTY process                                 | Replaced by an adapter for `Bun.Terminal`                                              | See below                                                                                              |

The harness packages have `tsconfig` paths that lead to their sources, while other imports lead to `dist`. With both in one executable, singletons of the kernel exist twice. The plugin sends every import to `dist`, and the build fails when a harness source file is loaded.

### Embedded resources

- Native modules: the addon of `@lydell/node-pty`, sharp with libvips, Photon and ripgrep; on macOS also the clipboard module and the modifier key module. The bootstrap of the kernel unpacks them to the temporary directory on the first start of a version. A missing package fails the build.
- Assets: the built-in skills and the PDFium WebAssembly module. They are read from inside the executable. Their keys are the paths the kernel looks up, `packages/core/src/...`, which are the paths of the upstream repository. A test compares them with the kernel sources.

ripgrep comes from `packages/core/vendor/ripgrep`; the harness has no copy.

### PTY without Node

Under Bun, the kernel runs `@lydell/node-pty` in a system `node`, because it delivers no output under Bun. Without Node, starting a terminal fails. This affects one feature: the Bash PTY tools, which are off unless `QWEN_ENABLE_BASH_PTY_TOOLS=1`. The executable uses `Bun.Terminal` in the same process instead. The native addon of `@lydell/node-pty` is embedded for the Web Shell terminal only, see part 2.

### Versions

`qwen --version` and `qwen serve --version` both print the version given to the build. Without a build version, `serve` still reads `package.json`.

### e2e

`QWEN_E2E_EXECUTABLE` names an executable to test instead of `dist/main.js`. Without it nothing changes. With it:

- Three cases that need `NODE_V8_COVERAGE` are skipped, because Bun does not write it.
- Two telemetry cases are skipped. They block the event with a module loaded through `NODE_OPTIONS`, which an executable does not load, so the event would reach the real service.
- `executable.e2e.test.ts` also runs. It covers what only the executable has to prove, with a `PATH` that leads to no Node, Bun, ripgrep or Poppler.

## Part 2: design

### Web Shell

The daemon serves Web Shell from a directory. The build script first builds that page once more, into `packages/qwen/dist/web-shell`: Web Shell keeps asking for a reload when its version is not the one of the daemon, and the executable has a version of its own. It then embeds the page, about 1,300 files with their compressed copies. Both compressed forms stay: browsers accept Brotli only over HTTPS and from localhost.

On its first start, `qwen serve` writes them to `~/.qwen/cache/web-shell-<version>-<digest of the contents>`, or below `QWEN_HOME`. The system's cache directory is not used, because the system may empty it while a daemon runs.

- The directory and the ones in it belong to the user and are closed to others. A link or a directory of another user in place of one is refused.
- Each start compares every file by its size and writes only what is missing or incomplete, under a temporary name that is then renamed. One rule covers the first start, an interrupted one, several processes at once and repair.
- `qwen daemon start` does this itself before it starts the daemon, because on a slow disk it can take longer than the 30 seconds the daemon is given to come up.
- When the files cannot be written, `serve` says why and serves the API only.

`ServeHost` in `packages/serve` has an optional method for this. Only the executable provides it, so Node and the 0.x CLI still look for Web Shell on disk as before.

The translations of the daemon are compiled into the executable; nothing is unpacked for them.

### Child processes

A single-file executable is not a JavaScript interpreter: given the path of a script, it takes the path for a prompt. `getJsInterpreterCommand` therefore throws there instead of returning the executable. That turns every call below that is not adapted into an error that names the reason. On Node and in the 0.x AOT directory, which brings a Bun of its own, nothing changes.

"Reached" means by `qwen serve`, `qwen daemon` or a worker of the new CLI in its default profile.

| Where                                                                                          | Reached                          | In the executable                                                                    |
| ---------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------ |
| ACP child (`spawnChannel`)                                                                     | Yes                              | Starts the executable; it already did                                                |
| `daemon start` and `restart`                                                                   | Yes                              | Start the executable instead of a virtual `/$bunfs/` path                            |
| `session_send` MCP server for external agents                                                  | Yes                              | Starts the executable in its `agents session-send-mcp` role                          |
| Channel worker                                                                                 | With channels in the settings    | Starts the executable, which answers that channels are not supported yet, as on Node |
| TLS probe and certificate inspection for channel workers                                       | With channels and a certificate  | Error; the daemon continues without channels                                         |
| Restricted Inbox threads                                                                       | Checked when used                | Reported as unavailable, as in the 0.x AOT directory                                 |
| Managed stdio supervisor, extension processes, hook control groups, hooks that outlive the CLI | Managed and hosted sessions only | Refused at startup, see below                                                        |
| Sandbox relays (bwrap, Landlock, private root) and the sandbox file worker                     | Managed and hosted sessions only | Refused at startup, see below                                                        |
| Bundled Mem0 and generated UI servers                                                          | Hosted sessions only             | Refused at startup, see below                                                        |
| 0.x code mode host, `autofix-pr`, review commands                                              | No                               | Error, or not in the executable                                                      |
| `new Worker`: Glob search                                                                      | Managed and hosted sessions only | Refused at startup, see below                                                        |
| `new Worker`: fuzzy file search, mods                                                          | No                               | Not changed                                                                          |
| `new Worker`: code mode of the kernel                                                          | Yes, in the ACP child            | Compiled as an entry point in part 1                                                 |

Everything that is reached has a role in `worker-roles.ts` or a command already, so there is no new internal argument, and no sandbox, environment or permission rule changes.

### Managed mode

It is not supported in the executable. `--managed` already refuses Bun; `qwen daemon start --managed` now does so before it writes anything, and `qwen daemon restart` before it stops a Managed daemon that Node started. The executable also refuses `--profile hosted-harness` and the `managed-runtime-*` workers, which start further scripts and would fail halfway. They work as before on Node.

### Terminal and ripgrep

The terminal of Web Shell loads the native addon of `@lydell/node-pty` itself, in the version of `packages/core`, whose files are laid out differently from the older one the kernel depends on. The executable embeds that one. The build points the daemon at the unpacked addon and ripgrep in two modules of `packages/core`, in the same way it changes the kernel. Otherwise the terminal does not open, and Web Shell asks the user to install ripgrep.

## Part 3: design

The steps for a maintainer are in [the release guide](../developers/development/qwen-next-release.md), those for a user in [the installation guide](../users/qwen-next-beta.md).

### Workflow

`release-qwen-next.yml` only starts by hand, on `main` of this repository. It takes a version, `1.0.0-beta.N`, and is a dry run unless told otherwise. It is a workflow of its own rather than a mode of the 0.x ones, so those cannot change.

1. **Check the version.** Outside a dry run, neither the tag nor a release may exist. A lookup that fails counts as an error, not as "does not exist".
2. **Build on three machines**, the runners of the 0.x AOT preview: compile, sign on macOS, run the e2e suite with the executable, package, and install the package with the install script in an empty `HOME`, without Node or Bun on `PATH`. Signing comes before the tests, so the tests run the file that is released.
3. **Create a draft prerelease**, only when all three succeeded. The job expects exactly the three archives, writes `SHA256SUMS`, and pins the release to the commit that was built. It checks for an existing release again, because drafts are only visible to a token that may write, and GitHub accepts a second draft for one tag.

Only the last job may write to the repository. Only the notarization step sees the signing keys. A dry run reaches neither. A person publishes the draft.

An archive is `qwen-<platform>-<arch>.tar.gz` with `qwen`, `LICENSE` and `THIRD_PARTY_NOTICES.txt`.

### Signing on macOS

`sign-bun-aot-macos.sh` gets `--executable`, which signs one file in place; `--archive` works as before. Both use the same entitlements, Hardened Runtime and notarization.

The native modules, libvips, ripgrep and the terminal helper are data inside the executable, so `codesign` does not sign them. They keep the ad hoc signature their packages come with, which is what arm64 needs to run them, and `disable-library-validation` lets the process load libraries that another team signed. The e2e suite passes with an executable signed this way. A notarization ticket cannot be attached to a bare executable; macOS looks it up online.

### Third-party notices

The compiler records every npm package it reads a module from, and the notices are made from that list and the embedded native packages, so they follow the contents of the executable. Bun, ripgrep, PDFium, Ink and the notices of Web Shell are added.

About a dozen packages are published without a license file. Their text is in `scripts/lib/qwen-aot-notices.ts`, next to the license their `package.json` declares. A package that is not listed, or whose declared license changes, fails the build. libvips is under the LGPL and only names it, so the text is added.

`@tencent-connect/qqbot-connector`, which comes in with the QQ channel, declares `UNLICENSED`. The notices say so. Channels do not work in the executable; whether the package may be distributed in it has to be settled before the first beta is published.

### Install script

`install-qwen-next.sh` installs to `~/.qwen-next`, with the installed version in `current` and the one before in `previous`. It does not change `PATH`, shell profiles or an existing `qwen`.

- A checksum is required, from the `SHA256SUMS` of the release or with `--sha256`. The archive may only contain the three files. A local archive is copied first, so what is checked is what gets installed.
- The new version is started once before the switch and once after it. If the second start fails, both directories are put back.
- The old version moves to `previous` before the new one takes its place. If the script is killed in between, `--rollback` brings it back, after the lock that a kill leaves behind is removed by hand. The next run removes the staging directory of the killed one, which it knows by a marker file in it, and first puts back a version that was moved there. An upgrade or a rollback that was killed before it activated the other version is undone, so repeating it has the intended result; after a killed upgrade, `--rollback` does only that. A rollback that was killed later is complete, and repeating it swaps back.
- `--rollback` swaps the two, so it can be undone.

There is no automatic update in the beta: the updater of the 0.x AOT preview only knows its own tags, and the one of the kernel has no release address.

### Effect on other workflows

A `qwen-next-v*` tag matches no tag filter. Publishing the prerelease starts the workflows that listen to releases. All of them skip it, except that the benchmark workflow runs a short check before it stops. A test pins the list of listeners. Since #22695 their concurrency groups keep the tag apart, so publishing a beta does not cancel a stable release run that is waiting.

## Known limits

- The first start of a version writes the native modules to the temporary directory. If that directory does not allow execution, images, the clipboard and the embedded ripgrep do not work.
- On a Linux X11 desktop, `/copy` needs `xsel` to be installed. On Node, a copy that comes with a dependency is used; it is not embedded.
- `fn.toString()` returns `[native code]`, because function sources are left out to save space.
- The executable contains the absolute paths of the machine that built it. Released files must come from CI.
- It does not update itself. Users run the install script again.
- A daemon that runs during an upgrade or a rollback starts its next sessions with the other version. It should be stopped first.
- The first start of `qwen serve` in a version writes about 1,300 files, which takes a second or two, and longer on a slow or busy disk. A running daemon does not repair them; its next start does. A process that is killed while it writes can leave one temporary file in the directory; the page does not refer to it.
- The Web Shell files of earlier versions, about 56 MB each, stay in `~/.qwen/cache`, because an older daemon may still use them. They can be deleted when none runs.
- Managed mode, channels and restricted Inbox threads are not supported.
- Until a session has started, the skills list of Web Shell shows no built-in skills. On Node it shows those of the 0.x CLI, which the sessions of this CLI do not have. Shortly after a session has started, both show the built-in skills of this CLI.

## Left to upstream

These come from the kernel and are only worked around here: the import path of the PDF process, the fixed worker path, the use of `--eval` for the MCP guard, and the need for a system `node` for PTYs under Bun.

## Acceptance

For part 1, with the executable copied to an empty directory outside the repository, without Node and Bun on `PATH` and with a new `HOME`:

- `--version`, `--help`, a headless turn and the start of the TUI work.
- Reading an image, rendering a PDF, Grep with the embedded ripgrep, the list of built-in skills and code mode work.
- The e2e suite passes with the executable and with Node.

For part 2, under the same conditions:

- `qwen serve` opens Web Shell; creating a session, chatting, switching the approval mode, using the terminal and closing the session work.
- `qwen daemon` starts, shows, logs, restarts and stops the daemon. No process is left, and no command line names a path in `/$bunfs/`.
- Two `qwen serve` that start at once share the unpacked files, and a deleted file is back after the next start.
- What is not supported says so.

For part 3:

- On darwin-arm64: compile, sign ad hoc, package, install, start, upgrade and roll back.
- After the merge, a dry run of the workflow succeeds on all three platforms. It is the first build on linux-x64.
- Before the first beta is published, the draft is checked as the release guide says, including the notarization.
