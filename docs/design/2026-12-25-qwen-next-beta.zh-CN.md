# 以单文件形式发布新 CLI 的 beta

[English](2026-12-25-qwen-next-beta.md) | [简体中文](2026-12-25-qwen-next-beta.zh-CN.md)

状态：已实现。发布 workflow 还没有在三个平台上运行过，公证也还没有做过。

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

1. **编译脚本和内嵌资源。** `scripts/build-qwen-aot.ts` 编译出可执行文件，内含原生模块、内置 skills 和 PDFium。e2e 可以测试可执行文件。
2. **单文件里的 `serve`。** 内嵌 Web Shell；daemon 从可执行文件启动子进程，或说明某个功能在这里不支持。
3. **发布。** 手动触发的 workflow、macOS 签名和公证、第三方许可声明，以及安装脚本。

## 为什么用提前编译的单文件

0.x CLI 的 Bun AOT 预览版是一个目录：一个可执行文件、一份 Bun 运行时和一个 `node_modules`。单文件更容易下载、移动、替换和删除，也不会只更新一半。

AOT 把 JavaScript 变成机器码，启动时不需要解析和编译。代价是：

- 文件很大，darwin-arm64 上约 360 MB，其中 Web Shell 占 56 MB。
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

- 原生模块：`@lydell/node-pty` 的原生插件、sharp 及 libvips、Photon 和 ripgrep；macOS 上还有剪贴板模块和修饰键模块。每个版本第一次启动时，由内核的 bootstrap 解压到临时目录。缺少任何一个包，构建都会失败。
- 资源：内置 skills 和 PDFium 的 WebAssembly 模块，直接从可执行文件里读取。键名是内核查找时用的路径 `packages/core/src/...`，也就是上游仓库里的路径。有测试把它们和内核源码对比。

ripgrep 来自 `packages/core/vendor/ripgrep`，harness 里没有。

### 没有 Node 时的 PTY

`@lydell/node-pty` 在 Bun 下收不到输出，所以内核在 Bun 下用系统的 `node` 运行它。没有 Node 时，启动终端会失败。受影响的功能只有一个：Bash PTY 工具，除非设置 `QWEN_ENABLE_BASH_PTY_TOOLS=1`，否则是关闭的。可执行文件改为在同一进程里使用 `Bun.Terminal`。内嵌 `@lydell/node-pty` 的原生插件只是为了 Web Shell 的终端，见第 2 部分。

### 版本

`qwen --version` 和 `qwen serve --version` 都显示传给构建的版本。没有构建版本时，`serve` 仍读取 `package.json`。

### e2e

`QWEN_E2E_EXECUTABLE` 指定要测试的可执行文件，代替 `dist/main.js`。不设置时没有任何变化。设置后：

- 跳过 3 个依赖 `NODE_V8_COVERAGE` 的用例，因为 Bun 不写覆盖率文件。
- 跳过 2 个遥测用例。它们用 `NODE_OPTIONS` 加载模块来拦截事件，而可执行文件不会加载这个模块，事件会发到真实服务。
- 额外运行 `executable.e2e.test.ts`。它覆盖只有可执行文件才需要证明的内容，`PATH` 里找不到 Node、Bun、ripgrep 或 Poppler。

## 第 2 部分：设计

### Web Shell

daemon 从一个目录提供 Web Shell。编译脚本先把页面单独构建到 `packages/qwen/dist/web-shell`：页面版本和 daemon 不一致时，Web Shell 会一直提示刷新，而可执行文件有自己的版本号。然后内嵌这些页面文件，连同压缩版本约 1300 个。两种压缩格式都保留，因为浏览器只在 HTTPS 和 localhost 上接受 Brotli。

`qwen serve` 第一次启动时，把它们写到 `~/.qwen/cache/web-shell-<版本>-<内容摘要>`，设置了 `QWEN_HOME` 时写到它下面。不使用系统的缓存目录，因为系统可能在 daemon 运行时清空它。

