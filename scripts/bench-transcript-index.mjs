#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reproducible A/B parity and latency benchmark for SessionTranscriptReader.buildIndex
 * comparing the Rust multi-threaded pruner + background SHA-256 track against the
 * pure JavaScript track (QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1).
 *
 * Usage:
 *   npm run build --workspace=@qwen-code/qwen-code-core
 *   node scripts/bench-transcript-index.mjs --size-mb 64
 *   node scripts/bench-transcript-index.mjs --file ~/.qwen/projects/.../chats/<id>.jsonl [--cwd /path/to/ws]
 */

import assert from 'node:assert/strict';
import { spawn as realSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const coreDistServices = path.join(repoRoot, 'packages/core/dist/src/services');

const readerUrl = pathToFileURL(
  path.join(coreDistServices, 'session-transcript-reader.js'),
).href;
const scannerUrl = pathToFileURL(
  path.join(coreDistServices, 'session-scanner.js'),
).href;
const prefixHashUrl = pathToFileURL(
  path.join(coreDistServices, 'session-transcript-prefix-hash.js'),
).href;

const readerMod = await import(readerUrl);
const scannerMod = await import(scannerUrl);
const prefixHashMod = await import(prefixHashUrl);

const FIRST_RECORD_MAX_BYTES = 4 * 1024 * 1024;
const MAX_PROMPT_TIME_TRANSCRIPT_BYTES = 256 * 1024 * 1024;

function parseArgs(argv) {
  let sizeMb = 32;
  let file;
  let cwd;
  let rounds = 4;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--size-mb' && argv[i + 1]) {
      sizeMb = Math.max(4, Number.parseInt(argv[++i], 10) || 32);
    } else if (arg === '--file' && argv[i + 1]) {
      file = path.resolve(argv[++i]);
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = path.resolve(argv[++i]);
    } else if (arg === '--rounds' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed >= 2) {
        rounds = parsed % 2 === 0 ? parsed : parsed + 1;
      }
    }
  }
  return { sizeMb, file, cwd, rounds };
}

function readFirstRecordCwd(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunks = [];
    const buf = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < FIRST_RECORD_MAX_BYTES) {
      const toRead = Math.min(buf.length, FIRST_RECORD_MAX_BYTES - offset);
      const n = fs.readSync(fd, buf, 0, toRead, offset);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(Buffer.from(slice.subarray(0, nl)));
        break;
      }
      chunks.push(Buffer.from(slice));
      offset += n;
    }
    const line = Buffer.concat(chunks).toString('utf8').trim();
    if (!line) return undefined;
    const parsed = JSON.parse(line);
    return typeof parsed?.cwd === 'string' && parsed.cwd.length > 0
      ? parsed.cwd
      : undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

