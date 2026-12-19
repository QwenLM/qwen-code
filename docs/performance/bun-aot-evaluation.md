# Bun AOT Startup & Memory Evaluation (Linux x64)

[English](bun-aot-evaluation.md) | [简体中文](bun-aot-evaluation.zh-CN.md)

- **Issue:** [#21268](https://github.com/QwenLM/qwen-code/issues/21268) (follow-up to [#11607](https://github.com/QwenLM/qwen-code/issues/11607))
- **Evaluated commit:** `d3691a9c7d77108638beaff5db0f9b1440800c86` (source revision for all measurements, which predate the subsequent sync with `main`)
- **Host:** Linux x64 (`5.10.134-19.3.1.al8.x86_64`), 4 vCPUs (`Intel(R) Xeon(R) Platinum 8369B @ 2.70GHz`), 16 GB RAM
- **Pinned runtimes:**
  - Node.js `v24.22.3`
  - Bun `1.4.5+a7733435c` (stable JIT baseline without `--aot` / `bun compile`)
  - Bun `1.5.0-canary.1+9749a871a` (experimental AOT compiler via `bun compile` / `bun build --compile --aot`)
- **Renderer:** `ink` (pinned via `QWEN_TUI_RENDERER=ink`)
- **Raw dataset:** [bun-aot-evaluation-results.json](https://github.com/user-attachments/files/36580572/bun-aot-evaluation-results.json) · [#21268](https://github.com/QwenLM/qwen-code/issues/21268#issuecomment-7861813986)

## Executive summary & recommendation

**The Linux x64 experiment beat the startup and memory targets, but five compatibility issues still block a preview.** Reaching an interactive prompt in 283 ms required an experimental ICU workaround. A directly launched ACP worker reached `session/new` in 172.5 ms, but `POST /session` through the unmodified AOT daemon returned HTTP 500.

| Metric (20 interleaved rounds)                   | Target vs Node | Node `v24.22.3` P50 | Bun canary JIT P50 | Bun canary bytecode P50 | Bun canary AOT P50 |          AOT vs Node | AOT vs Bun JIT |
| ------------------------------------------------ | -------------: | ------------------: | -----------------: | ----------------------: | -----------------: | -------------------: | -------------: |
| Interactive TTI (warm, `ink`)\*                  |   -20% to -40% |          1,555.6 ms |         1,196.8 ms |                664.8 ms |       **283.1 ms** |           **-81.8%** |     **-76.3%** |
| Interactive process-tree RSS (warm)\*            |   -15% to -30% |            363.5 MB |           333.9 MB |                286.3 MB |       **168.3 MB** |           **-53.7%** |     **-49.6%** |
| `qwen -p` first request (warm)                   |   -20% to -40% |            616.6 ms |           526.9 ms |                188.9 ms |        **74.5 ms** |           **-87.9%** |     **-85.9%** |
| `qwen -p` first request (cold)                   |   -20% to -40% |            925.7 ms |         1,101.3 ms |                186.2 ms |        **75.9 ms** |           **-91.8%** |     **-93.1%** |
| Cold ACP worker `initialize` (empty)             |   -20% to -40% |          1,185.6 ms |         1,500.6 ms |                268.3 ms |       **121.9 ms** |           **-89.7%** |     **-91.9%** |
| Cold ACP worker `initialize` (31-res / 90-skill) |   -20% to -40% |          1,239.7 ms |         1,518.0 ms |                314.6 ms |       **130.0 ms** |           **-89.5%** |     **-91.4%** |
| Cold ACP worker RSS at `initialize` (fixture)    |              — |            239.2 MB |           211.2 MB |                197.1 MB |       **118.0 MB** |           **-50.7%** |     **-44.2%** |
| Installed equivalent size (binary + assets)      |              — |            287.0 MB |           319.7 MB |                496.9 MB |       **426.0 MB** | **+48.4%** (+139 MB) |         +33.3% |

\* _Interactive measurements for Bun bytecode and Bun AOT use a 1-line experiment-only bypass in the copied `dist/` chunk for `icuSmallNeedsProbe` so the interactive UI can launch; unmodified `d3691a9c` aborts interactive startup under standalone executables (see Checkpoint 2). All `-p` and ACP numbers use unmodified `d3691a9c`._

**Recommendation (Checkpoint 5 — conditional GO):**

1. **Worth pursuing as an opt-in standalone preview**, because measured startup latency drops by ~82%–92% and readiness RSS drops by ~50%–54%, far beyond the 20–40% / 15–30% bar. A cold Bun AOT ACP worker reaches `session/new` in **172.5 ms** on the 31-resource / 90-skill fixture, numerically close to a warm Node standby hit (**178 ms**) without standby memory overhead. The two figures are not the same measurement — `172.5 ms` times a direct worker spawn to `session/new`, while `178 ms` is the daemon's `POST /session` response served from a preheated standby worker — and no end-to-end AOT daemon path was measured, because the unmodified AOT daemon returns HTTP 500 (Checkpoint 3).
2. **Do not ship yet** until:
   - All five standalone-executable compatibility blockers documented in Checkpoints 2–3 are fixed (ICU probe, `resolveBundleDir` for sibling assets / Rust scanner / ripgrep, daemon ACP child spawn, CLI relaunch argv, and JS worker loading from `dist/chunks/`).
   - Validate Qwen Code with a pinned stable Bun release. [Bun 1.5.0](https://github.com/oven-sh/bun/releases/tag/bun-v1.5.0) shipped after the original run. Its experimental `bun compile` command compiled and ran a minimal Linux x64 program. The Qwen Code measurements below use the canary.
   - Follow-up validation repeats this suite on **macOS arm64**, tests clean install / upgrade / rollback, and evaluates profile-guided layout (`--aot-record-order` / `--aot-order`) separately against plain AOT.
3. Keep npm installation and the default Node.js runtime unchanged.

---

## Checkpoint 1 — Reproducible Linux x64 baseline

Extended `scripts/startup-benchmark/{lib,benchmark,proxies}.mjs` (with unit tests in `scripts/tests/startup-benchmark.test.js`) to launch both JavaScript entrypoints (via Node or `--base-runtime` / `--head-runtime`) and standalone executables directly, pin `--renderer <ink|opentui>`, isolate warm vs cold Bun transpiler cache (`BUN_RUNTIME_TRANSPILER_CACHE_PATH`), and report P50/P75/P95.

### Node-vs-Node noise baseline (10 pairs, warm cache, `ink`)

```bash
node scripts/startup-benchmark/benchmark.mjs \
  --base scripts/cli-entry.js --head scripts/cli-entry.js \
  --renderer ink --pairs 10 --warmup 2 \
  --json /tmp/cp1-node-noise-warm.json
```

| Mode & metric                | Base P50 / P75 / P95     | Head P50 / P75 / P95     | Paired median Δ | Head wins |
| ---------------------------- | ------------------------ | ------------------------ | --------------: | --------: |
| Interactive `ttiMs`          | 2,410 / 2,454 / 2,542 ms | 2,439 / 2,505 / 2,572 ms |  +23 ms (~1.0%) |      3/10 |
| Interactive `firstContentMs` | 1,335 / 1,358 / 1,391 ms | 1,317 / 1,391 / 1,476 ms |   +9 ms (~0.7%) |      5/10 |
| Interactive `rssMb`          | 366 / 377 / 379 MB       | 371 / 376 / 378 MB       |            0 MB |      5/10 |
| Headless `firstRequestMs`    | 600 / 606 / 611 ms       | 604 / 617 / 664 ms       |   +1 ms (~0.2%) |      4/10 |
| Headless `totalMs`           | 1,333 / 1,336 / 1,355 ms | 1,342 / 1,355 / 1,426 ms |  +10 ms (~0.7%) |      3/10 |
| Headless `peakRssMb`         | 268 / 279 / 281 MB       | 267 / 277 / 279 MB       |            0 MB |      7/10 |

Baseline noise is `<= 1%` across all latency and RSS metrics (`screenChanged`: 0/10 on both arms). Every run confirmed typed keystroke `Z` visibility in interactive mode and stub receipt of the first request in `-p` mode.

### Regenerate the 500 samples in Checkpoint 4

Run from the repository root with this PR's scripts and dependencies on Linux x64. Point `repo` at a separate checkout of the revision to measure, with a normal build and `npm run bundle` completed there. Use the versions above and `d3691a9c` for the historical setup. This is a manual experiment outside the build and CI.

The commands below prepare two sets of binaries for that revision. Only the disposable interactive copy skips the ICU probe. Headless and ACP runs use the unmodified build. When testing a revision that fixes the probe, skip the patch and point `--interactive` at `"$out/plain"` too.

```bash
set -e
# Set these to the checkout with a built dist/, Bun 1.4.5 and the AOT canary.
repo=/absolute/path/to/qwen-code
bun=/absolute/path/to/bun-1.4.5
canary=/absolute/path/to/bun-canary
out=$(mktemp -d "$repo/.aot-bench-XXXXXX")
cp -R "$repo/dist" "$out/plain"
cp -R "$repo/dist" "$out/interactive"

# Only in the disposable interactive copy of d3691a9c.
node --input-type=module - "$out/interactive/chunks" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
const dir = process.argv[2];
const files = fs.readdirSync(dir).filter(f => /^icu-check-.*\.js$/.test(f));
if (files.length !== 1) throw Error('Expected one ICU chunk');
const file = path.join(dir, files[0]);
const src = fs.readFileSync(file, 'utf8');
const probe = /function icuSmallNeedsProbe\([^)]*\)\s*\{[^{}]*\}/g;
if (src.match(probe)?.length !== 1) throw Error('Check the ICU probe in this build');
fs.writeFileSync(file, src.replace(probe, 'function icuSmallNeedsProbe(){return false}'));
JS

for dir in "$out/plain" "$out/interactive"; do
  "$canary" compile "$dir/cli.js" --outfile "$dir/qwen-aot"
  "$canary" build --compile --bytecode --format=esm --external @qwen-code/audio-capture \
    "$dir/cli.js" --outfile "$dir/qwen-bytecode"
done
node scripts/startup-benchmark/bun-aot.mjs --repo "$repo" \
  --bun "$bun" --canary "$canary" --bin "$out/plain" \
  --interactive "$out/interactive" --json "$out/results.json"
```

Each scenario rotates Node, Bun 1.4.5 JIT, Bun canary JIT, bytecode and AOT one position left per round. Each arm gets two warmups and 20 measured rounds. For a 25-run smoke check, add `--rounds 1 --warmup 0` and use a different output file. Warm caches are isolated by scenario and arm. Cold runs start with fresh caches. The CLI probes time a visible keystroke and the first request to a local model stub. Direct ACP workers measure `initialize`, `session/new`, their combined time and initialization RSS in both an empty workspace and a synthetic workspace with 31 resources and 90 skills.

Recorded cold-cache caveat: these 500 samples predate one harness correction. Cold Bun arms ran with `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`, which disables the runtime transpiler cache instead of starting it empty, while every Node arm had a fresh writable compile cache (`NODE_COMPILE_CACHE` for the direct ACP arms, `enableCompileCache()` under a fresh `TMPDIR` for the `cli-entry.js` arms). Bun's cache population cost is therefore missing from the recorded cold numbers of the two JIT arms in `headlessCold`, `acpColdEmpty` and `acpColdFixture`. The compiled bytecode and AOT arms embed their code and never use that cache, and no Node number is affected. Cold runs now point Bun at an empty per-run cache directory, so a rerun's cold Bun JIT numbers include that write cost and the fresh-cache policy above holds for both runtimes.

The new driver reuses the benchmark helpers and writes `metadata` and `checkpoint4Interleaved20Rounds` with the run order, raw samples, P50/P75/P95 and failure counts. A failed warmup stops the run. Measured failures are recorded in the JSON and cause a nonzero exit. The attachment preserves the separate Checkpoint 1–3 checks and size measurements from the original experiment. Those checks are outside the 500 samples.

---

## Checkpoint 2 — Compiling `dist/cli.js` and clean-install compatibility

### Build flags, timings, and sizes

| Build variant              | Command / flags                                                                               | Build time | Modules | Output size | Result                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------- | ---------: | ------: | ----------: | ---------------------------------------------------------------- |
| Bun AOT (plain)            | `bun compile dist/cli.js --outfile qwen-aot`                                                  |     52.6 s |   1,248 |    320.9 MB | Exit 0 (269 warnings)                                            |
| Bun AOT (`--trim`)         | `bun compile --trim dist/cli.js --outfile qwen-aot-trim`                                      |     60.8 s |   1,248 |    320.7 MB | Exit 0 (saves only 0.2 MB)                                       |
| Bun JIT executable         | `bun compile --no-aot --external @qwen-code/audio-capture dist/cli.js`                        |      1.5 s |   1,193 |    294.3 MB | Exit 0                                                           |
| Bun bytecode (default CJS) | `bun build --compile --bytecode dist/cli.js`                                                  |      0.6 s |       — |           — | **Exit 1:** top-level `await` unsupported in CJS (6 chunk sites) |
| Bun bytecode (ESM)         | `bun build --compile --bytecode --format=esm --external @qwen-code/audio-capture dist/cli.js` |     18.9 s |   1,193 |    391.8 MB | Exit 0                                                           |

Notable Bun AOT build warnings (269 total): `TS100058` dynamic regex (189), `TS100150` optional unresolved imports such as `@qwen-code/audio-capture` (24), `TS100064` dynamic `import()` (20), `TS100096` dynamic `createRequire` (8), `TS100080` `Module.prototype.require` / `_resolveFilename` hooks in telemetry/tsx (8), `TS100082` unanalyzable `new Worker(...)` paths (7).

### Clean-install compatibility matrix (unmodified `d3691a9c` outside checkout)

| Surface                                                                         | Node `v24.22.3`           | Bun canary JIT            | Bun AOT (standalone)                                                     | Bun AOT (+ sibling assets)                                               | Exact observed failure / root cause                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------- | ------------------------- | ------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--version` / `--help`                                                          | PASS                      | PASS                      | PASS                                                                     | PASS                                                                     | Exits 0 (`0.30.6`)                                                                                                                                                                                                                                                                   |
| `qwen -p "say hi"`                                                              | PASS                      | PASS                      | PASS (with stderr warning)                                               | PASS (with stderr warning)                                               | Output `OK`, exit 0, stub received request; stderr warns `Ripgrep not available`                                                                                                                                                                                                     |
| Interactive (`ink` & `opentui`)                                                 | PASS                      | PASS                      | **FAIL** (exit 1)                                                        | **FAIL** (exit 1)                                                        | `packages/cli/src/startup/icu-check.ts`: `process.config.variables.icu_small` is `undefined` under Bun, so it spawns `process.execPath -e ...`. Under a compiled binary, `process.execPath` is `qwen-aot`, which rejects `-e` and aborts with a false "missing full ICU data" error. |
| PTY (`run_shell_command`)                                                       | PASS (`IS_TTY`)           | PASS (`IS_TTY`)           | PASS (`IS_TTY`)                                                          | PASS (`IS_TTY`)                                                          | Shell command runs under a real PTY (`test -t 1` prints `IS_TTY`, exit 0)                                                                                                                                                                                                            |
| Bundled `rg` (`grep_search`)                                                    | PASS (`rgExecCount: 2`)   | PASS (`rgExecCount: 3`)   | **FAIL** (`rgExecCount: 0`, JS fallback)                                 | **FAIL** (`rgExecCount: 0`, JS fallback)                                 | `packages/core/src/utils/bundlePaths.ts`: `resolveBundleDir(import.meta.url)` resolves `/$bunfs/root`, never checking `path.dirname(process.execPath)`                                                                                                                               |
| Rust `qwen-session-scan` (40-session JSONL fixture via `qwen serve` + `strace`) | PASS (`execve: 1`, 40/40) | PASS (`execve: 1`, 40/40) | **FAIL** (`execve: 0`, silent JS fallback, `native_scanner_unavailable`) | **FAIL** (`execve: 0`, silent JS fallback, `native_scanner_unavailable`) | Same `resolveBundleDir` root cause. Setting `QWEN_SESSION_SCAN_BIN` explicitly succeeds (`execve: 1`, `issues: []`, 40/40 identical to Node), proving the Rust binary works under Bun AOT once path resolution is fixed.                                                             |
| CLI relaunch (`stream-json` + `.env`)                                           | PASS (`input_tokens: 1`)  | PASS (`input_tokens: 1`)  | **FAIL** (`/$bunfs/root/cli.js` injected as arg, `input_tokens: 2`)      | **FAIL**                                                                 | `packages/cli/src/utils/relaunch.ts` spawns `process.execPath` with `process.argv[1]` (`/$bunfs/root/cli.js`), turning the virtual script path into a positional prompt argument.                                                                                                    |
| JS Workers (`dist/chunks/` layout)                                              | PASS                      | PASS                      | **FAIL** (`TS100082`)                                                    | **FAIL** (`TS100082`)                                                    | Minimal reproducer matching `glob.ts` / `fzfWorkerHandle.ts` fails with `Error: Cannot find module '/$bunfs/root/glob-search-worker.js'` (exit 1) when resolved via `resolveBundleDir(import.meta.url)` from a `chunks/` file.                                                       |

---

## Checkpoint 3 — Daemon and ACP behavior

Reused `scripts/benchmarks/acp-first-session/fixture.mjs` (14 extensions, 90 skills, 3,737 resource files, 5 prompt hooks).

### 1. `qwen serve --http-bridge` daemon + `POST /session`

| Runtime              | Daemon spawn → listen | `POST /session`                                         | Preheat status | Orphan workers | Observed child `execve`                                                    |
| -------------------- | --------------------: | ------------------------------------------------------- | -------------- | -------------: | -------------------------------------------------------------------------- |
| Node `v24.22.3`      |                308 ms | HTTP 200                                                | `succeeded`    |              0 | `node --max-old-space-size=7726 --expose-gc dist/cli.js --acp`             |
| Bun canary JIT       |                378 ms | HTTP 200                                                | `succeeded`    |              0 | `bun --max-old-space-size=7726 --expose-gc dist/cli.js --acp`              |
| Bun AOT (unmodified) |    **37 ms (-88.0%)** | **HTTP 500** (`agent channel closed during initialize`) | `failed`       |              0 | `qwen-aot --max-old-space-size=7726 --expose-gc /$bunfs/root/cli.js --acp` |

**Blocker:** `packages/acp-bridge/src/spawnChannel.ts` (and `acp-standby-controller.ts`) spawns `process.execPath` with `[...launch.nodeArgs, launch.cliEntry, ...launch.cliArgs]`. Under a compiled AOT binary, passing V8/Bun flags and `/$bunfs/root/cli.js` to `qwen-aot` breaks child startup before ACP `initialize`.

### 2. Direct cold ACP worker lifecycle (`--acp --experimental-acp`)

Bypassing `spawnChannel.ts`'s argv bug by spawning each runtime/executable directly with `--acp --experimental-acp` and `QWEN_CODE_NO_RELAUNCH=true` on the `acp-first-session` fixture:

- **All 5 arms passed 100% of lifecycle checks:** `initialize`, `session/new`, mid-flight `session/cancel` (`stopReason: "cancelled"`), `session/load` (`ok: true`), and graceful stdin-EOF shutdown (`code: 0`, **0 orphan PIDs**).
- **Standby hits reported separately (Node daemon, 3 rounds on same fixture):**
  - Cold `POST /session` (`QWEN_SERVE_PREHEAT_BRIDGE=0`): `2,466 / 2,514 / 2,552 ms` (median **2,514 ms**)
  - Warm standby hit (`preheat.status === "succeeded"`): `160 / 178 / 198 ms` (median **178 ms**)
  - Direct **cold** Bun AOT ACP worker (0 standby hits, 20-round P50): `initialize` **130.0 ms**, `spawn → session/new` **172.5 ms**, numerically close to the warm Node standby hit above without keeping an idle standby process in memory. The boundaries differ: `172.5 ms` covers only the direct worker spawn, while `178 ms` is the daemon's `POST /session` latency including HTTP and standby dispatch, and the AOT arm cannot be measured through the daemon at all because it returns HTTP 500 (section 1). Read this as a numerical comparison, not as equivalent end-to-end performance.

---

## Checkpoint 4 — 20-round interleaved benchmark results

Every scenario ran **20 interleaved rounds** across all 5 arms (`node`, `bun-1.4.5-jit`, `bun-canary-jit`, `bun-canary-bytecode`, `bun-canary-aot`), rotating arm order left by 1 each round to cancel host drift. **Failure count was 0/20 across every arm and every scenario (500/500 runs succeeded).**

### Interactive startup (`ink`, warm per-arm cache, 2 warmup + 20 rounds)

| Arm                                       |    `ttiMs` P50 / P95 | `firstContentMs` P50 / P95 |    `rssMb` P50 / P95 | `screenChanged` | Failures |
| ----------------------------------------- | -------------------: | -------------------------: | -------------------: | --------------: | -------: |
| Node `v24.22.3` (`cli-entry.js`)          | 1,555.6 / 2,798.4 ms |         903.7 / 1,526.4 ms |     363.5 / 374.9 MB |            0/20 |        0 |
| Bun `1.4.5` JIT (`cli-entry.js`)          | 1,262.1 / 2,469.5 ms |         861.2 / 1,530.1 ms |     354.8 / 379.7 MB |            0/20 |        0 |
| Bun `1.5.0-canary.1` JIT (`cli-entry.js`) | 1,196.8 / 2,491.6 ms |         809.5 / 1,467.2 ms |     333.9 / 346.3 MB |            0/20 |        0 |
| Bun `1.5.0-canary.1` bytecode\*           |   664.8 / 1,556.2 ms |           214.7 / 437.7 ms |     286.3 / 307.1 MB |            4/20 |        0 |
| **Bun `1.5.0-canary.1` AOT\***            | **283.1 / 536.0 ms** |        **99.7 / 169.4 ms** | **168.3 / 170.9 MB** |        **5/20** |    **0** |

- **P95 investigation:** Rounds 10–11 were the largest shared host load burst across all five arms (Node spiked from ~1,550 ms to 2,826 ms; AOT spiked from ~280 ms to 532–611 ms). Round 7 was a milder burst of the same shape — every arm rose together relative to its own median (Node +13%, Bun 1.4.5 +49%, Bun canary JIT +27%, bytecode +42%, AOT 376 ms = +33%) — so it reads as host contention rather than an AOT-specific tail. Even at P95, Bun AOT remained **80.8% faster than Node** and **78.5% faster than Bun canary JIT**. Across the other 17 rounds, Bun AOT stayed within 274–305 ms. Contention here is inferred from the synchronized per-round rise across arms; the dataset records no host load monitor.
- **`screenChanged` note:** The harness detected text replacement after the prompt became typeable in 4/20 bytecode runs, 5/20 AOT runs and 0/20 Node runs. The flag alone cannot tell us what caused the change or whether it affected user input.

### Headless `qwen -p "say hi"` (20 rounds each, warm and cold cache)

| Arm                           | Warm `firstRequestMs` P50 / P95 | Warm `totalMs` P50 / P95 | Warm `peakRssMb` P50 / P95 | Cold `firstRequestMs` P50 / P95 | Cold `peakRssMb` P50 / P95 |
| ----------------------------- | ------------------------------: | -----------------------: | -------------------------: | ------------------------------: | -------------------------: |
| Node `v24.22.3`               |                616.6 / 808.6 ms |     1,357.3 / 1,757.4 ms |           257.8 / 278.7 MB |                925.7 / 992.4 ms |           258.4 / 280.1 MB |
| Bun `1.4.5` JIT               |                568.9 / 955.7 ms |     1,144.9 / 1,679.0 ms |           460.4 / 510.7 MB |            1,229.7 / 1,297.6 ms |           458.6 / 510.5 MB |
| Bun `1.5.0-canary.1` JIT      |                526.9 / 707.5 ms |     1,082.4 / 1,448.9 ms |           374.4 / 493.7 MB |            1,101.3 / 1,175.7 ms |           409.7 / 485.7 MB |
| Bun `1.5.0-canary.1` bytecode |                188.9 / 257.9 ms |         616.0 / 970.4 ms |           363.4 / 439.7 MB |                186.2 / 195.7 ms |           358.9 / 442.3 MB |
| **Bun `1.5.0-canary.1` AOT**  |             **74.5 / 127.6 ms** |     **354.6 / 574.7 ms** |       **212.8 / 253.2 MB** |              **75.9 / 86.1 ms** |       **206.7 / 252.1 MB** |

Note that Bun JIT launched via `scripts/cli-entry.js` spawns a child `bun --expose-gc dist/cli.js` (two Bun processes), which explains its higher process-tree `peakRssMb` (~374–460 MB) compared with Node's single-process `cli-entry.js` path (258 MB) and Bun AOT's single executable (207–213 MB).

### Cold ACP worker startup (fresh cache per run, 0 standby hits, 20 rounds each)

| Arm                                             | Empty `initialize` P50 / P95 | Empty `initRssMb` P50 | Fixture `initialize` P50 / P95 | Fixture `session/new` P50 | Fixture total P50 / P95 | Fixture `initRssMb` P50 / P95 |
| ----------------------------------------------- | ---------------------------: | --------------------: | -----------------------------: | ------------------------: | ----------------------: | ----------------------------: |
| Node `v24.22.3` (`--expose-gc cli.js`)          |         1,185.6 / 1,231.4 ms |              227.1 MB |           1,239.7 / 1,258.8 ms |                   92.3 ms |    1,333.8 / 1,379.4 ms |              239.2 / 260.1 MB |
| Bun `1.4.5` JIT (`--expose-gc cli.js`)          |         1,643.8 / 1,732.9 ms |              211.9 MB |           1,672.4 / 1,748.0 ms |                  103.1 ms |    1,777.7 / 1,851.8 ms |              224.2 / 225.2 MB |
| Bun `1.5.0-canary.1` JIT (`--expose-gc cli.js`) |         1,500.6 / 1,590.8 ms |              201.1 MB |           1,518.0 / 1,585.1 ms |                  102.5 ms |    1,622.6 / 1,693.9 ms |              211.2 / 215.8 MB |
| Bun `1.5.0-canary.1` bytecode                   |             268.3 / 288.9 ms |              177.9 MB |               314.6 / 324.7 ms |                   79.4 ms |        397.5 / 411.0 ms |              197.1 / 198.1 MB |
| **Bun `1.5.0-canary.1` AOT**                    |         **121.9 / 137.0 ms** |          **112.7 MB** |           **130.0 / 137.9 ms** |               **39.6 ms** |    **172.5 / 181.1 ms** |          **118.0 / 118.4 MB** |

`Fixture total` is `totalToSessionNewMs`. As recorded here it spanned spawn → `session/new` response, so it also covers the `/proc` walk and RSS read taken between the two requests — the interval the `initialize` and `session/new` columns individually exclude. Subtracting the published P50s bounds that interval at 1.8 ms (Node), 2.2 ms (Bun 1.4.5 JIT), 2.1 ms (Bun canary JIT), 3.5 ms (bytecode) and 2.9 ms (AOT), or 0.1%–1.7% of each combined value; being a difference of medians it bounds the magnitude rather than reporting a per-sample median. The harness now reports `initializeMs + sessionNewMs`, so a rerun's combined values sit that much lower.

### Bytecode vs AOT attribution

Comparing `bun-canary-jit` → `bun-canary-bytecode` → `bun-canary-aot` bounds how much of the total gain is already available before AOT machine code, but it does **not** isolate source parsing. Three observed build-level differences travel with the compiled arms:

1. **Process shape.** The JIT arms launch `scripts/cli-entry.js`, which spawns a second process (`bun --expose-gc dist/cli.js`); `qwen-bytecode` and `qwen-aot` are single standalone executables, so part of the delta is one fewer spawn and its RSS.
2. **Build configuration.** The compiled arms come from different commands — `bun build --compile --bytecode --format=esm --external @qwen-code/audio-capture` (1,193 modules) versus `bun compile` (1,248 modules) — and neither runs the plain `dist/` tree the JIT arms interpret, so bundling differences are mixed into the delta.
3. **Interactive ICU bypass.** The interactive bytecode and AOT arms run with the experiment-only `icuSmallNeedsProbe` bypass (Checkpoint 2); the JIT arms do not.

Measured P50 shares of the total Bun JIT → AOT latency reduction:

| Scenario                                 | JIT → bytecode → AOT       | Bytecode share | AOT share of remainder |
| ---------------------------------------- | -------------------------- | -------------: | ---------------------: |
| Interactive TTI (warm)                   | 1,196.8 → 664.8 → 283.1 ms |          58.2% |                  57.4% |
| `-p` first request (warm)                | 526.9 → 188.9 → 74.5 ms    |          74.7% |                  60.6% |
| `-p` first request (cold)                | 1,101.3 → 186.2 → 75.9 ms  |          89.3% |                  59.2% |
| Cold ACP `initialize` (empty)            | 1,500.6 → 268.3 → 121.9 ms |          89.4% |                  54.6% |
| Cold ACP `initialize` (fixture)          | 1,518.0 → 314.6 → 130.0 ms |          86.7% |                  58.7% |
| Cold ACP spawn → `session/new` (fixture) | 1,622.6 → 397.5 → 172.5 ms |          84.5% |                  56.6% |

Given the three differences above, read the bytecode share (**58.2%–89.4%**) as an upper bound on what skipping source parsing alone explains, not as a parsing-only measurement; AOT then removes a further **55%–61%** of the remaining time in every scenario.

- **Memory:** Bytecode only trims 7%–14% of readiness RSS (interactive `rssMb`, ACP `initRssMb`) vs Bun JIT (and actually increases binary size to 391.8 MB), whereas AOT drops readiness RSS by **44%–50% vs Bun JIT** (and **50%–54% vs Node**) by eliminating the JIT compiler, bytecode caches, and runtime profiling structures.

---

## Checkpoint 5 — Decision & follow-up plan

**Decision: Resolve the five compatibility blockers and verify the standalone CLI on stable Bun before offering an opt-in AOT preview.**

Concrete follow-up sequence (keeping npm installation and default Node.js unchanged):

1. **Standalone-executable runtime fixes (required before any preview):**
   - Guard `packages/cli/src/startup/icu-check.ts` so Bun (which embeds full ICU) skips the Node `small-icu` subprocess probe.
   - Update `packages/core/src/utils/bundlePaths.ts` so compiled Bun standalone executables (`Bun.isStandaloneExecutable`) anchor sibling asset lookups (`vendor/`, `bundled/`, `locales/`, `opentui-assets/`, `web-shell/`) on `path.dirname(process.execPath)`.
   - Teach `packages/acp-bridge/src/spawnChannel.ts`, `packages/cli/src/serve/acp-standby-controller.ts`, and `packages/cli/src/utils/relaunch.ts` to omit Node/Bun exec flags and `argv[1]` (`/$bunfs/...`) when `process.execPath` is a compiled standalone executable.
   - Resolve JS worker scripts (`glob-search-worker.js`, `fzfWorker.js`, `mod-worker.js`) explicitly for compiled builds (either static entrypoints or disk workers with `--aot-allow-code-from-disk`).
2. **Upstream pin & platform expansion (remaining Checkpoint 5 work):**
   - Pin a stable Bun version and rerun the compatibility and performance checks with `bun compile`. Keep canary binaries out of release pipelines.
   - Repeat the 20-round paired evaluation on **macOS arm64**, verify clean install / upgrade / rollback, and benchmark profile-guided layout (`--aot-record-order` / `--aot-order`) separately against plain AOT.
   - Evaluate whether the **+139 MB (+48.4%)** installed-size tradeoff (426.0 MB vs 287.0 MB) is acceptable for an opt-in standalone artifact.
