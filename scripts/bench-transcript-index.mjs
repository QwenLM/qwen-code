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
 *   node scripts/bench-transcript-index.mjs --file ~/.qwen/projects/.../chats/<id>.jsonl --cwd /path/to/ws
 */

import assert from 'node:assert/strict';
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
  let runtimeBaseDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--size-mb' && argv[i + 1]) {
      sizeMb = Math.max(4, Number.parseInt(argv[++i], 10) || 32);
    } else if (arg === '--file' && argv[i + 1]) {
      file = path.resolve(argv[++i]);
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = path.resolve(argv[++i]);
    } else if (arg === '--runtime-base-dir' && argv[i + 1]) {
      runtimeBaseDir = path.resolve(argv[++i]);
    }
  }
  return { sizeMb, file, cwd, runtimeBaseDir };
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

async function runArm(reader, sessionId, disableRust) {
  readerMod.resetSessionTranscriptIndexCacheForTest();
  if (disableRust) {
    process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX = '1';
  } else {
    delete process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX;
  }
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  const t0 = performance.now();
  const turnIndex = await reader.readTurnIndexPage(sessionId);
  const wallMs = performance.now() - t0;
  lag.disable();
  const page = await reader.readPage(sessionId, { limit: 20 });
  const lastPrompt = await reader.getLastUserPromptAt(sessionId, 'active', {
    allowSidecarWrite: false,
  });
  return {
    wallMs,
    maxLagMs: lag.max / 1e6,
    turnIndex,
    page,
    lastPrompt,
  };
}

const opts = parseArgs(process.argv.slice(2));
let tmpDir;

try {
  let reader;
  let sessionId;
  let filePath;

  if (opts.file) {
    filePath = opts.file;
    sessionId = path.basename(filePath, '.jsonl');
    const inferredBase =
      opts.runtimeBaseDir ??
      path.resolve(path.dirname(filePath), '..', '..', '..');
    const workspaceCwd = opts.cwd ?? process.cwd();
    reader = new readerMod.SessionTranscriptReader(
      workspaceCwd,
      undefined,
      inferredBase,
    );
    assert.equal(
      path.resolve(reader.getSessionFilePath(sessionId)),
      path.resolve(filePath),
      'Pass --cwd and --runtime-base-dir matching the transcript path',
    );
  } else {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-bench-transcript-'));
    const ws = path.join(tmpDir, 'ws');
    const rt = path.join(tmpDir, 'rt');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(rt, { recursive: true });
    sessionId = '11111111-2222-4333-8444-555555555555';
    reader = new readerMod.SessionTranscriptReader(ws, undefined, rt);
    filePath = reader.getSessionFilePath(sessionId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    generateSyntheticTranscript(filePath, sessionId, ws, opts.sizeMb);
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
      prunedBytes += text.length;
    },
  );
  const probeMs = performance.now() - tProbe;
  assert.ok(meta && meta.bytesRead === size, 'Rust helper must be active');

  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
  };

  // Warm up both arms once before timed measurements, then alternate arm order
  // across 3 interleaved rounds to eliminate warm-up order bias.
  const warmJs = await runArm(reader, sessionId, true);
  const warmRust = await runArm(reader, sessionId, false);
  assert.deepStrictEqual(warmRust.turnIndex, warmJs.turnIndex);
  assert.deepStrictEqual(warmRust.page, warmJs.page);
  assert.equal(warmRust.lastPrompt, warmJs.lastPrompt);

  const jsWalls = [];
  const rustWalls = [];
  const jsLags = [];
  const rustLags = [];
  for (let round = 0; round < 3; round += 1) {
    const rustFirst = round % 2 === 1;
    const first = await runArm(reader, sessionId, !rustFirst);
    const second = await runArm(reader, sessionId, rustFirst);
    const jsArm = rustFirst ? second : first;
    const rustArm = rustFirst ? first : second;
    assert.deepStrictEqual(rustArm.turnIndex, jsArm.turnIndex);
    assert.deepStrictEqual(rustArm.page, jsArm.page);
    assert.equal(rustArm.lastPrompt, jsArm.lastPrompt);
    jsWalls.push(jsArm.wallMs);
    rustWalls.push(rustArm.wallMs);
    jsLags.push(jsArm.maxLagMs);
    rustLags.push(rustArm.maxLagMs);
  }

  const jsMedMs = median(jsWalls);
  const rustMedMs = median(rustWalls);
  const jsMedLag = median(jsLags);
  const rustMedLag = median(rustLags);

  const sizeMB = (size / 1024 / 1024).toFixed(2);
  const prunedMB = (prunedBytes / 1024 / 1024).toFixed(2);
  const shrink = (size / Math.max(1, prunedBytes)).toFixed(1);
  const speedup = (jsMedMs / rustMedMs).toFixed(2);

  console.log(
    '| Size | Pruned (Ratio) | Lines | Rust Stream | JS Median (3x interleaved) | Rust Median (3x interleaved) | Speedup | JS Max Lag | Rust Max Lag | Parity |',
  );
  console.log(
    '| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |',
  );
  console.log(
    `| ${sizeMB} MB | ${prunedMB} MB (${shrink}x) | ${lineCount} | ${probeMs.toFixed(0)} ms | ${jsMedMs.toFixed(0)} ms | ${rustMedMs.toFixed(0)} ms | ${speedup}x | ${jsMedLag.toFixed(0)} ms | ${rustMedLag.toFixed(0)} ms | 100% |`,
  );
} finally {
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