function generateSyntheticTranscript(filePath, sessionId, cwd, targetMiB) {
  const targetBytes = targetMiB * 1024 * 1024;
  const fd = fs.openSync(filePath, 'w');
  const toolBlob = 'R'.repeat(18 * 1024);
  const proseBlob = 'Assistant reasoning and code output. '.repeat(60);
  let bytes = 0;
  let prev = null;
  let seq = 0;
  let turn = 0;

  try {
    while (bytes < targetBytes) {
      turn += 1;
      const uId = `u-${seq++}`;
      const uLine =
        JSON.stringify({
          uuid: uId,
          parentUuid: prev,
          sessionId,
          timestamp: `2026-12-04T00:${String(Math.floor(turn / 60) % 60).padStart(2, '0')}:${String(turn % 60).padStart(2, '0')}.000Z`,
          type: 'user',
          provenance: 'real_user',
          daemonPromptId: `prompt-${turn}`,
          cwd,
          message: {
            role: 'user',
            parts: [{ text: `Synthetic user prompt #${turn}` }],
          },
        }) + '\n';
      fs.writeSync(fd, uLine);
      bytes += Buffer.byteLength(uLine);
      prev = uId;

      for (let step = 0; step < 6 && bytes < targetBytes; step += 1) {
        const aId = `a-${seq++}`;
        const aLine =
          JSON.stringify({
            uuid: aId,
            parentUuid: prev,
            sessionId,
            timestamp: '2026-12-04T01:00:00.000Z',
            type: 'assistant',
            cwd,
            message: {
              role: 'model',
              parts: [
                { text: proseBlob },
                {
                  functionCall: {
                    id: `call-${seq}`,
                    name: 'run_shell_command',
                    args: { command: `echo ${'x'.repeat(2048)}` },
                  },
                },
              ],
            },
          }) + '\n';
        fs.writeSync(fd, aLine);
        bytes += Buffer.byteLength(aLine);
        prev = aId;

        const trId = `tr-${seq++}`;
        const trLine =
          JSON.stringify({
            uuid: trId,
            parentUuid: prev,
            sessionId,
            timestamp: '2026-12-04T01:00:01.000Z',
            type: 'tool_result',
            cwd,
            toolCallResult: { stdout: toolBlob },
            message: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: `call-${seq - 1}`,
                    name: 'run_shell_command',
                    response: { output: toolBlob },
                  },
                },
              ],
            },
          }) + '\n';
        fs.writeSync(fd, trLine);
        bytes += Buffer.byteLength(trLine);
        prev = trId;

        for (let t = 0; t < 3 && bytes < targetBytes; t += 1) {
          const telId = `tel-${seq++}`;
          const telLine =
            JSON.stringify({
              uuid: telId,
              parentUuid: prev,
              sessionId,
              timestamp: '2026-12-04T01:00:02.000Z',
              type: 'system',
              subtype: 'ui_telemetry',
              cwd,
              systemPayload: {
                uiEvent: {
                  'event.name': 'api_response',
                  prompt_id: `${sessionId}########${turn}`,
                  payload: 'p'.repeat(512),
                },
              },
            }) + '\n';
          fs.writeSync(fd, telLine);
          bytes += Buffer.byteLength(telLine);
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return bytes;
}

async function readAllTurns(reader, sessionId) {
  // Without `start`, readTurnIndexPage returns the tail page and a snapshot token.
  // When totalTurns exceeds one page, page forward from start: 0 against that
  // snapshot so every turn (0..totalTurns-1) is read exactly once.
  const tail = await reader.readTurnIndexPage(sessionId, { limit: 200 });
  if (tail.totalTurns === 0 || tail.start === 0) {
    assert.equal(tail.turns.length, tail.totalTurns);
    return { totalTurns: tail.totalTurns, turns: tail.turns };
  }
  const all = [];
  let cursor = 0;
  while (cursor < tail.totalTurns) {
    const page = await reader.readTurnIndexPage(sessionId, {
      start: cursor,
      snapshot: tail.snapshot,
      limit: 200,
    });
    if (page.turns.length === 0) break;
    all.push(...page.turns);
    cursor += page.turns.length;
  }
  assert.equal(
    all.length,
    tail.totalTurns,
    `readAllTurns expected ${tail.totalTurns} turns, got ${all.length}`,
  );
  const uniqueTurnIds = new Set(all.map((t) => t.turnId));
  assert.equal(
    uniqueTurnIds.size,
    tail.totalTurns,
    `readAllTurns detected duplicate or missing turnIds (${uniqueTurnIds.size}/${tail.totalTurns})`,
  );
  return { totalTurns: tail.totalTurns, turns: all };
}

function installHelperExitCounter() {
  let spawns = 0;
  let cleanExits = 0;
  scannerMod.setSessionScannerSpawnForTesting((command, args, opts) => {
    const child = realSpawn(command, args, opts);
    if (Array.isArray(args) && args[0] === 'prune-transcript') {
      spawns += 1;
      child.once('exit', (code, signal) => {
        if (code === 0 && signal === null) {
          cleanExits += 1;
        }
      });
    }
    return child;
  });
  return {
    getCounts: () => ({ spawns, cleanExits }),
    uninstall: () => scannerMod.setSessionScannerSpawnForTesting(undefined),
  };
}

