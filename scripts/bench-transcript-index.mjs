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
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const coreDistSrc =
  process.env['QWEN_BENCH_CORE_DIST_SRC'] ??
  path.join(repoRoot, 'packages/core/dist/src');
const coreDistServices = path.join(coreDistSrc, 'services');

const readerUrl = pathToFileURL(
  path.join(coreDistServices, 'session-transcript-reader.js'),
).href;
const scannerUrl = pathToFileURL(
  path.join(coreDistServices, 'session-scanner.js'),
).href;
const prefixHashUrl = pathToFileURL(
  path.join(coreDistServices, 'session-transcript-prefix-hash.js'),
).href;
const sidecarUrl = pathToFileURL(
  path.join(coreDistServices, 'session-prompt-time-sidecar.js'),
).href;

const readerMod = await import(readerUrl);
const scannerMod = await import(scannerUrl);
const prefixHashMod = await import(prefixHashUrl);
const sidecarMod = await import(sidecarUrl);

const FIRST_RECORD_MAX_BYTES = 4 * 1024 * 1024;
const MAX_PROMPT_TIME_TRANSCRIPT_BYTES = 256 * 1024 * 1024;
const MANAGED_HEADER_SUBTYPE = 'managed_session_header_v1';

function parseArgs(argv) {
  let sizeMb = 32;
  let file;
  let cwd;
  let runtimeDir;
  let rounds = 4;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--size-mb' && argv[i + 1]) {
      sizeMb = Math.max(4, Number.parseInt(argv[++i], 10) || 32);
    } else if (arg === '--file' && argv[i + 1]) {
      file = path.resolve(argv[++i]);
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = path.resolve(argv[++i]);
    } else if (arg === '--runtime-dir' && argv[i + 1]) {
      runtimeDir = path.resolve(argv[++i]);
    } else if (arg === '--rounds' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed >= 2) {
        rounds = parsed % 2 === 0 ? parsed : parsed + 1;
      }
    }
  }
  return { sizeMb, file, cwd, runtimeDir, rounds };
}

const MANAGED_HEADER_BYTES = Buffer.from(MANAGED_HEADER_SUBTYPE, 'utf8');

