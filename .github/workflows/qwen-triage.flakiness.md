# Flakiness gate: behavior and isolation

This companion note documents the rationale for the flakiness gate in `qwen-triage.yml`. Moving this prose out of the workflow does not remove or change any of the checks themselves.

## Sampling and verdict authority

The gate re-runs the PR's changed test files N times through the same entry points CI uses and compares outcomes per file. A single execution has no power against non-deterministic failures: a ~50% flake passes half of all CI runs (PR #9086's mtime assertion was certified exactly that way) — while N=5 identical re-runs catch it with ~94% probability (all-pass and all-fail rounds both miss: `1 - 2*(1/2)^5`). Only run-to-run divergence is a gate signal: a test that fails identically every round is deterministic, and CI already owns that failure; an environment-sensitive suite must not produce a gate finding for that alone. One runner invocation per changed file prevents a consistently failing file from masking another file's divergence behind a shared exit bit.

Authority is one-way by construction: `flaky` demotes the published headline, and no gate value can raise or soften one. The test code under execution is the PR's own, so a PR can always neuter its gate — but a gate that can only demote is not worth forging, which is what keeps its evidence meaningful.

## Startup integrity and untrusted environments

`BASH_ENV` and the `LD_*` loader channels are cleared at the step boundary, before a compromised shell or loader can execute. POSIX mode is entered at invocation so imported function names cannot replace reserved special builtins such as `set`, `exit`, or `exec` with attacker code. A poisoned startup must fail before running attacker code as root, not become a disguised normal result.

The clean child re-exec uses a positional child marker, an inode identity check and a body snapshot. Its base utilities use reserved-word decisions and absolute paths where an imported function could shadow an ordinary command. Root-only directory ownership, its mode, and its inode identity are checked before trusting gate files; a node-owned, linked, loosened or replaced directory cannot supply the trusted seed or receive a verdict through a planted symlink.

Imported `BASH_FUNC_*` entries can be named `[` and shadow PATH lookups, so every pre-exec decision is a reserved word (`[[`, `case`); the child marker is a positional argv value (never a forgeable env entry), the bash operand is absolute-pathed, and the child runs the body the parent snapshotted rather than re-opening the node-owned script path. Pre-exec root checks read kernel identity via `/usr/bin/id -u`, never `$EUID`, which bash imports from the process environment. Gate working files live at `/flake-gate` (container root) because `$RUNNER_TEMP` is uid-1000-owned and rename/unlink only need write permission on the parent directory; the parent reads the trusted base manifest/diff before `env -i` strips HOME's git trust config, and the clean child copies it into the root-only home.

Each invocation still receives a fresh HOME, a fresh temporary directory, a clean workspace, the environment scrub and the existing process cleanup. It is not allowed to reuse a test-created HOME as a trusted cache or inference about deterministic behavior.

## Fail-open is intentional

The gate is advisory-and-demoting only. A gate implementation failure degrades to the fixed `error` verdict rather than taking down the verify lane. `set +e` is load-bearing because the runner wraps run blocks in `bash -e`; without it, an ordinary test failure would abort the loop and invert fail-open into fail-closed for exactly the flaky/consistent-fail populations the gate exists to classify. The completion marker and exit trap rewrite an unfinished, abnormal termination into the fixed `error` result, never into an unsupported clean verdict.

## Corepack seed trust

The replay's Corepack seed is prepared from the trusted base `packageManager` before PR-controlled installation or build scripts execute. The root-only seed records the version and checks both the cache ledger integrity hash and locator reference. Each invocation copies only that pinned version into its new HOME, while Corepack network access is disabled during replay so a registry outage cannot masquerade as test flakiness.

Seed preparation is deliberately marked `continue-on-error: true`: a registry or download failure must not take down the verify lane. It writes the `pinned-version` marker only after the download and ledger checks succeed; the gate treats a missing or invalid marker (or missing pinned directory) as its fixed `error` verdict instead of sampling with a partial cache.

Seed preparation carries the same startup-channel scrub as the other root steps: the startup channels and tokens are blanked at the step boundary, POSIX mode plus a clean `env -i` child (with refusal on scrub loss) guard before touching `/flake-gate`, and the base `package.json` is read in the parent before `env -i` strips HOME. A poisoned startup therefore fails the step red — the gate's fixed `error` verdict under `continue-on-error` — instead of minting a forged trusted seed.

For byte-size reasons this note contains the explanatory prose rather than extracting the seed logic into a helper script. Any later extraction must preserve that trusted-base and root-ownership boundary: a PR-owned helper must not gain root execution merely to prepare the cache.

<details>
<summary>中文说明</summary>

