# 以单文件形式发布新 CLI 的 beta

[English](2026-12-25-qwen-next-beta.md) | [简体中文](2026-12-25-qwen-next-beta.zh-CN.md)

状态：三部分中的第 1 部分由添加本文档的 PR 实现。第 2、3 部分是方案，由各自的 PR 更新本文档。

## 问题

`packages/qwen`（`@qwen-code/qwen-code-next`）里的新 CLI 基于 `packages/harness` 的内核，目前只能在本仓库的检出目录里运行，项目以外的人无法试用。

## 目标

- 一个名为 `qwen` 的可执行文件，用户机器上不需要 Node 或 Bun。
- 平台：darwin-arm64，以及使用 glibc 的 linux-x64、linux-arm64。
- 包含 `qwen serve` 和 `qwen daemon`，标为实验功能。
- 版本为 `1.0.0-beta.N`，手动发布为 GitHub prerelease，tag 为 `qwen-next-v1.0.0-beta.N`。

## 非目标

- Windows、Intel Mac 和 musl。
- 发布到 npm。
- 改动 0.x 的发布 workflow、npm 标签或 Bun AOT 预览版。
- 修改 `packages/harness`，它由上游同步。可执行文件需要的改动在编译时完成。

## 三个部分

1. **编译脚本和内嵌资源**（本 PR）。`scripts/build-qwen-aot.ts` 编译出可执行文件，内含原生模块、内置 skills 和 PDFium。e2e 可以测试可执行文件。
2. **单文件里的 `serve`。** 内嵌 Web Shell，并让 daemon 的 JavaScript 子进程从可执行文件启动。
3. **发布。** 手动触发的 workflow、macOS 签名和公证、第三方许可声明，以及安装脚本。

## 为什么用提前编译的单文件

0.x CLI 的 Bun AOT 预览版是一个目录：一个可执行文件、一份 Bun 运行时和一个 `node_modules`。单文件更容易下载、移动、替换和删除，也不会只更新一半。

AOT 把 JavaScript 变成机器码，启动时不需要解析和编译。代价是：

- 文件很大，darwin-arm64 上约 300 MB。
- Bun 不能交叉编译，每个平台都要有自己的构建机器，并留出约 4 GB 内存。
- Bun 仍把 AOT 标为实验功能。构建固定使用 Bun 1.5.0 并校验 SHA-512，校验值和 0.x 预览版相同。

## 第 1 部分：设计

### 编译脚本

```bash
npm run build
npx tsx scripts/build-qwen-aot.ts --version 1.0.0-beta.1 --outfile <path>
```

脚本只为当前机器构建，遇到其他平台或 musl 直接报错。它用 `npm pack` 下载固定版本的 Bun，校验后用它编译。然后在仓库外、`PATH` 里没有 Node 和 Bun 的环境启动产物，检查两个版本命令，并渲染一页 PDF。

入口有两个：`packages/qwen/src/aot/entry.ts` 和内核的 code mode worker。`aot/entry.ts` 按以下顺序执行：

1. 打开 zod 的 `jitless` 解析器。zod 默认用 `new Function` 生成解析器，而没有 JIT 的可执行文件只能解释执行它。zod 在创建 schema 时读取这个设置，所以要放在最前面。依赖树里有多份 zod 4，它们共用一个全局配置对象。
2. 用内核的 bootstrap 解压原生模块。
3. 加载 `main.ts`，也就是 Node 使用的同一个入口。

重要的编译选项：

- 打开 `aotAllowCodeFromDisk`。sharp、Photon 和剪贴板模块从解压目录加载，不开的话 AOT 可执行文件会拒绝。
- 不加载当前目录的 `.env` 和 `bunfig.toml`。
- 没有内嵌的可选包（`keytar`、`node-pty`、`@teddyzhu/clipboard` 和 `@qwen-code/audio-capture`）替换成直接抛错的模块。如果保留为外部依赖，可执行文件会到启动目录的 `node_modules` 里找它们，不受信任的项目就能借此执行代码。

### 编译时对内核的改动

一个 Bun 插件替换部分已编译的内核模块的内容，不向仓库写入任何文件。如果要替换的文本不是恰好出现一次，或者被替换的模块没有进入可执行文件，构建就会失败，因此上游同步不会悄悄让改动失效。

