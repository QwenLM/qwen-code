# 把 `qwen serve` 搬成独立的包

[English](2026-12-08-serve-package.md) | [简体中文](2026-12-08-serve-package.zh-CN.md)

状态：进行中，由 #19476 跟踪。已完成：边界检查
（`scripts/check-serve-boundary.mjs`）和它针对已搬模块的规则（#19509）；把参数解析器从
`packages/cli/src/config/config.ts` 拆出（#19477）；建包并搬入第一个模块（#19498）；
`runtime/` 的 9 个模块（#19537）；切断配置层对终端 UI 的引用（#19774）；块 T：配置层按先
叶子的顺序整体搬进独立的包（#19822），默认值和文件字节由测试固定（#19932）；块 L：不依赖
配置层的模块；块 U：建在配置层之上的模块。进行中：块 H。块 M（搬迁）在 #19476 里公告。

## 问题

`qwen serve` 位于 CLI 包内的 `packages/cli/src/serve`，它的 import 牵连到这个包的另外
197 个模块。只有 CLI 包能承载 daemon。`packages/qwen` 把 `serve` 和 `channel` 声明为
占位命令，以状态码 1 退出；它要提供这两个命令，就得依赖整个 `packages/cli`。

没有任何东西阻止这种牵连继续增长。截至 2026-12-08 的两周里，serve 目录新增了 100 多个
文件，其中任何一个都可能再多引用一个 CLI 模块。

## 现状

在 upstream `82d00d327e`（2026-12-08）上测量。import 用 TypeScript 编译器读取。

|                               | 现状                                                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| serve 目录                    | 1,058 个 TypeScript 和 JavaScript 文件（含测试），另有 JSON 契约 schema 和样例，以及沙箱配置。                                                                                       |
| serve 直接引用的 CLI 其余模块 | 110 个，统计源码和测试文件中的静态 import、仅类型 import、动态 import、re-export 和 `vi.mock` 路径。非测试文件引用其中 100 个：92 个通过静态或仅类型 import，8 个只通过动态 import。 |
| 这些 import 牵连到的范围      | 沿非测试文件的静态和仅类型 import 走，牵连到 197 个 CLI 模块；把动态 import 也算上是 405 个。                                                                                        |
| 环                            | 一处：`config/config.ts` 引用 `serve/ssh-workspace-store`。                                                                                                                          |
| 目录之外的命令前端            | 不含测试 33 个文件：`commands/serve.ts`、`daemon.ts`、`daemon-link.ts`、`attach.ts`、`channel.ts`、`commands/channel/` 和 `agents/join.ts`。                                         |
| daemon 重新拉起 CLI           | serve 和 `acp-bridge` 里有 8 个文件通过 `QWEN_CLI_ENTRY` 或 `process.argv[1]` 找到 CLI 入口。除 ACP 子进程外，入口文件还按 argv 分发至少 6 种 worker 角色。                          |

其余清单（测试牵连、写在其他文件里的路径、变化速度）见 #19476。

## 目标

- serve 成为 `packages/serve`（`@qwen-code/serve`，private，和现在一样打进产品
  bundle）。它不 import 任何 CLI 包，`packages/cli` 反过来依赖它。
- 用户和 daemon 的客户端能观察到的行为都不变。
- `packages/cli` 之外的宿主只要提供宿主接口，就能启动 daemon。

## 非目标

- 任何行为、参数、路由、事件或文件格式的变化。
- 改 worker 角色的名字：它们的 argv 字符串是和 Managed Agent server 之间的契约。
- 留给其他 issue：拉起一个不是“正在跑 daemon 的那个 CLI”的子进程；去掉 settings 包
  对 core 的 import；`acp-bridge`、serve 和各客户端共用的协议包；serve 包内部文件的
  重新归组；在 `packages/qwen` 里注册 `serve` 和 `channel`。

## 设计

### 边界和它的检查

`scripts/check-serve-boundary.mjs`（`npm run check:serve-boundary`）收集 serve 引用的
CLI 包模块：源码和测试文件中的静态 import、仅类型 import、动态 import、re-export、
`require()` 和 `vi.mock` 一族。serve 指 `packages/serve`，以及块 M 把 daemon 搬走之前的
`packages/cli/src/serve`；`packages/serve` 不存在时检查失败。相对路径解析到 `packages/cli`
内、且不在引用方所在的 serve 目录里时计入
（从 `packages/serve` 出发，`packages/cli` 里的任何文件都算）；裸 specifier 写的是 CLI
包名时计入。