- 目录及其子目录属于当前用户，不对其他人开放。如果其中某个的位置是链接，或是其他用户的目录，就拒绝使用。
- 每次启动按大小比较所有文件，只写缺失或不完整的，先用临时文件名写入再重命名。首次启动、中途中断、多个进程同时启动和修复都由这一条规则处理。
- `qwen daemon start` 在启动 daemon 之前自己先做这一步，因为在慢的磁盘上，它可能超过留给 daemon 启动的 30 秒。
- 文件无法写入时，`serve` 说明原因，并且只提供 API。

`packages/serve` 的 `ServeHost` 为此增加了一个可选方法。只有可执行文件提供它，所以 Node 和 0.x CLI 仍像以前一样在磁盘上查找 Web Shell。

daemon 的翻译已编译进可执行文件，不需要解压。

### 子进程

单文件可执行程序不是 JavaScript 解释器：给它一个脚本路径，它会把路径当成 prompt。因此 `getJsInterpreterCommand` 在这里直接抛错，不再返回可执行文件。这样，下表中没有适配的调用都会报错并说明原因。在 Node 上，以及自带一份 Bun 的 0.x AOT 目录里，行为不变。

“走到”指新 CLI 在默认 profile 下的 `qwen serve`、`qwen daemon` 或 worker。

| 位置                                                                             | 是否走到                   | 在可执行文件里                                            |
| -------------------------------------------------------------------------------- | -------------------------- | --------------------------------------------------------- |
| ACP 子进程（`spawnChannel`）                                                     | 会                         | 启动可执行文件，原来就是这样                              |
| `daemon start` 和 `restart`                                                      | 会                         | 启动可执行文件，不再使用 `/$bunfs/` 虚拟路径              |
| 供外部 agent 使用的 `session_send` MCP 服务                                      | 会                         | 以 `agents session-send-mcp` 角色启动可执行文件           |
| channel worker                                                                   | 设置里配置了 channels 时   | 启动可执行文件，由它回答暂不支持 channels，和 Node 上相同 |
| channel worker 的 TLS 探测和证书检查                                             | 同时配置 channels 和证书时 | 报错；daemon 不带 channels 继续运行                       |
| 受限的 Inbox 线程                                                                | 使用时检查                 | 报告为不可用，和 0.x AOT 目录相同                         |
| Managed 的 stdio 监管进程、扩展进程、hook 控制组，以及 CLI 退出后继续运行的 hook | 仅 Managed 和 hosted 会话  | 启动时拒绝，见下文                                        |
| 沙箱中继（bwrap、Landlock、private root）和沙箱文件 worker                       | 仅 Managed 和 hosted 会话  | 启动时拒绝，见下文                                        |
| 内置的 Mem0 和 generated UI 服务                                                 | 仅 hosted 会话             | 启动时拒绝，见下文                                        |
| 0.x 的 code mode host、`autofix-pr`、review 命令                                 | 不会                       | 报错，或不在可执行文件里                                  |
| `new Worker`：Glob 搜索                                                          | 仅 Managed 和 hosted 会话  | 启动时拒绝，见下文                                        |
| `new Worker`：文件模糊搜索、mods                                                 | 不会                       | 未改动                                                    |
| `new Worker`：内核的 code mode                                                   | 会，在 ACP 子进程里        | 第 1 部分已作为入口编译                                   |

会走到的都已经有 `worker-roles.ts` 里的角色或现成的命令，所以没有新增内部参数，沙箱、环境变量和权限规则也没有变化。

### Managed 模式

可执行文件不支持 Managed 模式。`--managed` 原来就拒绝 Bun；现在 `qwen daemon start --managed` 在写入任何文件之前就拒绝，`qwen daemon restart` 在停止由 Node 启动的 Managed daemon 之前就拒绝。可执行文件还拒绝 `--profile hosted-harness` 和 `managed-runtime-*` worker，因为它们会再启动其他脚本，运行到一半才失败。在 Node 上它们照常工作。

### 终端和 ripgrep