async function runArm(
  reader,
  sessionId,
  workspaceCwd,
  disableRust,
  fullParity,
) {
  readerMod.resetSessionTranscriptIndexCacheForTest();
  if (disableRust) {
    process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX = '1';
    delete process.env.QWEN_TRANSCRIPT_INDEX_MIN_BYTES;
  } else {
    delete process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX;
    process.env.QWEN_TRANSCRIPT_INDEX_MIN_BYTES = '0';
  }

  const counter = installHelperExitCounter();
  try {
    const lag = monitorEventLoopDelay({ resolution: 10 });
    lag.enable();
    const t0 = performance.now();
    const firstTurnPage = await reader.readTurnIndexPage(sessionId);
    const wallMs = performance.now() - t0;
    lag.disable();

    const { spawns, cleanExits } = counter.getCounts();
    if (disableRust) {
      assert.equal(spawns, 0, 'JS arm must not spawn Rust helper');
    } else {
      assert.ok(
        cleanExits >= 1,
        `Rust arm must complete a clean prune-transcript run (spawns=${spawns}, cleanExits=${cleanExits})`,
      );
    }

    if (!fullParity) {
      return {
        wallMs,
        maxLagMs: lag.max / 1e6,
        totalTurns: firstTurnPage.totalTurns,
        turns: firstTurnPage.turns,
      };
    }

    const allTurns = await readAllTurns(reader, sessionId);
    const tailPage = await reader.readPage(sessionId, {
      direction: 'backward',
      limit: 20,
    });
    const earlierPage =
      tailPage.hasMore && tailPage.nextCursorState
        ? await reader.readPage(sessionId, {
            limit: 20,
            cursor: readerMod.encodeSessionTranscriptCursor(
              tailPage.nextCursorState,
              workspaceCwd,
            ),
          })
        : tailPage;
    assert.ok(
      !tailPage.hasMore || earlierPage !== tailPage,
      'earlier page must be a distinct page from tailPage',
    );
    const headPage = await reader.readPage(sessionId, {
      direction: 'forward',
      limit: 20,
    });
    const restore = await reader.readRestoreProjection(sessionId, {
      replay: { kind: 'none' },
    });
    const sessionFilePath = reader.getSessionFilePath(sessionId);
    const fileSize = fs.statSync(sessionFilePath).size;
    const sidecarPath = path.join(
      path.dirname(sessionFilePath),
      `${sessionId}.prompt-time.json`,
    );
    fs.rmSync(sidecarPath, { force: true });
    const cacheStatsBeforePrompt =
      readerMod.getSessionTranscriptIndexCacheStatsForTest();
    const cacheIncrementalBeforePrompt =
      readerMod.getSessionTranscriptIndexIncrementalStateCountForTest();
    const lastPrompt = await reader.getLastUserPromptAt(sessionId, 'active', {
      allowSidecarWrite: true,
    });
    let sidecar;
    if (fileSize > MAX_PROMPT_TIME_TRANSCRIPT_BYTES) {
      // SessionTranscriptReader intentionally skips prompt-time enrichment above 256 MiB.
      assert.equal(
        lastPrompt,
        undefined,
        'prompt-time lookup must return undefined above 256 MiB',
      );
      assert.equal(
        fs.existsSync(sidecarPath),
        false,
        'prompt-time sidecar must not be written above 256 MiB',
      );
    } else {
      assert.ok(
        fs.existsSync(sidecarPath),
        `prompt-time sidecar must be written at ${sidecarPath}`,
      );
      sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
      const budgetDroppedIncremental =
        cacheStatsBeforePrompt.entries > 0 &&
        cacheIncrementalBeforePrompt === 0;
      if (sidecar.managed === true) {
        assert.equal(
          sidecar.prefixSha256,
          undefined,
          'managed prompt-time sidecar must omit prefixSha256',
        );
      } else if (budgetDroppedIncremental) {
        // When cache admission retained the index without incremental state
        // because adding it would cross the shared/oversized boundary or cap,
        // resolvePromptTimeCold legitimately omits prefixSha256 while still
        // persisting prefixUuidBloom.
        assert.equal(
          sidecar.prefixSha256,
          undefined,
          'prompt-time sidecar must omit prefixSha256 when incremental state was dropped by cache budget',
        );
        assert.ok(
          sidecar.prefixUuidBloom,
          'prompt-time sidecar must still carry prefixUuidBloom when incremental state was dropped by cache budget',
        );
      } else {
        assert.equal(
          sidecar.prefixSha256?.length,
          64,
          'prompt-time sidecar must carry a 64-hex prefixSha256',
        );
      }
    }

    return {
      wallMs,
      maxLagMs: lag.max / 1e6,
      allTurns,
      tailRecords: tailPage.records,
      earlierRecords: earlierPage.records,
      headRecords: headPage.records,
      restoreRuntime: restore?.runtime,
      lastPrompt,
      cacheEntries: cacheStatsBeforePrompt.entries,
      cacheIncrementalCount: cacheIncrementalBeforePrompt,
      sidecar,
    };
  } finally {
    counter.uninstall();
  }
}