收集到的集合和 `scripts/serve-boundary-allowlist.json` 比对。白名单上的模块，serve 的
文件都可以引用。serve 引用了不在白名单上的模块，或者白名单上的模块已不再被引用，检查都会
失败；输出会列出引用它的行，或者应删除的条目。要往白名单加模块，必须在 #19476 的
“Plan changes”里记一行。

从 `packages/cli/src/<p>` 搬走的模块放在 `packages/serve/src/support/<p>`；serve 自己的
代码不占用那里与 CLI 文件同名的路径。旧路径还在时，如果那个文件里除了
`export * from '@qwen-code/serve/support/<p>.js'` 和注释还有别的内容，或者 CLI、serve
或集成测试里有 `vi.mock`、`vi.doMock` 用相对路径指向它，检查都会失败。对旧路径的 mock
打不到引用新路径的代码；对新路径的 mock 则同样作用于引用旧路径的代码。写成
`vi.mock(import('…'))` 的 mock 会被当成动态 import，不在检查之列；仓库里有一处，在 core。
配置层的模块则搬到 `packages/settings/src/<p>`，旧路径留下
`export * from '@qwen-code/settings/<p>.js'`；检查用同样的方式把这个目录和
`packages/cli/src` 对应起来。

检查在 `ci.yml` 的 `Lint & Static` 任务里运行，紧挨着 TUI 依赖方向检查，并复用那个检查
的扫描器。和它一样，不是字符串字面量的 specifier（`import(variable)`）是看不到的；serve
现在有两处这样的调用，在 managed hook 运行时和它的测试里，按配置的路径加载 hook 模块。

Serve A/B 对改动了 `packages/cli/src/config`、`packages/serve` 或 `packages/settings`
的 PR 也会运行：daemon 用 `config/` 下的模块构建会话，搬动它们不能改变 daemon 的响应。

### 包

`packages/serve`（`@qwen-code/serve`）是 private 包，和 `acp-bridge` 一样打进 CLI 的
bundle。它没有根入口：`exports` 把 `dist/` 下的每个路径都映射出来，所以模块按路径引用，
例如 `@qwen-code/serve/support/runtime/workspace-remember-errors.js`，和
`packages/cli` 引用 core 的方式一样。serve 需要的 CLI 模块搬到
`packages/serve/src/support` 下的同一路径：`packages/cli/src/<path>` 变成
`packages/serve/src/support/<path>`。

CLI 在所有从源码读 core 的地方，也从源码读这个包：`packages/cli/tsconfig.json` 的路径
映射（esbuild 打包时也读它）、`packages/cli/vitest.config.ts` 的别名，以及
`scripts/dev.js` 生成的 loader（`npm run dev:daemon` 也经过它）。CLI 的测试和 dev 运行
都不需要先构建这个包。scripts 的测试也用别名把它指到源码：只改 Java 的变更走的 CI
线路会跑一个加载 serve 模块的 scripts 测试，而且不构建任何包。包自己的 `tsconfig.json`
照抄 `packages/cli/tsconfig.json` 里
core、`acp-bridge` 和 SDK 的条目，所以同一个 core、bridge 或 SDK 模块从两个包解析到
同一个文件，bundle 里只有一份；这些条目要改时，两个文件一起改。
`scripts/tests/core-subpath-exports-resolution.test.js` 像从 CLI 那样从这个包打包 core
的子路径，只要有一个解析到 core 的构建产物就失败。包自己的测试从源码读 core、bridge
和 SDK。其中加载 SDK daemon 模块或 HTML 模板的测试，还需要 SDK 协议包和 web templates
的构建产物，在 CLI 里时也是这样；其余测试同样不需要先构建。

`packages/settings`（`@qwen-code/settings`）放配置层，接入方式相同：private 包，打进
CLI 的 bundle，没有根入口，CLI 在同样三个地方从源码读它。模块保持原路径，不设
`support/` 目录，`packages/cli/src/<path>` 变成 `packages/settings/src/<path>`：包里的
东西全都属于配置层，而且配置层分几次搬完的过程中，各文件之间的相对 import 一直有效。最早
搬入的模块除了 Node 内置模块什么都不引用。从第一个引用 core 的模块（迁移调度器）起，这个包
依赖 core：`tsconfig.json` 像 serve 那样照抄 core 的条目，包自己的测试从源码读 core，检查
core 子路径的脚本也把它纳入。块 U 的模块引用配置层，所以从块 U 搬第一个模块起，serve 也依赖
settings：serve 的 `tsconfig.json` 照抄 CLI 的 settings 条目，serve 的测试从源码读配置层，
`scripts/tests/core-subpath-exports-resolution.test.js` 还检查从两个包打包时，配置层都来自
源码而不是构建产物。

