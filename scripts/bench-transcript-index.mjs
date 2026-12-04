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

const readerMod = await import(readerUrl);
const scannerMod = await import(scannerUrl);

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
    const buf = Buffer.allocUnsafe(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return undefined;
    const text = buf.subarray(0, n).toString('utf8');
    const nl = text.indexOf('\n');
    const line = (nl >= 0 ? text.slice(0, nl) : text).trim();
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
  const first = await reader.readTurnIndexPage(sessionId, { limit: 200 });
  const all = [...first.turns];
  let cursor = first.turns.length;
  while (cursor < first.totalTurns) {
    const next = await reader.readTurnIndexPage(sessionId, {
      start: cursor,
      snapshot: first.snapshot,
      limit: 200,
    });
    if (next.turns.length === 0) break;
    all.push(...next.turns);
    cursor += next.turns.length;
  }
  return { totalTurns: first.totalTurns, turns: all };
}

async function runArm(reader, sessionId, disableRust, fullParity) {
  readerMod.resetSessionTranscriptIndexCacheForTest();
  if (disableRust) {
    process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX = '1';
    delete process.env.QWEN_TRANSCRIPT_INDEX_MIN_BYTES;
  } else {
    delete process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX;
    process.env.QWEN_TRANSCRIPT_INDEX_MIN_BYTES = '0';
  }

  let helperSpawns = 0;
  scannerMod.setSessionScannerSpawnForTesting((command, args, opts) => {
    if (Array.isArray(args) && args[0] === 'prune-transcript') {
      helperSpawns += 1;
    }
    return realSpawn(command, args, opts);
  });

  try {
    const lag = monitorEventLoopDelay({ resolution: 10 });
    lag.enable();
    const t0 = performance.now();
    const firstTurnPage = await reader.readTurnIndexPage(sessionId);
    const wallMs = performance.now() - t0;
    lag.disable();

    if (disableRust) {
      assert.equal(helperSpawns, 0, 'JS arm must not spawn Rust helper');
    } else {
      assert.ok(
        helperSpawns >= 1,
        'Rust arm must actually execute the Rust prune-transcript track',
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
    const tailPage = await reader.readPage(sessionId, { limit: 20 });
    const earlierPage =
      tailPage.hasMore && tailPage.nextCursor
        ? await reader.readPage(sessionId, {
            limit: 20,
            cursor: tailPage.nextCursor,
          })
        : tailPage;
    const restore = await reader.readRestoreProjection(sessionId, {
      replay: { kind: 'none' },
    });
    const sidecarPath = path.join(
      path.dirname(reader.getSessionFilePath(sessionId)),
      `${sessionId}.prompt-time.json`,
    );
    fs.rmSync(sidecarPath, { force: true });
    const lastPrompt = await reader.getLastUserPromptAt(sessionId, 'active', {
      allowSidecarWrite: true,
    });
    const sidecar = fs.existsSync(sidecarPath)
      ? JSON.parse(fs.readFileSync(sidecarPath, 'utf8'))
      : undefined;

    return {
      wallMs,
      maxLagMs: lag.max / 1e6,
      allTurns,
      tailRecords: tailPage.records,
      headRecords: earlierPage.records,
      restoreRuntime: restore?.runtime,
      lastPrompt,
      sidecarPrefixSha256: sidecar?.prefixSha256,
      sidecarBloom: sidecar?.prefixUuidBloom,
    };
  } finally {
    scannerMod.setSessionScannerSpawnForTesting(undefined);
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

  // Full-corpus warm-up + deep parity verification (all turns, head/tail pages,
  // restore runtime, prompt time, and .prompt-time.json prefixSha256 + bloom).
  const warmJs = await runArm(reader, sessionId, true, true);
  const warmRust = await runArm(reader, sessionId, false, true);
  assert.deepStrictEqual(warmRust.allTurns, warmJs.allTurns);
  assert.deepStrictEqual(warmRust.tailRecords, warmJs.tailRecords);
  assert.deepStrictEqual(warmRust.headRecords, warmJs.headRecords);
  assert.deepStrictEqual(warmRust.restoreRuntime, warmJs.restoreRuntime);
  assert.equal(warmRust.lastPrompt, warmJs.lastPrompt);
  assert.equal(warmRust.sidecarPrefixSha256, warmJs.sidecarPrefixSha256);
  assert.deepStrictEqual(warmRust.sidecarBloom, warmJs.sidecarBloom);

  // Balanced interleaved rounds (equal count of JS->Rust and Rust->JS).
  const jsWalls = [];
  const rustWalls = [];
  const jsLags = [];
  const rustLags = [];
  for (let round = 0; round < opts.rounds; round += 1) {
    const rustFirst = round % 2 === 1;
    const first = await runArm(reader, sessionId, !rustFirst, false);
    const second = await runArm(reader, sessionId, rustFirst, false);
    const jsArm = rustFirst ? second : first;
    const rustArm = rustFirst ? first : second;
    assert.deepStrictEqual(rustArm.turns, jsArm.turns);
    jsWalls.push(jsArm.wallMs);
    rustWalls.push(rustArm.wallMs);
    jsLags.push(jsArm.maxLagMs);
    rustLags.push(rustArm.maxLagMs);
  }

  // Incremental-extend parity on a separate copy (exercises hashDeltaPrefixSha256).
  const incrSid = sessionId;
  const incrAppend =
    JSON.stringify({
      uuid: 'bench-incr-append-u1',
      parentUuid: null,
      sessionId: incrSid,
      timestamp: '2026-12-04T23:59:59.000Z',
      type: 'user',
      provenance: 'real_user',
      cwd: workspaceCwd,
      message: { role: 'user', parts: [{ text: 'incremental parity append' }] },
    }) + '\n';
  const origSnapshot = fs.readFileSync(filePath);
  const incrResults = {};
  for (const arm of ['rust', 'js']) {
    fs.writeFileSync(filePath, origSnapshot);
    readerMod.resetSessionTranscriptIndexCacheForTest();
    if (arm === 'js') {
      process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX = '1';
      delete process.env.QWEN_TRANSCRIPT_INDEX_MIN_BYTES;
    } else {
      delete process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX;
      process.env.QWEN_TRANSCRIPT_INDEX_MIN_BYTES = '0';
    }
    await reader.readTurnIndexPage(incrSid);
    fs.appendFileSync(filePath, incrAppend);
    incrResults[arm] = await readAllTurns(reader, incrSid);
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
    `| ${sizeMB} MB | ${prunedMB} MB (${shrink}x) | ${lineCount} | ${probeMs.toFixed(0)} ms | ${jsMedMs.toFixed(0)} ms | ${rustMedMs.toFixed(0)} ms | ${speedup}x | ${jsMedLag.toFixed(0)} ms | ${rustMedLag.toFixed(0)} ms | 100% |`,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