const opts = parseArgs(process.argv.slice(2));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-bench-transcript-'));

try {
  const rt = path.join(tmpDir, 'rt');
  fs.mkdirSync(rt, { recursive: true });

  let sessionId;
  let workspaceCwd;
  let reader;
  let filePath;

  if (opts.file) {
    sessionId = path.basename(opts.file, '.jsonl');
    workspaceCwd = opts.cwd ?? readFirstRecordCwd(opts.file) ?? process.cwd();
    reader = new readerMod.SessionTranscriptReader(workspaceCwd, undefined, rt);
    filePath = reader.getSessionFilePath(sessionId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // Copy to a frozen snapshot so active, archived, and concurrently-appended
    // transcripts benchmark reproducibly without snapshot drift.
    fs.copyFileSync(opts.file, filePath);
  } else {
    workspaceCwd = path.join(tmpDir, 'ws');
    fs.mkdirSync(workspaceCwd, { recursive: true });
    sessionId = '11111111-2222-4333-8444-555555555555';
    reader = new readerMod.SessionTranscriptReader(workspaceCwd, undefined, rt);
    filePath = reader.getSessionFilePath(sessionId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    generateSyntheticTranscript(filePath, sessionId, workspaceCwd, opts.sizeMb);
  }

  const size = fs.statSync(filePath).size;
  let prunedBytes = 0;
  let lineCount = 0;
  const tProbe = performance.now();
  const meta = await scannerMod.forEachPrunedTranscriptLine(
    filePath,
    { startOffset: 0, endOffset: size, maxLineBytes: 32 * 1024 * 1024 },
    (text) => {
      lineCount += 1;
      prunedBytes += Buffer.byteLength(text, 'utf8');
    },
  );
  const probeMs = performance.now() - tProbe;
  assert.ok(
    meta && meta.bytesRead === size,
    'Rust helper probe must read full file',
  );

  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
  };

  // Full-corpus warm-up + deep parity verification (all turns, backward tail +
  // earlier page, restore runtime, prompt time, and .prompt-time.json digest).
  const warmJs = await runArm(reader, sessionId, workspaceCwd, true, true);
  const warmRust = await runArm(reader, sessionId, workspaceCwd, false, true);
  assert.deepStrictEqual(warmRust.allTurns, warmJs.allTurns);
  assert.deepStrictEqual(warmRust.tailRecords, warmJs.tailRecords);
  assert.deepStrictEqual(warmRust.earlierRecords, warmJs.earlierRecords);
  assert.deepStrictEqual(warmRust.headRecords, warmJs.headRecords);
  assert.deepStrictEqual(warmRust.restoreRuntime, warmJs.restoreRuntime);
  assert.equal(warmRust.lastPrompt, warmJs.lastPrompt);
  assert.equal(warmRust.cacheEntries, warmJs.cacheEntries);
  assert.equal(warmRust.cacheIncrementalCount, warmJs.cacheIncrementalCount);
  assert.deepStrictEqual(warmRust.sidecar, warmJs.sidecar);

  // Balanced interleaved rounds (equal count of JS->Rust and Rust->JS).
  const jsWalls = [];
  const rustWalls = [];
  const jsLags = [];
  const rustLags = [];
  for (let round = 0; round < opts.rounds; round += 1) {
    const rustFirst = round % 2 === 1;
    const first = await runArm(
      reader,
      sessionId,
      workspaceCwd,
      !rustFirst,
      false,
    );
    const second = await runArm(
      reader,
      sessionId,
      workspaceCwd,
      rustFirst,
      false,
    );
    const jsArm = rustFirst ? second : first;
    const rustArm = rustFirst ? first : second;
    assert.deepStrictEqual(rustArm.turns, jsArm.turns);
    jsWalls.push(jsArm.wallMs);
    rustWalls.push(rustArm.wallMs);
    jsLags.push(jsArm.maxLagMs);
    rustLags.push(rustArm.maxLagMs);
  }

  // Incremental-extend parity on a newline-terminated base snapshot, chaining
  // onto the existing leaf so all prior turns stay on the active branch.
  const origSnapshot = fs.readFileSync(filePath);
  const baseSnapshot =
    origSnapshot.length > 0 && origSnapshot[origSnapshot.length - 1] !== 0x0a
      ? Buffer.concat([origSnapshot, Buffer.from('\n')])
      : origSnapshot;
  const leafParentUuid = warmJs.tailRecords.at(-1)?.uuid ?? null;
  const incrAppend =
    JSON.stringify({
      uuid: 'bench-incr-append-u1',
      parentUuid: leafParentUuid,
      sessionId,
      timestamp: '2026-12-04T23:59:59.000Z',
      type: 'user',
      provenance: 'real_user',
      cwd: workspaceCwd,
      message: {
        role: 'user',
        parts: [{ text: 'incremental parity append' }],
      },
    }) + '\n';
  const incrResults = {};
  const incrEvents = {};
  for (const arm of ['rust', 'js']) {
    fs.writeFileSync(filePath, baseSnapshot);
    readerMod.resetSessionTranscriptIndexCacheForTest();
    if (arm === 'js') {
      process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX = '1';
      delete process.env.QWEN_TRANSCRIPT_INDEX_MIN_BYTES;
    } else {
      delete process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX;
      process.env.QWEN_TRANSCRIPT_INDEX_MIN_BYTES = '0';
    }
    const buildEvents = [];
    readerMod.setSessionTranscriptIndexBuildModeHookForTest((e) => {
      buildEvents.push(e);
    });
    const counter = installHelperExitCounter();
    try {
      const baseTurns = await readAllTurns(reader, sessionId);
      const baseIncrementalCount =
        readerMod.getSessionTranscriptIndexIncrementalStateCountForTest();
      // Deterministically await the background SHA-256 worker (outside the timed
      // region) so any delay in worker startup never races with the append below.
      await prefixHashMod.waitForBackgroundPrefixSha256ForTest();
      const afterBase = counter.getCounts();
      const baseEventsCount = buildEvents.length;
      fs.appendFileSync(filePath, incrAppend);
      const extendedTurns = await readAllTurns(reader, sessionId);
      const afterIncr = counter.getCounts();
      const incrEvent = buildEvents[baseEventsCount];
      assert.ok(incrEvent, `${arm} incremental read must record a build event`);
      incrEvents[arm] = {
        ...incrEvent,
        baseIncrementalCount,
      };
      incrResults[arm] = extendedTurns;

      assert.equal(
        extendedTurns.totalTurns,
        baseTurns.totalTurns + 1,
        `${arm} incremental append must preserve all ${baseTurns.totalTurns} prior turns plus 1`,
      );
      assert.deepStrictEqual(
        extendedTurns.turns.slice(0, baseTurns.turns.length),
        baseTurns.turns,
        `${arm} incremental append must retain original turn sequence intact`,
      );
      assert.equal(
        extendedTurns.turns.at(-1)?.turnId,
        'bench-incr-append-u1',
        `${arm} appended turn must appear at the tail`,
      );

      if (arm === 'rust') {
        assert.ok(
          afterIncr.cleanExits > afterBase.cleanExits,
          'incremental Rust extend must complete a clean prune-transcript run',
        );
      } else {
        assert.equal(afterIncr.spawns, 0, 'JS incremental arm must not spawn');
      }
    } finally {
      readerMod.setSessionTranscriptIndexBuildModeHookForTest(undefined);
      counter.uninstall();
    }
  }
  assert.equal(
    incrEvents.rust.baseIncrementalCount,
    incrEvents.js.baseIncrementalCount,
    `incremental cache admission mismatch: rust=${incrEvents.rust.baseIncrementalCount} js=${incrEvents.js.baseIncrementalCount}`,
  );
  assert.equal(
    incrEvents.rust.mode,
    incrEvents.js.mode,
    `incremental build mode mismatch: rust=${incrEvents.rust.mode} js=${incrEvents.js.mode}`,
  );
  assert.equal(
    incrEvents.rust.startOffset,
    incrEvents.js.startOffset,
    `incremental startOffset mismatch: rust=${incrEvents.rust.startOffset} js=${incrEvents.js.startOffset}`,
  );
  let incrementalStatus;
  if (
    incrEvents.rust.mode === 'incremental' &&
    incrEvents.js.mode === 'incremental'
  ) {
    assert.equal(
      incrEvents.rust.startOffset,
      baseSnapshot.length,
      'incremental Rust scan must start at exact baseSnapshot.length',
    );
    assert.equal(
      incrEvents.js.startOffset,
      baseSnapshot.length,
      'incremental JS scan must start at exact baseSnapshot.length',
    );
    incrementalStatus = '100%';
  } else {
    // Only allow a non-incremental result when cache admission genuinely
    // dropped incremental continuation state on both arms (because the index
    // or index+incremental exceeded cache budget); if the base build retained
    // incremental state, a full rebuild indicates cache expiration or a
    // missing/failed digest and must fail loudly.
    assert.ok(
      incrEvents.rust.baseIncrementalCount === 0 &&
        incrEvents.js.baseIncrementalCount === 0,
      `expected incremental extend from offset ${baseSnapshot.length} (base retained incremental state: rust=${incrEvents.rust.baseIncrementalCount} js=${incrEvents.js.baseIncrementalCount}), got rust=${incrEvents.rust.mode}@${incrEvents.rust.startOffset} js=${incrEvents.js.mode}@${incrEvents.js.startOffset}`,
    );
    incrementalStatus = '100% (incr: skipped-oversized)';
  }
  assert.deepStrictEqual(incrResults.rust, incrResults.js);

  const jsMedMs = median(jsWalls);
  const rustMedMs = median(rustWalls);
  const jsMedLag = median(jsLags);
  const rustMedLag = median(rustLags);

  const sizeMB = (size / 1024 / 1024).toFixed(2);
  const prunedMB = (prunedBytes / 1024 / 1024).toFixed(2);
  const shrink = (size / Math.max(1, prunedBytes)).toFixed(1);
  const speedup = (jsMedMs / rustMedMs).toFixed(2);

  console.log(
    `| Size | Pruned (Ratio) | Lines | Rust Stream | JS Median (${opts.rounds}x interleaved) | Rust Median (${opts.rounds}x interleaved) | Speedup | JS Max Lag | Rust Max Lag | Parity |`,
  );
  console.log(
    '| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |',
  );
  console.log(
    `| ${sizeMB} MB | ${prunedMB} MB (${shrink}x) | ${lineCount} | ${probeMs.toFixed(0)} ms | ${jsMedMs.toFixed(0)} ms | ${rustMedMs.toFixed(0)} ms | ${speedup}x | ${jsMedLag.toFixed(0)} ms | ${rustMedLag.toFixed(0)} ms | ${incrementalStatus} |`,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