function isManagedTranscriptFile(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const chunkSize = 64 * 1024;
    const overlap = MANAGED_HEADER_BYTES.length - 1;
    const buf = Buffer.allocUnsafe(chunkSize + overlap);
    let fileOffset = 0;
    let carryLen = 0;
    while (fileOffset < fileSize) {
      const toRead = Math.min(chunkSize, fileSize - fileOffset);
      const n = fs.readSync(fd, buf, carryLen, toRead, fileOffset);
      if (n <= 0) break;
      const validLen = carryLen + n;
      const view = buf.subarray(0, validLen);
      let searchFrom = 0;
      while (searchFrom < validLen) {
        const hit = view.indexOf(MANAGED_HEADER_BYTES, searchFrom);
        if (hit < 0) break;
        const absHit = fileOffset - carryLen + hit;
        // Extract the full line containing absHit and parse JSON to confirm top-level subtype.
        let lineStart = absHit;
        while (lineStart > 0) {
          const back = Math.min(4096, lineStart);
          const probe = Buffer.allocUnsafe(back);
          const r = fs.readSync(fd, probe, 0, back, lineStart - back);
          if (r <= 0) break;
          const nl = probe.subarray(0, r).lastIndexOf(0x0a);
          if (nl >= 0) {
            lineStart = lineStart - back + nl + 1;
            break;
          }
          lineStart -= r;
        }
        const chunks = [];
        let cursor = lineStart;
        const lineBuf = Buffer.allocUnsafe(64 * 1024);
        while (
          cursor < fileSize &&
          cursor - lineStart < FIRST_RECORD_MAX_BYTES
        ) {
          const r = fs.readSync(
            fd,
            lineBuf,
            0,
            Math.min(lineBuf.length, fileSize - cursor),
            cursor,
          );
          if (r <= 0) break;
          const slice = lineBuf.subarray(0, r);
          const nl = slice.indexOf(0x0a);
          if (nl >= 0) {
            chunks.push(Buffer.from(slice.subarray(0, nl)));
            break;
          }
          chunks.push(Buffer.from(slice));
          cursor += r;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (parsed?.subtype === MANAGED_HEADER_SUBTYPE) return true;
        } catch {
          // Ignore malformed lines; keep scanning.
        }
        searchFrom = hit + MANAGED_HEADER_BYTES.length;
      }
      fileOffset += n;
      if (overlap > 0 && validLen >= overlap) {
        buf.copy(buf, 0, validLen - overlap, validLen);
        carryLen = overlap;
      } else {
        carryLen = 0;
      }
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

function findManagedSourceResourceDir(sourceFilePath, sessionId, runtimeDir) {
  if (runtimeDir) {
    const candidate = path.join(runtimeDir, 'resources', sessionId);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  let dir = path.dirname(sourceFilePath);
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(dir, 'resources', sessionId);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function copyDirPrivate(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(destDir, 0o700);
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirPrivate(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function restoreManagedResources(runtimeBaseDir, sessionId, backupDir) {
  const resourcesRoot = path.join(runtimeBaseDir, 'resources');
  const sessionDest = path.join(resourcesRoot, sessionId);
  fs.rmSync(sessionDest, { recursive: true, force: true });
  if (backupDir) {
    fs.mkdirSync(resourcesRoot, { recursive: true, mode: 0o700 });
    fs.chmodSync(resourcesRoot, 0o700);
    copyDirPrivate(backupDir, sessionDest);
  }
}

let managedModsPromise;
async function loadManagedMods() {
  if (!managedModsPromise) {
    managedModsPromise = Promise.all([
      import(
        pathToFileURL(path.join(coreDistSrc, 'utils/sessionStorageUtils.js'))
          .href
      ),
      import(
        pathToFileURL(
          path.join(
            coreDistSrc,
            'managed-runtime/local-jsonl-managed-session-journal-store.js',
          ),
        ).href
      ),
      import(
        pathToFileURL(
          path.join(
            coreDistSrc,
            'managed-runtime/managed-session-authority.js',
          ),
        ).href
      ),
      import(
        pathToFileURL(
          path.join(
            coreDistSrc,
            'managed-runtime/managed-session-resources.js',
          ),
        ).href
      ),
      import(
        pathToFileURL(
          path.join(
            coreDistSrc,
            'managed-runtime/managed-session-message-projection.js',
          ),
        ).href
      ),
    ]);
  }
  return managedModsPromise;
}

async function resolveManagedCommittedPrefixBytes({
  runtimeBaseDir,
  workspaceCwd,
  sessionId,
  transcriptPath,
}) {
  const [storageUtilsMod, , authorityMod] = await loadManagedMods();
  const sessionKey = storageUtilsMod.localManagedSessionKey(
    workspaceCwd,
    sessionId,
  );
  const scan = await authorityMod.readManagedSessionLog({
    transcriptPath,
    runtimeBaseDir,
    sessionKey,
  });
  if (scan.uncommitted === 0) return undefined;
  const retain = Math.max(scan.committedBytes, scan.headerBytes);
  assert.ok(
    retain > 0,
    'Managed session with uncommitted tail must have a committed prefix to retain',
  );
  return retain;
}

async function appendManagedUserTurn({
  runtimeBaseDir,
  workspaceCwd,
  sessionId,
  transcriptPath,
  record,
}) {
  const [
    storageUtilsMod,
    journalStoreMod,
    authorityMod,
    resourcesMod,
    projectionMod,
  ] = await loadManagedMods();
  const sessionKey = storageUtilsMod.localManagedSessionKey(
    workspaceCwd,
    sessionId,
  );
  const store = resourcesMod.LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const lease = await authorityMod.LocalManagedSessionAuthority.acquireWriter({
    runtimeBaseDir,
    sessionId,
    transcriptPath,
  });
  try {
    const authority = await authorityMod.LocalManagedSessionAuthority.open({
      journal: journalStoreMod.LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: workspaceCwd,
      version: 'bench',
      resources: store,
    });
    const projection = new projectionMod.ManagedSessionMessageProjection(
      authority,
      store,
    );
    const contentDigest = createHash('sha256')
      .update(JSON.stringify(record))
      .digest('hex');
    await projection.commit(
      {
        operation: 'commitMessage',
        commandId: record.uuid,
        sessionKey,
        contentDigest,
      },
      { record },
      { class: 'trusted_entry' },
    );
  } finally {
    await lease.release();
  }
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
    if (tailPage.hasMore) {
      assert.ok(
        earlierPage.records.length > 0,
        'earlier page must return records when tailPage.hasMore is true',
      );
      assert.notDeepStrictEqual(
        earlierPage.records.map((r) => r.uuid),
        tailPage.records.map((r) => r.uuid),
        'earlier page must return distinct records from tailPage',
      );
    }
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
    const cacheAdmissionBeforePrompt =
      prefixHashMod.getLastSessionTranscriptIndexCacheAdmissionForTest();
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
        cacheAdmissionBeforePrompt?.reason === 'budget_dropped_incremental';
      const expectsBloom =
        cacheAdmissionBeforePrompt === undefined ||
        cacheAdmissionBeforePrompt.distinctUuids <=
          sidecarMod.PROMPT_UUID_BLOOM_MAX_ITEMS;
      if (sidecar.managed === true) {
        assert.equal(
          sidecar.prefixSha256,
          undefined,
          'managed prompt-time sidecar must omit prefixSha256',
        );
        assert.equal(
          sidecar.prefixUuidBloom,
          undefined,
          'managed prompt-time sidecar must omit prefixUuidBloom',
        );
      } else {
        if (budgetDroppedIncremental) {
          // When cache admission retained the index without incremental state
          // because adding it would cross the shared/oversized boundary or cap,
          // resolvePromptTimeCold legitimately omits prefixSha256.
          assert.equal(
            sidecar.prefixSha256,
            undefined,
            'prompt-time sidecar must omit prefixSha256 when incremental state was dropped by cache budget',
          );
        } else {
          assert.equal(
            sidecar.prefixSha256?.length,
            64,
            'prompt-time sidecar must carry a 64-hex prefixSha256',
          );
        }
        if (expectsBloom) {
          assert.ok(
            sidecar.prefixUuidBloom,
            'prompt-time sidecar must carry prefixUuidBloom within PROMPT_UUID_BLOOM_MAX_ITEMS',
          );
        } else {
          assert.equal(
            sidecar.prefixUuidBloom,
            undefined,
            'prompt-time sidecar must omit prefixUuidBloom above PROMPT_UUID_BLOOM_MAX_ITEMS',
          );
        }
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
      cacheAdmission: cacheAdmissionBeforePrompt,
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
  let managedResourceBackup;

  // Disable the cross-process persisted disk index cache so the JS and Rust
  // benchmark arms each perform an independent cold scanner run.
  process.env.QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE = '1';
  // This benchmark compares index construction. Native record selection would
  // serve restore/page reads without building an index, and only in the arm
  // that leaves the transcript-index kill switch unset, so pin it off in both.
  process.env.QWEN_DISABLE_RUST_TRANSCRIPT_SELECT = '1';

  if (opts.file) {
    sessionId = path.basename(opts.file, '.jsonl');
    workspaceCwd = opts.cwd ?? readFirstRecordCwd(opts.file) ?? process.cwd();
    reader = new readerMod.SessionTranscriptReader(
      workspaceCwd,
      undefined,
      rt,
      { allowPersistedIndexCache: false },
    );
    filePath = reader.getSessionFilePath(sessionId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // Copy to a frozen snapshot so active, archived, and concurrently-appended
    // transcripts benchmark reproducibly without snapshot drift.
    fs.copyFileSync(opts.file, filePath);
  } else {
    workspaceCwd = path.join(tmpDir, 'ws');
    fs.mkdirSync(workspaceCwd, { recursive: true });
    sessionId = '11111111-2222-4333-8444-555555555555';
    reader = new readerMod.SessionTranscriptReader(
      workspaceCwd,
      undefined,
      rt,
      { allowPersistedIndexCache: false },
    );
    filePath = reader.getSessionFilePath(sessionId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    generateSyntheticTranscript(filePath, sessionId, workspaceCwd, opts.sizeMb);
  }
  const isManaged = isManagedTranscriptFile(filePath);
  if (isManaged && opts.file) {
    const srcResourceDir = findManagedSourceResourceDir(
      opts.file,
      sessionId,
      opts.runtimeDir,
    );
    if (srcResourceDir) {
      managedResourceBackup = path.join(tmpDir, 'managed-resources-base');
      copyDirPrivate(srcResourceDir, managedResourceBackup);
      restoreManagedResources(rt, sessionId, managedResourceBackup);
    }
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
  if (!opts.file) {
    assert.ok(
      warmJs.allTurns.totalTurns > 0,
      'synthetic --size-mb workload must produce at least one turn',
    );
  }
  assert.deepStrictEqual(warmRust.tailRecords, warmJs.tailRecords);
  assert.deepStrictEqual(warmRust.earlierRecords, warmJs.earlierRecords);
  assert.deepStrictEqual(warmRust.headRecords, warmJs.headRecords);
  assert.deepStrictEqual(warmRust.restoreRuntime, warmJs.restoreRuntime);
  assert.equal(warmRust.lastPrompt, warmJs.lastPrompt);
  assert.equal(warmRust.cacheEntries, warmJs.cacheEntries);
  assert.deepStrictEqual(warmRust.cacheAdmission, warmJs.cacheAdmission);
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
  // For Managed sessions copied mid-write (containing an uncommitted tail),
  // trim the temporary base copy to the last committed boundary first so the
  // Managed writer can validly append on both arms.
  const origSnapshot = fs.readFileSync(filePath);
  let committedSnapshot = origSnapshot;
  if (isManaged) {
    const retainBytes = await resolveManagedCommittedPrefixBytes({
      runtimeBaseDir: rt,
      workspaceCwd,
      sessionId,
      transcriptPath: filePath,
    });
    if (retainBytes !== undefined && retainBytes < origSnapshot.length) {
      committedSnapshot = origSnapshot.subarray(0, retainBytes);
    }
  }
  const baseSnapshot =
    committedSnapshot.length > 0 &&
    committedSnapshot[committedSnapshot.length - 1] !== 0x0a
      ? Buffer.concat([committedSnapshot, Buffer.from('\n')])
      : committedSnapshot;
  const leafParentUuid = warmJs.tailRecords.at(-1)?.uuid ?? null;
  const incrRecord = {
    uuid: 'bench-incr-append-u1',
    parentUuid: leafParentUuid,
    sessionId,
    timestamp: '2026-12-04T23:59:59.000Z',
    type: 'user',
    provenance: 'real_user',
    cwd: workspaceCwd,
    version: 'bench',
    message: {
      role: 'user',
      parts: [{ text: 'incremental parity append' }],
    },
  };
  const incrAppend = JSON.stringify(incrRecord) + '\n';
  const incrResults = {};
  const incrEvents = {};
  const incrWallMs = {};
  for (const arm of ['rust', 'js']) {
    fs.writeFileSync(filePath, baseSnapshot);
    if (isManaged) {
      restoreManagedResources(rt, sessionId, managedResourceBackup);
    }
    readerMod.resetSessionTranscriptIndexCacheForTest();
    if (arm === 'js') {
      process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX = '1';
      delete process.env.QWEN_TRANSCRIPT_INDEX_MIN_BYTES;
    } else {
      delete process.env.QWEN_DISABLE_RUST_TRANSCRIPT_INDEX;
      process.env.QWEN_TRANSCRIPT_INDEX_MIN_BYTES = '0';
    }
    const buildEvents = [];
    const projectionEvents = [];
    readerMod.setSessionTranscriptIndexBuildModeHookForTest((e) => {
      buildEvents.push(e);
    });
    readerMod.setSessionTranscriptTurnProjectionModeHookForTest((e) => {
      projectionEvents.push(e);
    });
    const counter = installHelperExitCounter();
    try {
      const baseTurns = await readAllTurns(reader, sessionId);
      const baseAdmission =
        prefixHashMod.getLastSessionTranscriptIndexCacheAdmissionForTest();
      const afterBase = counter.getCounts();
      const baseEventsCount = buildEvents.length;
      if (isManaged) {
        await appendManagedUserTurn({
          runtimeBaseDir: rt,
          workspaceCwd,
          sessionId,
          transcriptPath: filePath,
          record: incrRecord,
        });
      } else {
        fs.appendFileSync(filePath, incrAppend);
      }
      const extendedTurns = await readAllTurns(reader, sessionId);
      const afterIncr = counter.getCounts();
      const incrEvent = buildEvents[baseEventsCount];
      assert.ok(incrEvent, `${arm} incremental read must record a build event`);
      incrEvents[arm] = {
        ...incrEvent,
        baseAdmissionReason: baseAdmission?.reason,
        compactCold: projectionEvents[0]?.mode === 'compact_cold',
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

      // Warmed 5-sample median incremental append->page latency (includes helper
      // spawn on Rust and 200-turn tail page projection on both arms; non-managed
      // only because managed appends mutate SQLite resources).
      if (!isManaged && incrEvent.mode === 'incremental') {
        const samples = [];
        let prevTurnId = 'bench-incr-append-u1';
        for (let r = 0; r < 5; r += 1) {
          const nextId = `bench-incr-sample-${r + 1}`;
          const sampleRec = {
            ...incrRecord,
            uuid: nextId,
            parentUuid: prevTurnId,
          };
          prevTurnId = nextId;
          fs.appendFileSync(filePath, `${JSON.stringify(sampleRec)}\n`);
          const t0 = performance.now();
          await reader.readTurnIndexPage(sessionId, { limit: 200 });
          samples.push(performance.now() - t0);
        }
        incrWallMs[arm] = median(samples);
      }
      if (process.env['QWEN_BENCH_TRACE_READER'] === '1') {
        console.error(
          `[trace incremental ${arm}] builds=${JSON.stringify(buildEvents)} projections=${JSON.stringify(projectionEvents)}`,
        );
      }
    } finally {
      readerMod.setSessionTranscriptIndexBuildModeHookForTest(undefined);
      readerMod.setSessionTranscriptTurnProjectionModeHookForTest(undefined);
      counter.uninstall();
    }
  }
  const isBudgetRejection = (reason) =>
    reason === 'budget_dropped_incremental' ||
    reason === 'budget_rejected_index';
  // A compact-cold Rust base has no dense `.v4` admission record. When the JS
  // dense arm budget-drops its incremental state, the Rust compact arm may
  // either still extend incrementally from the exact base prefix or fall back
  // to a full rebuild; both are valid oversized-tier outcomes, not silent skips.
  const rustCompactCold =
    incrEvents.rust.compactCold &&
    incrEvents.rust.baseAdmissionReason === undefined;
  const jsBudget = isBudgetRejection(incrEvents.js.baseAdmissionReason);
  const rustCompactIncrementalJsBudget =
    rustCompactCold &&
    jsBudget &&
    incrEvents.rust.mode === 'incremental' &&
    incrEvents.rust.startOffset === baseSnapshot.length &&
    incrEvents.js.mode === 'full' &&
    incrEvents.js.startOffset === 0;
  const rustCompactFullJsBudget =
    rustCompactCold &&
    jsBudget &&
    incrEvents.rust.mode === 'full' &&
    incrEvents.rust.startOffset === 0 &&
    incrEvents.js.mode === 'full' &&
    incrEvents.js.startOffset === 0;
  const admissionMatches =
    incrEvents.rust.baseAdmissionReason === incrEvents.js.baseAdmissionReason ||
    (rustCompactCold && incrEvents.js.baseAdmissionReason === 'admitted') ||
    rustCompactIncrementalJsBudget ||
    rustCompactFullJsBudget;
  assert.ok(
    admissionMatches,
    `incremental cache admission mismatch: rust=${incrEvents.rust.baseAdmissionReason} js=${incrEvents.js.baseAdmissionReason}`,
  );
  assert.ok(
    incrEvents.rust.mode === incrEvents.js.mode ||
      rustCompactIncrementalJsBudget ||
      rustCompactFullJsBudget,
    `incremental build mode mismatch: rust=${incrEvents.rust.mode} js=${incrEvents.js.mode}`,
  );
  assert.ok(
    incrEvents.rust.startOffset === incrEvents.js.startOffset ||
      rustCompactIncrementalJsBudget ||
      rustCompactFullJsBudget,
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
  } else if (rustCompactIncrementalJsBudget) {
    incrementalStatus = '100% (incr: compact-cold)';
  } else {
    // Only allow a non-incremental result when cache admission genuinely
    // rejected the index or its incremental state due to cache budget on both
    // arms (or the compact-cold Rust base has no dense admission while the JS
    // dense arm budget-dropped its incremental state); transient I/O errors,
    // cache expiration, or missing digests must fail loudly instead of
    // reporting skipped-oversized.
    assert.ok(
      (isBudgetRejection(incrEvents.rust.baseAdmissionReason) &&
        isBudgetRejection(incrEvents.js.baseAdmissionReason)) ||
        rustCompactFullJsBudget,
      `expected incremental extend from offset ${baseSnapshot.length} (base cache admission: rust=${incrEvents.rust.baseAdmissionReason} js=${incrEvents.js.baseAdmissionReason}), got rust=${incrEvents.rust.mode}@${incrEvents.rust.startOffset} js=${incrEvents.js.mode}@${incrEvents.js.startOffset}`,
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
  if (
    incrementalStatus === '100%' &&
    typeof incrWallMs.js === 'number' &&
    typeof incrWallMs.rust === 'number'
  ) {
    const incrSpeedup = (
      incrWallMs.js / Math.max(0.1, incrWallMs.rust)
    ).toFixed(2);
    console.log(
      `Incremental extend 5x median (+${Buffer.byteLength(incrAppend)} B, incl. helper spawn & tail page): JS ${incrWallMs.js.toFixed(1)} ms | Rust ${incrWallMs.rust.toFixed(1)} ms (${incrSpeedup}x)`,
    );
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