Web Shell 的终端自己加载 `@lydell/node-pty` 的原生插件，用的是 `packages/core` 的版本，文件布局和内核依赖的旧版本不同。可执行文件内嵌的是前者。构建时用和修改内核相同的方式，替换 `packages/core` 的两个模块，让 daemon 使用解压出的插件和 ripgrep。否则终端打不开，Web Shell 还会提示用户安装 ripgrep。

## 第 3 部分：设计

维护者的操作步骤见[发布说明](../developers/development/qwen-next-release.md)，用户的安装步骤见[安装说明](../users/qwen-next-beta.zh-CN.md)。

### Workflow

`release-qwen-next.yml` 只能手动触发，并且只在本仓库的 `main` 上运行。输入是版本号 `1.0.0-beta.N`，默认是 dry run。它是独立的 workflow，而不是 0.x workflow 的一个模式，所以不会改变后者的行为。

1. **检查版本。** 不是 dry run 时，tag 和 Release 都必须不存在。查询失败按错误处理，不当成“不存在”。
2. **在三台机器上构建**，runner 和 0.x AOT 预览版相同：编译，在 macOS 上签名，用可执行文件跑 e2e，打包，再用安装脚本把包装到空的 `HOME` 里，`PATH` 里没有 Node 和 Bun。先签名再测试，所以测的就是要发布的文件。
3. **创建草稿 prerelease**，仅在三个平台都成功后进行。这个 job 要求恰好有三个压缩包，生成 `SHA256SUMS`，并把 Release 固定到构建所用的 commit。它会再查一次 Release 是否存在，因为只有带写权限的 token 才能看到草稿，而 GitHub 允许同一个 tag 有第二个草稿。

只有最后一个 job 能写仓库，只有公证那一步能拿到签名密钥，dry run 两者都接触不到。草稿由人工公开。

压缩包名为 `qwen-<platform>-<arch>.tar.gz`，内含 `qwen`、`LICENSE` 和 `THIRD_PARTY_NOTICES.txt`。

### macOS 签名

`sign-bun-aot-macos.sh` 新增 `--executable`，对单个文件原地签名；`--archive` 的行为不变。两者使用相同的 entitlements、Hardened Runtime 和公证流程。

原生模块、libvips、ripgrep 和终端 helper 在可执行文件里只是数据，`codesign` 不会给它们签名。它们保留各自包里自带的 ad hoc 签名，这已满足 arm64 的运行要求；`disable-library-validation` 允许进程加载由其他团队签名的库。用这种方式签名的可执行文件能通过 e2e。裸的可执行文件无法附带公证凭据，macOS 会联网查询。

### 第三方许可声明

编译器会记录它从哪些 npm 包读取了模块，声明就根据这份列表和内嵌的原生包生成，因此和可执行文件的内容一致。另外加上 Bun、ripgrep、PDFium、Ink 和 Web Shell 的声明。

有十来个包发布时没有带许可文件。它们的文本写在 `scripts/lib/qwen-aot-notices.ts` 里，并注明各自 `package.json` 声明的许可。遇到不在列表里的包，或声明的许可有变化，构建会失败。libvips 使用 LGPL，但包里只写了名称，所以补上了全文。

QQ channel 带入的 `@tencent-connect/qqbot-connector` 声明为 `UNLICENSED`，声明文件里如实写明。channels 在可执行文件里不可用；这个包能否随可执行文件分发，要在公开第一个 beta 之前确定。

### 安装脚本

`install-qwen-next.sh` 安装到 `~/.qwen-next`，当前版本在 `current`，上一个版本在 `previous`。它不改 `PATH`、shell 配置和现有的 `qwen`。