`acp-integration` 继续通过旧路径上的 re-export 引用搬走的模块。它来自 #8084 的 lint
规则拒绝任何带 `serve` 路径段的 specifier，但放行从 `@qwen-code/serve/support/` 的静态
引用和 re-export，所以 serve 需要的 `acp-integration` 模块和其他模块一样搬，re-export
留在那个目录里。

### 工作顺序

一个模块只有在它引用的 CLI 模块都搬走以后才能离开 CLI，否则新包会反过来 import CLI。
拆出参数解析器之后，serve 牵连到 193 个模块：106 个不依赖配置层，41 个是配置层自身和它
引用的模块，46 个建在配置层之上。工作按这条线切分：

| 块  | 工作                                                                                                                                                                                                                        | 依赖 |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| B   | 边界检查和白名单；Serve A/B 的触发路径；本文档。                                                                                                                                                                            |      |
| C   | 参数解析器移出 `config/config.ts`，导出 `loadCliConfig` 的模块不再 import yargs、顶层选项定义和命令注册表。                                                                                                                 |      |
| L   | 建立 `packages/serve`；试搬 `runtime/`，数出不再生效的 mock；边界检查开始拒绝指向搬迁后遗留 re-export 的 `vi.mock`；收窄 serve 只用了大模块一两个符号的边；不依赖配置层的 106 个模块从叶子开始搬。                          |      |
| T   | 配置层成为 `@qwen-code/settings`，它对 core 的 import 保持不变。切断它对 i18n 和主题类型的引用，或者让这些模块随它一起搬。互相引用的 9 个文件在一个 PR 里搬完。schema 默认值不变，读写已有的 `settings.json` 不改变其字节。 |      |
| U   | 建在配置层之上的 46 个模块从叶子开始搬。`serve/ssh-workspace-store` 下沉到 `loadCliConfig` 之下；`loadCliConfig` 动态加载的三个 CLI 模块，两个外部 agent 执行器搬进 serve，终端图片渲染改为注入；`loadCliConfig` 最后搬。   | C、T |
| H   | 角色分发收成 serve 导出的一个函数；版本和品牌、自更新由宿主提供；33 个前端文件移到 serve；serve 包里的测试宿主不 import `packages/cli` 就能启动 daemon。                                                                    | U    |
| M   | 用脚本执行搬迁（`git mv`、import 和 mock 路径、写在其他文件里的路径）；先在分支上演练，再在公告的日子在 main 上运行。文档里的路径单独一个 PR。                                                                              | H    |

块 M 只依赖块 H 的白名单条目；H 的角色分发、前端和测试宿主几项可以在搬迁之后做。

### 进行期间的规则

- 搬走的模块在旧路径留一个 re-export，引用它的文件不用改。新代码引用新路径。旧路径上只有
  这一个 re-export：未合 PR 对这个模块的改动会在旧路径上冲突，而不会跟着搬过去，由 PR
  作者把改动移到新路径。
- 在 serve 以外只有测试引用、又有未合 PR 正在修改的模块，不留 re-export：搬迁时把这些
  测试改成引用新路径，PR 的改动由 git 沿着重命名带到新路径。2026-12-17 有 8 个未合 PR
  修改 `i18n/mustTranslateKeys.ts`，它就是这样搬的。
- `vi.mock` 写模块的真实位置。对 re-export 文件做的 mock 打不到直接引用真实模块的代码：
  那段代码跑的是真实实现，而只是为了隔离副作用才 mock 的测试照样通过。搬模块的 PR 同步
  改它的 mock。
