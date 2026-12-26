# Beta release of the new CLI as a single file

[English](2026-12-25-qwen-next-beta.md) | [简体中文](2026-12-25-qwen-next-beta.zh-CN.md)

Status: part 1 of 3 is implemented by the pull request that adds this document. Parts 2 and 3 are proposals; their pull requests update this document.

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

1. **Build script and embedded resources** (this pull request). `scripts/build-qwen-aot.ts` compiles the executable, with the native modules, the built-in skills and PDFium inside. The e2e suite can test an executable.
2. **`serve` in a single file.** Embed Web Shell and make the JavaScript child processes of the daemon start from the executable.
3. **Release.** The manual workflow, macOS signing and notarization, third-party notices and the install script.

## Why a single file compiled ahead of time

The Bun AOT preview of the 0.x CLI is a directory: an executable, a Bun runtime and a `node_modules`. A single file is easier to download, move, replace and remove, and it cannot be half updated.

AOT turns the JavaScript into machine code, so nothing is parsed or compiled at startup. The costs are:

- The file is large, about 300 MB on darwin-arm64.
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

- Native modules: `@lydell/node-pty`, sharp with libvips, Photon and ripgrep; on macOS also the clipboard module and the modifier key module. The bootstrap of the kernel unpacks them to the temporary directory on the first start of a version. A missing package fails the build.
- Assets: the built-in skills and the PDFium WebAssembly module. They are read from inside the executable. Their keys are the paths the kernel looks up, `packages/core/src/...`, which are the paths of the upstream repository. A test compares them with the kernel sources.

ripgrep comes from `packages/core/vendor/ripgrep`; the harness has no copy.

### PTY without Node

Under Bun, the kernel runs `@lydell/node-pty` in a system `node`, because it delivers no output under Bun. Without Node, starting a terminal fails. This affects one feature: the Bash PTY tools, which are off unless `QWEN_ENABLE_BASH_PTY_TOOLS=1`. The executable uses `Bun.Terminal` in the same process instead. `@lydell/node-pty` is still embedded because the daemon needs it in part 2.

### Versions

`qwen --version` and `qwen serve --version` both print the version given to the build. Without a build version, `serve` still reads `package.json`.

### e2e

`QWEN_E2E_EXECUTABLE` names an executable to test instead of `dist/main.js`. Without it nothing changes. With it:

- Three cases that need `NODE_V8_COVERAGE` are skipped, because Bun does not write it.
- Two telemetry cases are skipped. They block the event with a module loaded through `NODE_OPTIONS`, which an executable does not load, so the event would reach the real service.
- `executable.e2e.test.ts` also runs. It covers what only the executable has to prove, with a `PATH` that leads to no Node, Bun, ripgrep or Poppler.

## Known limits

- The first start of a version writes the native modules to the temporary directory. If that directory does not allow execution, images, the clipboard and the embedded ripgrep do not work.
- On a Linux X11 desktop, `/copy` needs `xsel` to be installed. On Node, a copy that comes with a dependency is used; it is not embedded.
- `fn.toString()` returns `[native code]`, because function sources are left out to save space.
- The executable contains the absolute paths of the machine that built it. Released files must come from CI.
- It does not update itself, because no release address is configured. Part 3 decides on this.
- Until part 2, Web Shell and the daemon features that start other JavaScript files may not work outside a checkout.
- Until part 3, the macOS executable only has the ad hoc signature Bun gives it, and third-party notices are not shipped with it.

## Left to upstream

These come from the kernel and are only worked around here: the import path of the PDF process, the fixed worker path, the use of `--eval` for the MCP guard, and the need for a system `node` for PTYs under Bun.

## Acceptance

For part 1, with the executable copied to an empty directory outside the repository, without Node and Bun on `PATH` and with a new `HOME`:

- `--version`, `--help`, a headless turn and the start of the TUI work.
- Reading an image, rendering a PDF, Grep with the embedded ripgrep, the list of built-in skills and code mode work.
- The e2e suite passes with the executable and with Node.