- 必须有校验值，来自 Release 的 `SHA256SUMS` 或 `--sha256`。压缩包里只能有那三个文件。本地压缩包会先复制一份，保证检查的和安装的是同一份内容。
- 切换前后各启动一次新版本。第二次启动失败时，两个目录都恢复原样。
- 旧版本先移到 `previous`，新版本再放到位。如果脚本在中间被杀掉，手动删除留下的锁之后，`--rollback` 可以恢复。下次运行会删除残留的暂存目录（靠其中的标记文件识别），并先把已移到那里的版本放回去。如果升级或回滚在换上另一个版本之前被杀掉，会先撤销，所以再执行一次就能得到预期结果；升级被杀掉后，`--rollback` 只做这次撤销。在那之后被杀掉的回滚已经完成，再执行会换回去。
- `--rollback` 交换两个版本，所以可以再换回来。

beta 没有自动更新：0.x AOT 预览版的更新程序只认自己的 tag，内核的更新程序没有配置发布地址。

### 对其他 workflow 的影响

`qwen-next-v*` 不匹配任何 tag 过滤条件。公开 prerelease 会启动监听 Release 的 workflow。它们都会跳过，只有 benchmark workflow 会先运行一个很短的检查再停止。有一个测试固定了监听者的名单。#22695 之后，它们的 concurrency 组会把这个 tag 隔开，因此公开 beta 不会取消正在等待的正式发布任务。

## 已知限制

- 每个版本第一次启动时，会把原生模块写到临时目录。如果该目录不允许执行，图片、剪贴板和内嵌的 ripgrep 不可用。
- 在 Linux X11 桌面上，`/copy` 需要系统装有 `xsel`。在 Node 上会使用某个依赖自带的一份，这里没有内嵌。
- `fn.toString()` 返回 `[native code]`，因为去掉了函数源码以减小体积。
- 可执行文件里带有构建机器的绝对路径，因此发布的文件必须由 CI 构建。
- 不会自动更新，用户需要重新运行安装脚本。
- 升级或回滚时仍在运行的 daemon，之后会用另一个版本启动会话。应当先停掉它。
- 每个版本第一次启动 `qwen serve` 时要写约 1300 个文件，需要一两秒，磁盘慢或繁忙时更久。运行中的 daemon 不会修复它们，下次启动时才会。写入时被强杀的进程可能在目录里留下一个临时文件，页面不会引用它。
- 旧版本的 Web Shell 文件每个版本约 56 MB，会留在 `~/.qwen/cache`，因为旧的 daemon 可能还在使用。没有 daemon 运行时可以删除。
- 不支持 Managed 模式、channels 和受限的 Inbox 线程。
- 会话启动之前，Web Shell 的技能列表不显示内置技能。在 Node 上显示的是 0.x CLI 的内置技能，而本 CLI 的会话并没有它们。会话启动后不久，两者都显示本 CLI 的内置技能。

## 留给上游

以下问题来自内核，这里只是绕过：PDF 进程的导入路径、写死的 worker 路径、MCP 守护进程使用 `--eval`，以及 Bun 下 PTY 依赖系统的 `node`。

## 验收

第 1 部分：把可执行文件单独复制到仓库外的空目录，`PATH` 里没有 Node 和 Bun，使用全新的 `HOME`：

- `--version`、`--help`、一轮 headless 对话和 TUI 启动正常。
- 读图、PDF 转图、使用内嵌 ripgrep 的 Grep、内置 skills 列表和 code mode 正常。
- e2e 用可执行文件和用 Node 都能通过。

第 2 部分，在相同条件下：

- `qwen serve` 能打开 Web Shell；新建会话、对话、切换审批模式、使用终端和关闭会话正常。
- `qwen daemon` 能启动、查看状态、查看日志、重启和停止 daemon。没有残留进程，命令行里没有 `/$bunfs/` 路径。
- 两个同时启动的 `qwen serve` 共用解压出的文件；删掉一个文件，下次启动后恢复。
- 不支持的功能会明确说明。

第 3 部分：

- 在 darwin-arm64 上完成编译、ad hoc 签名、打包、安装、启动、升级和回滚。
- 合并后，workflow 的 dry run 在三个平台上都成功。这也是第一次在 linux-x64 上构建。
- 公开第一个 beta 之前，按发布说明检查草稿，包括公证。