- 函数体原样搬；途中发现的问题先单独提 PR 修。
- 按自身位置找文件的模块，只有在每种启动方式下从包里找到的路径都不变，才能原样搬。
  打包后，`resolveBundleDir` 对 `dist/` 和 `dist/chunks/` 里的代码都返回 `dist/`；从源码
  或编译后的 workspace 运行时，它返回模块自己所在的目录，搬了就会变。
  `config/mem0-settings.ts` 可以原样搬：在这两种方式下它经由仓库根的标记文件找到 Mem0
  运行时，解释器在新旧两处都是 `process.execPath`。读最近的 `package.json` 的模块，例如
  `utils/package.ts`，会读到新包的 manifest，所以不能原样搬。要搬的模块原先从那里读的值改由
  宿主提供：宿主接口提供版本号和默认容器镜像，CLI 在入口处装上自己的宿主，bundle 在构建时
  为 serve 的默认宿主定义这两个值。managed npm update 模块留在 CLI，因为它建在 CLI 的安装信息
  和 npm 运行时模块之上：daemon 通过宿主的自更新接口持有当前运行版本的租约、清理旧版本；
  没有自更新的宿主没有需要持有或清理的受管版本。channel runtime 通过扩展管理器加载扩展
  channel，而扩展管理器由 CLI 用自己的确认提示和设置构建，所以这也由宿主提供：宿主加载 CLI 的
  扩展支持，返回构建管理器的函数。宿主不提供时，加载扩展 channel 会失败，而不是报告没有扩展
  channel。`i18n/index.ts` 在自己旁边
  找内置语言包，它和语言包一起原样搬：包构建把语言包拷到 serve 编译产物旁边，bundle 和
  npm 包从新路径取。
- `packages/serve/src/support` 下不设汇总入口，这样 serve 快速启动路径的静态闭包不会变大。
- 搬走的代码和它的测试从定义符号的模块引用 core，不从包根引用。禁止从包根引用的 lint 规则
  （#10908）也覆盖这个包，而它的例外名单只能列 CLI 的文件；从包根加载还需要 core 依赖的
  workspace 包先构建好，包自己的测试本来不需要。重新导出 core 包根的模块，例如
  `utils/deferred-core-runtime.ts`，不搬：serve 改为引用 core 里定义该符号的模块。
- 搬走的模块引用的第三方包，在这个包的 manifest 里声明，版本和 CLI 声明的一致。
- 搬模块的 PR 同时改掉覆盖它的 CI 路径，例如 workflow 的触发路径，不让任何检查悄悄停跑。

## 决策与理由

- **白名单记模块，不记引用位置。** 按引用位置记，serve 里每个新文件只要引用 serve 已经在
  用的模块就会失败，这会挡住仓库里最忙的目录的日常开发，而边界并没有因此收窄。按模块记，
  只有 serve 开始依赖一个新的 CLI 模块时才失败，名单的长度就是工作的进度。
- **过期条目会失败。** serve 已不再引用的模块如果还留在名单上，之后的改动可以悄悄重新
  引用它。让它失败能保证名单和边界一致，代价是删掉最后一处引用的 PR 要顺手删一行。
- **检查放在 `Lint & Static`。** 它不需要构建，TUI 检查已经开了先例。在那里加步骤会改变
  lint gate，所以之前开的 PR 会有一次 lint gate freshness 检查失败，合并 main 之后恢复。
- **块 C 搬的是解析器，不是配置加载。** 解析器 425 行，除了解析结果的类型外不用
  `config.ts` 里的其他东西；加载这一侧是 33 个声明、2,539 行。改这个文件的 11 个未合 PR
  全都改了加载这一侧，它留在原处；其中 4 个也改了解析器。
- **`loadCliConfig` 动态加载的三个 CLI 模块，两个搬走，一个改为注入。** 两个外部子 agent
  执行器只引用 core、bridge 和 ACP SDK，每个 Config 都会注册它们，daemon 托管的 workflow
  轮次也一样：改成注入就要每个调用方都传，serve 的调用方也在内。终端图片渲染是终端 UI
  代码，只有交互式 TUI 会读，由 TUI 传入。
- **settings 包保留对 core 的 import。** 去掉它们是另一项设计变更，不阻塞搬迁。
- **搬走的模块在旧路径只留一个 re-export，别的都不留。** 不留 re-export，搬迁就要改写
  serve 之外的所有引用方：对 `runtime/` 来说是 acp-integration 的模块，而 #8084 的规则
  不允许它们引用带 `serve` 段的路径；对配置层来说是几百个文件（单是 `config/settings.ts`
  就有 405 个文件引用）。留了 re-export，未合 PR 对模块的改动就不会跟着搬过去：在
  `runtime/` 的试搬里，从第一行 import 往下的改动都在旧路径上冲突，而紧挨 license 头的
  一行注释合进了 re-export 文件。解决冲突时保留 PR 一侧，会留下两份各自演变的代码，而
  边界检查和 ESLint 都接受了那样的树，所以检查现在会在旧路径上出现 re-export 和注释以外的
  内容时失败。