## 为什么重复运行

抖动门通过实际 CI 入口重跑 PR 变更的测试文件 N 次，逐文件比较结果。单次运行无法证明非确定性失败：约一半概率失败的用例虽然也可能连续通过，但把同一输入运行 5 次，在全通过和全失败两臂下都可仅以约 94% 的概率识别该模型（`1 - 2*(1/2)^5`）。只有轮间差异才作为抖动证据；每轮都以同一方式失败的确定性失败已经由常规 CI 负责，不应当被抖动门改写结论。逐文件单独启动 runner，避免某个一直失败的文件把另一个文件的差异隐藏在统一的退出码之后。

判定权限只向下：`flaky` 能降低报告的结论，其他门状态不能升级或放宽它。PR 可以修改自身测试，但只降低结论的门伪造通过没有意义，因此这些证据仍有审计意义。

## 启动环境与隔离

`BASH_ENV` 和 `LD_*` 加载通道在步骤边界就清空，不能等脚本开始后才处理。POSIX 模式在进程调用时就启用，避免导入的函数名篡改 `set`、`exit` 或 `exec` 等特殊内建命令。被污染的启动环境必须在 root 运行攻击者代码前停止，不能生成表面正常的结论。

安全子进程通过位置参数标记、inode 身份检查和脚本正文快照进行重执行；可通过函数覆盖的普通命令，在相应关键位置使用保留字或绝对路径。信任任何 gate 文件之前，必须检查其目录属主、权限与 inode 身份。由 node 创建、被链接替换、权限放宽或替换的目录不能提供可信种子，也不能通过预埋的符号链接接收结论。

`BASH_FUNC_*` 导入项可以命名为 `[` 并覆盖 PATH 查找，因此 exec 前的决策全部使用保留字（`[[`、`case`）；子进程标记是位置参数 argv（不是可伪造的环境变量），bash 操作数使用绝对路径，子进程运行父进程快照的正文而不是按路径重新打开 node 拥有的脚本。exec 前的 root 判断通过 `/usr/bin/id -u` 读取内核身份，绝不使用 bash 可从进程环境导入的 `$EUID`。gate 工作文件放在容器根的 `/flake-gate`，因为 `$RUNNER_TEMP` 为 uid-1000 所有，rename/unlink 只需父目录写权限；父进程在 `env -i` 清掉 HOME 的 git 信任配置之前读取可信 base manifest/diff，干净子进程再把它复制进 root-only home。

每次调用仍使用新的 HOME、新的临时目录、干净工作区、独立环境清理和进程清扫，不会把测试生成的 HOME 当作可以信任并复用的缓存。

## 故意 fail-open

门主要负责降级结论；实现本身的异常降级为固定的 `error`，而不是让验证车道整体停运。`set +e` 不可删除，因为 runner 的包装启用 `bash -e`，没有显式 `+e`，普通测试失败会中断整个循环，把 fail-open 反向变成 fail-closed，恰好误伤门要识别的 flaky/consistent-fail 两类输入。完成标记和退出 trap 只把未完成的异常结束改写为固定的 `error`，不会生成未经证明的通过结论。

## Corepack 种子的信任边界

重放的 Corepack 种子在运行 PR 可控的安装/构建脚本之前，根据可信 base 提交的 `packageManager` 准备。root-only 种子记录版本，并校验缓存 ledger 的完整性 hash 与 locator reference。每次调用只把固定版本复制到本次新的 HOME；重放期间禁用 Corepack 网络，避免 registry 服务异常被误解为测试业务抖动。

seed 准备步骤刻意标记 `continue-on-error: true`：registry 或下载故障不能拖垮 verify 车道。它只在下载与 ledger 校验全部成功后才写入 `pinned-version` 标记；缺少或非法标记（以及缺少固定版本目录）会让 gate 返回固定 `error` verdict，而不是用不完整缓存采样。

seed 准备步骤与其他 root 步骤一样执行启动通道清理：在步骤边界清空启动通道与 token，进入 POSIX 模式并通过带拒绝分支的干净 `env -i` 子进程后再触碰 `/flake-gate`；base `package.json` 在父进程、`env -i` 清掉 HOME 之前读取。被污染的启动会令该步骤变红（在 `continue-on-error` 下即 gate 的固定 `error` verdict），而不会伪造可信种子。

为控制 workflow 体积，这份说明承载解释性文本，但未把安全逻辑抽成 PR 脚本。以后若抽取 seed 逻辑，仍必须保留可信 base 与 root 所有权边界，不能让 PR 拥有的 helper 仅为准备缓存就获得 root 执行权。

</details>