| 模块                         | 改动                                             | 原因                                                                            |
| ---------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------- |
| 生成的原生模块清单和资源清单 | 填入内容                                         | 仓库里是空的占位                                                                |
| core 和 cli 里生成的版本号   | 传给构建的版本                                   | 写死为 `1.0.0-rc.0`                                                             |
| code mode 运行时             | worker 的路径                                    | 写的是上游构建里的路径                                                          |
| `runCli` 对 PDF 进程的导入   | 解析到已编译的文件                               | 该路径只在源码布局里成立                                                        |
| PDF 功能开关                 | 默认使用 PDFium                                  | 不能假定装有 Poppler。`tools.pdfWasmEnabled` 和 `QWEN_ENABLE_PDF_WASM` 仍然优先 |
| MCP 服务的守护进程           | `--eval` 改为 `--internal-stdio-guard`           | 可执行文件没有 `--eval`，CLI 被强杀后 MCP 服务会残留                            |
| 原生模块的 bootstrap         | 缓存键包含文件内容；原生包只在解压出的文件里查找 | 同一版本重新构建后仍会使用旧文件；某个包加载失败时，项目可以提供替代品          |
| ripgrep 的查找               | 只使用 bootstrap 检查过的解压目录                | 原来还会运行其他用户的目录或项目里的 ripgrep                                    |
| PTY 进程                     | 换成 `Bun.Terminal` 的适配器                     | 见下文                                                                          |

harness 各包的 `tsconfig` paths 指向源码，其他导入则指向 `dist`。两者同时进入一个可执行文件时，内核的单例会有两份。插件把所有导入都指向 `dist`；只要加载了 harness 的源码文件，构建就会失败。

### 内嵌资源

- 原生模块：`@lydell/node-pty`、sharp 及 libvips、Photon 和 ripgrep；macOS 上还有剪贴板模块和修饰键模块。每个版本第一次启动时，由内核的 bootstrap 解压到临时目录。缺少任何一个包，构建都会失败。
- 资源：内置 skills 和 PDFium 的 WebAssembly 模块，直接从可执行文件里读取。键名是内核查找时用的路径 `packages/core/src/...`，也就是上游仓库里的路径。有测试把它们和内核源码对比。

ripgrep 来自 `packages/core/vendor/ripgrep`，harness 里没有。

### 没有 Node 时的 PTY

`@lydell/node-pty` 在 Bun 下收不到输出，所以内核在 Bun 下用系统的 `node` 运行它。没有 Node 时，启动终端会失败。受影响的功能只有一个：Bash PTY 工具，除非设置 `QWEN_ENABLE_BASH_PTY_TOOLS=1`，否则是关闭的。可执行文件改为在同一进程里使用 `Bun.Terminal`。`@lydell/node-pty` 仍然内嵌，因为第 2 部分的 daemon 需要它。

### 版本

`qwen --version` 和 `qwen serve --version` 都显示传给构建的版本。没有构建版本时，`serve` 仍读取 `package.json`。

### e2e

`QWEN_E2E_EXECUTABLE` 指定要测试的可执行文件，代替 `dist/main.js`。不设置时没有任何变化。设置后：

- 跳过 3 个依赖 `NODE_V8_COVERAGE` 的用例，因为 Bun 不写覆盖率文件。
- 跳过 2 个遥测用例。它们用 `NODE_OPTIONS` 加载模块来拦截事件，而可执行文件不会加载这个模块，事件会发到真实服务。
- 额外运行 `executable.e2e.test.ts`。它覆盖只有可执行文件才需要证明的内容，`PATH` 里找不到 Node、Bun、ripgrep 或 Poppler。

## 已知限制

- 每个版本第一次启动时，会把原生模块写到临时目录。如果该目录不允许执行，图片、剪贴板和内嵌的 ripgrep 不可用。
- 在 Linux X11 桌面上，`/copy` 需要系统装有 `xsel`。在 Node 上会使用某个依赖自带的一份，这里没有内嵌。
- `fn.toString()` 返回 `[native code]`，因为去掉了函数源码以减小体积。
- 可执行文件里带有构建机器的绝对路径，因此发布的文件必须由 CI 构建。
- 不会自动更新，因为没有配置发布地址。由第 3 部分决定。
- 第 2 部分完成之前，Web Shell 和需要启动其他 JavaScript 文件的 daemon 功能，在检出目录之外可能不可用。
- 第 3 部分完成之前，macOS 可执行文件只有 Bun 给的 ad hoc 签名，也不附带第三方许可声明。

## 留给上游

以下问题来自内核，这里只是绕过：PDF 进程的导入路径、写死的 worker 路径、MCP 守护进程使用 `--eval`，以及 Bun 下 PTY 依赖系统的 `node`。

## 验收

第 1 部分：把可执行文件单独复制到仓库外的空目录，`PATH` 里没有 Node 和 Bun，使用全新的 `HOME`：

- `--version`、`--help`、一轮 headless 对话和 TUI 启动正常。
- 读图、PDF 转图、使用内嵌 ripgrep 的 Grep、内置 skills 列表和 code mode 正常。
- e2e 用可执行文件和用 Node 都能通过。