## 风险

- **和未合 PR 冲突。** 2026-12-08 有 83 个未合 PR 动了 serve。在搬迁之前，re-export 让
  引用方不用改；搬迁当天用脚本生成，并提前一天公告。
- **悄悄失效的 mock。** serve 之外有 175 个测试文件、serve 之内有 52 个测试文件 mock 了
  serve 牵连范围里的模块。上面的规则和块 L 的试搬负责度量和控制它。
- **不会让 CI 变红的失败。** 单测分片带 `--passWithNoTests`，4 个 workflow 按
  `packages/cli/src/serve` 下的路径过滤；每个 PR 都比对测试清单，块 M 负责更新路径过滤。
- **两个 PR 在白名单上竞争。** `main` 不要求分支在合并前与 main 同步。如果一个 PR 删掉
  某个模块的最后一处引用和它的条目，另一个 PR 又新增了对同一模块的引用，两者各自通过，
  都合入后 `main` 的检查会失败。修复方法是在“Plan changes”里记一行并恢复条目，或者去掉
  新增的引用。
- **搬迁前切出的分支新加的 mock。** 检查只看 PR 分支本身，所以在模块搬走之前切出的分支
  可以新加一条指向旧路径的 `vi.mock`，自己的检查照样通过，合并时没有冲突，合入后 `main`
  的检查失败。到 2026-12-08 为止的两周里，528 个提交中有 8 个新加了对白名单模块的 mock，
  没有一个指向先搬的 `runtime/` 模块；`utils/stdioHelpers.ts`（3 个）和
  `config/settings.ts`（2 个）属于块 T，块 T 的计划要考虑这一点。修复方法是改为 mock
  新路径。块 T 没有搬 `utils/stdioHelpers.ts`，块 L 把它搬进 serve 包，它的所有 mock
  在同一个 PR 里改完；在这次搬迁之前切出、又新加了旧路径 mock 的分支，合并 `main`
  后检查会失败，修复方法同上。配置层改用自己的两个写函数副本，要读这些输出的测试改为
  mock 包里的模块。

## 验证与验收

本工作的每个 PR：

- 只搬移或抽取，用 `git diff --color-moved` 评审；
- 执行到的测试文件和用例数与之前相同，只有路径不同；
- 白名单不变或变短；
- 通过 `check:serve-fast-path-bundle`，bundle 的输入只因为被搬的文件和留下的 re-export
  文件而不同；
- Serve A/B 显示无变化。

最后一个块完成时：

|                 | 标准                                                                                                                                                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 结构            | 白名单为空。`packages/serve` 的源码和 manifest 里都没有 CLI 包。                                                                                                                                                                                |
| 宿主            | 块 H 的测试宿主通过。                                                                                                                                                                                                                           |
| 测试            | 单测清单和搬迁前一致。CLI、hosted、SDK 三套集成测试通过，Java 契约测试通过。                                                                                                                                                                    |
| 构建出的 bundle | `qwen serve` 能启动，`/health` 返回的版本和品牌不变；Web Shell 能加载；会话在 Legacy 引擎和 Managed 引擎上各跑一轮；`qwen daemon` 能启动、报告状态、停止；`qwen attach` 能连上；用示例插件能起一个 channel worker；每种 worker 角色各拉起一次。 |
| 开发            | `npm run dev -- serve` 和 `npm run dev:daemon` 改源码后不用构建就生效，CLI 的单测不需要先构建 serve。                                                                                                                                           |
| 启动和产物      | `qwen serve` 到开始监听的时间、`qwen --version` 的启动时间在噪声范围内。`npm pack` 的文件列表不变，`test:standalone:runtimes` 通过。                                                                                                            |

## 待定问题

- 当 `packages/cli` 之外的宿主运行 daemon 时，由哪个进程承载 Managed 引擎的 ACP 子进程。
  现在是正在运行 daemon 的那个 CLI，带 `--acp-execution-engine managed` 启动；本工作
  保持这一点。
