#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-to-guest read-only input channel and loopback model-proxy bridge for
 * NIC-less hardware-isolated `/verify-pr` microVMs (D2/D3/D4/D8):
 *
 *   1. `createRoundInputBundle()` — packages ONLY two explicit commit OIDs
 *      (`baseRefOid`, `headRefOid`) from a trusted host checkout into a
 *      standalone git bundle using a disposable read-only alternates repo,
 *      never mutating the host repo or exposing other branches/config/secrets.
 *   2. `buildInputManifest()` — builds the canonical `verify-pr-input-v1`
 *      manifest containing per-round entropy, bundle digest/size, and
 *      ephemeral model-proxy bearer coordinates (never the real upstream key),
 *      returning a deterministic `trustedInputDigest`.
 *   3. `startInputServer()` — serves `GET manifest\n` and `GET bundle\n` over
 *      a private per-round Unix domain socket (virtio-vsock port 53 by
 *      default), enforcing read budget, live `token.json` revocation, and
 *      dev/ino + libuv `uv_pipe_close()` replacement protection.
 *   4. `fetchRoundInputFromSocket()`, `materializeTwoOidWorktrees()`, and
 *      `startLoopbackToUdsBridge()` — pure Node client/bridge helpers for
 *      guest verification and unit/integration testing.
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  closeSync,
  constants as fsConstants,
  createWriteStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  read,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { TextDecoder } from 'node:util';
import { isTokenFileRevoked } from './verify-pr-model-proxy.mjs';
import { validateSocketPathLength } from './verify-pr-vm-collector.mjs';

export const INPUT_SCHEMA_VERSION = 'verify-pr-input-v1';
export const DEFAULT_INPUT_VSOCK_PORT = 53;
export const DEFAULT_MODEL_VSOCK_PORT = 54;
export const DEFAULT_DEP_VSOCK_PORT = 55;
export const DEFAULT_MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_MANIFEST_BYTES = 256 * 1024;
export const DEFAULT_MAX_INPUT_READS = 4;
export const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_COMMAND_BYTES = 128;
export const DEFAULT_TRANSFER_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_PR_BODY_CHARS = 48 * 1024;
export const DEFAULT_MAX_PREVIOUS_REPORT_CHARS = 48 * 1024;
export const DEFAULT_MAX_PR_COMMITS = 100;
// Above this payload budget, `git bundle create` writes straight to the output
// file instead of being captured in one spawnSync stdout Buffer.
export const IN_MEMORY_BUNDLE_CAP_BYTES = 128 * 1024 * 1024;

// Child-process writer for the streaming branch: it caps the file at
// `maxBundleBytes + 1`, kills the generator once the cap is crossed, and
// forwards generator stderr. Exit code 42 means the budget was crossed; 43
// means the output write failed.
const CAPPED_BUNDLE_WRITER_SOURCE = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [outPath, maxText, ...gitArgs] = process.argv.slice(1);
const max = Number(maxText);
const out = fs.openSync(outPath, 'w', 0o600);
const child = spawn('git', gitArgs, {
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let bytes = 0;
let capped = false;
let writeError = null;
child.stdout.on('data', (chunk) => {
  if (capped || writeError) return;
  const room = max + 1 - bytes;
  if (room <= 0) {
    capped = true;
    child.kill('SIGKILL');
    return;
  }
  const take = chunk.length > room ? chunk.subarray(0, room) : chunk;
  try {
    fs.writeSync(out, take);
    bytes += take.length;
  } catch (error) {
    writeError = error;
    child.kill('SIGKILL');
    return;
  }
  if (bytes > max) {
    capped = true;
    child.kill('SIGKILL');
  }
});
child.stderr.on('data', (chunk) => process.stderr.write(chunk));
child.on('close', (code) => {
  try { fs.closeSync(out); } catch (error) {}
  if (writeError) {
    process.stderr.write('capped-writer: ' + writeError.message + '\\n');
    process.exit(43);
  }
  if (capped) process.exit(42);
  process.exit(code === 0 ? 0 : code === null ? 1 : code);
});
`;

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;
const DEP_ROUTE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const PR_CONTEXT_ALLOWED_KEYS = new Set([
  'number',
  'title',
  'body',
  'author',
  'commits',
  'previousReport',
]);
const PYTHON_ONLY_BLANKS = new Set([
  '\u001c',
  '\u001d',
  '\u001e',
  '\u001f',
  '\u0085',
]);

// Match Python's blank credentials as well as JavaScript trim() semantics.
function isBlankCredential(value) {
  for (const character of value) {
    if (character.trim() !== '' && !PYTHON_ONLY_BLANKS.has(character)) {
      return false;
    }
  }
  return true;
}

const FORBIDDEN_MANIFEST_KEYS = new Set([
  'apiKey',
  'api_key',
  'upstreamBaseUrl',
  'upstreamUrl',
  'REVIEW_OPENAI_API_KEY',
  'GH_TOKEN',
  'GITHUB_TOKEN',
]);

const HARDENED_GIT_PREFIX = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'credential.helper=',
  '-c',
  'core.excludesFile=',
  '-c',
  'protocol.file.allow=never',
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.clean=',
];

function matchesExactPattern(regex, value) {
  return typeof value === 'string' && regex.exec(value)?.[0] === value;
}

function assertHex40(label, value) {
  if (!matchesExactPattern(HEX40, value)) {
    throw new Error(`${label} must be a 40-char lowercase hex commit OID`);
  }
}

function assertPositiveSafeInt(label, value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
}

function sha256FileChunked(filePath) {
  const hash = createHash('sha256');
  const fd = openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(256 * 1024);
  let total = 0;
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      total += n;
    }
  } finally {
    closeSync(fd);
  }
  return { digest: hash.digest('hex'), bytes: total };
}

function runHardenedGit(
  args,
  {
    cwd = undefined,
    env = process.env,
    input = undefined,
    maxBuffer = 16 * 1024 * 1024,
    payloadLimit = maxBuffer,
    encoding = 'utf8',
  } = {},
) {
  const res = spawnSync('git', [...HARDENED_GIT_PREFIX, ...args], {
    cwd,
    env: {
      ...env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_NO_LAZY_FETCH: '1',
      GIT_NO_REPLACE_OBJECTS: '1',
    },
    ...(input !== undefined ? { input } : {}),
    encoding,
    maxBuffer,
  });
  if (res.error) {
    if (res.error.code === 'ENOBUFS') {
      // Preserve the public bundle-budget error while keeping the cause.
      const error = new Error(
        `ENOBUFS: bundle size or diagnostic output exceeds allowed range (1..${payloadLimit})`,
      );
      error.cause = res.error;
      error.code = res.error.code;
      throw error;
    }
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(
      `git ${args[0] ?? ''} failed (exit ${res.status}): ${String(res.stderr || res.stdout || '').trim()}`,
    );
  }
  return res.stdout;
}

/**
 * Packages ONLY `baseRefOid` and `headRefOid` from a trusted host checkout
 * into a standalone git bundle without mutating `repoDir` or leaking other
 * branches, stashes, tags, or `.git/config` credentials.
 */
export function createRoundInputBundle({
  repoDir,
  baseRefOid,
  headRefOid,
  outPath,
  maxBundleBytes = DEFAULT_MAX_BUNDLE_BYTES,
  inMemoryBundleCapBytes = IN_MEMORY_BUNDLE_CAP_BYTES,
}) {
  if (typeof repoDir !== 'string' || repoDir.trim() === '') {
    throw new Error('repoDir must be a non-empty path');
  }
  if (typeof outPath !== 'string' || outPath.trim() === '') {
    throw new Error('outPath must be a non-empty path');
  }
  assertHex40('baseRefOid', baseRefOid);
  assertHex40('headRefOid', headRefOid);
  assertPositiveSafeInt('maxBundleBytes', maxBundleBytes);
  if (
    !Number.isSafeInteger(inMemoryBundleCapBytes) ||
    inMemoryBundleCapBytes < 0
  ) {
    throw new Error(
      'inMemoryBundleCapBytes must be a non-negative safe integer',
    );
  }

  try {
    const existing = lstatSync(outPath);
    if (existing.isSymbolicLink() || existing.isDirectory()) {
      throw new Error(`refusing to overwrite non-regular outPath ${outPath}`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const absRepo = resolve(repoDir);
  const commonDir = runHardenedGit(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: absRepo },
  ).trim();

  for (const [label, oid] of [
    ['baseRefOid', baseRefOid],
    ['headRefOid', headRefOid],
  ]) {
    const type = runHardenedGit(['cat-file', '-t', oid], {
      cwd: absRepo,
    }).trim();
    if (type !== 'commit') {
      throw new Error(`${label} (${oid}) is not a commit (got ${type})`);
    }
  }

  const absOut = resolve(outPath);
  let scratchBare = null;
  let tmpOut = null;

  try {
    scratchBare = mkdtempSync(join(tmpdir(), 'qc-round-bundle-'));
    mkdirSync(dirname(absOut), { recursive: true, mode: 0o700 });
    tmpOut = `${absOut}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    runHardenedGit(['init', '--bare', '--quiet', scratchBare]);
    writeFileSync(
      join(scratchBare, 'objects', 'info', 'alternates'),
      `${join(commonDir, 'objects')}\n`,
    );
    const hostShallowOids = new Set();
    const hostShallowPath = join(commonDir, 'shallow');
    let hostShallowStat = null;
    try {
      hostShallowStat = lstatSync(hostShallowPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (hostShallowStat) {
      if (
        !hostShallowStat.isFile() ||
        hostShallowStat.isSymbolicLink() ||
        hostShallowStat.size > 4 * 1024 * 1024
      ) {
        throw new Error(
          `refusing non-regular, symlinked, or oversized shallow file at ${hostShallowPath}`,
        );
      }
      for (const line of readFileSync(hostShallowPath, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (HEX40.test(trimmed)) hostShallowOids.add(trimmed);
      }
    }

    const scratchShallowPath = join(scratchBare, 'shallow');
    const writeScratchShallow = (oids) => {
      if (oids.size === 0) {
        rmSync(scratchShallowPath, { force: true });
      } else {
        writeFileSync(scratchShallowPath, `${[...oids].sort().join('\n')}\n`, {
          mode: 0o600,
        });
      }
    };

    const parseHex40Lines = (text) =>
      String(text ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => HEX40.test(line));

    const parseSortedHex40 = (text) =>
      [...new Set(parseHex40Lines(text))].sort().join('\n');

    let hostForward = null;
    let hostReverse = null;
    try {
      hostForward = parseSortedHex40(
        runHardenedGit(['rev-list', `${baseRefOid}..${headRefOid}`], {
          cwd: absRepo,
        }),
      );
      hostReverse = parseSortedHex40(
        runHardenedGit(['rev-list', `${headRefOid}..${baseRefOid}`], {
          cwd: absRepo,
        }),
      );
    } catch {
      hostForward = null;
      hostReverse = null;
    }

    const forwardSet = new Set(parseHex40Lines(hostForward));
    let hostMergeBasesSorted = null;
    const truncationPreservesRanges = (candidateCutoffs) => {
      if (
        hostForward === null ||
        hostReverse === null ||
        hostMergeBasesSorted === null ||
        candidateCutoffs.length === 0
      ) {
        return false;
      }
      for (const oid of candidateCutoffs) {
        if (forwardSet.has(oid)) return false;
      }
      writeScratchShallow(new Set([...hostShallowOids, ...candidateCutoffs]));
      try {
        const bareForward = parseSortedHex40(
          runHardenedGit([
            '--git-dir',
            scratchBare,
            'rev-list',
            `${baseRefOid}..${headRefOid}`,
          ]),
        );
        const bareReverse = parseSortedHex40(
          runHardenedGit([
            '--git-dir',
            scratchBare,
            'rev-list',
            `${headRefOid}..${baseRefOid}`,
          ]),
        );
        const bareMergeBases = parseSortedHex40(
          runHardenedGit([
            '--git-dir',
            scratchBare,
            'merge-base',
            '--all',
            baseRefOid,
            headRefOid,
          ]),
        );
        return (
          bareForward === hostForward &&
          bareReverse === hostReverse &&
          bareMergeBases === hostMergeBasesSorted
        );
      } catch {
        return false;
      }
    };

    let appliedExtraTruncation = false;
    if (hostForward !== null && hostReverse !== null) {
      let mergeBases = [];
      try {
        mergeBases = parseHex40Lines(
          runHardenedGit(['merge-base', '--all', baseRefOid, headRefOid], {
            cwd: absRepo,
          }),
        );
        hostMergeBasesSorted = [...new Set(mergeBases)].sort().join('\n');
      } catch {
        mergeBases = [];
        hostMergeBasesSorted = null;
      }

      if (truncationPreservesRanges(mergeBases)) {
        appliedExtraTruncation = true;
      } else if (mergeBases.length > 0) {
        // Merge-shaped histories (e.g. "Update branch" where head merges base
        // tip) reach pre-base ancestors via another parent; truncate at the
        // common ancestor(s) of all symmetric range boundary commits instead,
        // and fall back to hostShallowOids if the exact range is not preserved.
        const boundaryOids = new Set();
        for (const rangeSpec of [
          `${baseRefOid}..${headRefOid}`,
          `${headRefOid}..${baseRefOid}`,
        ]) {
          try {
            const out = runHardenedGit(['rev-list', '--boundary', rangeSpec], {
              cwd: absRepo,
            });
            for (const line of out.split(/\r?\n/)) {
              if (line.startsWith('-')) {
                const oid = line.slice(1).trim();
                if (HEX40.test(oid)) boundaryOids.add(oid);
              }
            }
          } catch {
            // Fall through to hostShallowOids fallback below.
          }
        }
        const boundaryList = [...boundaryOids];
        let boundaryCutoffs = [];
        if (boundaryList.length === 1) {
          boundaryCutoffs = boundaryList;
        } else if (boundaryList.length === 2) {
          try {
            boundaryCutoffs = parseHex40Lines(
              runHardenedGit(
                ['merge-base', '--all', boundaryList[0], boundaryList[1]],
                { cwd: absRepo },
              ),
            );
          } catch {
            boundaryCutoffs = [];
          }
        } else if (boundaryList.length > 2) {
          try {
            boundaryCutoffs = parseHex40Lines(
              runHardenedGit(['merge-base', '--octopus', ...boundaryList], {
                cwd: absRepo,
              }),
            );
          } catch {
            boundaryCutoffs = [];
          }
        }
        if (truncationPreservesRanges(boundaryCutoffs)) {
          appliedExtraTruncation = true;
        }
      }
    }

    if (!appliedExtraTruncation) {
      writeScratchShallow(hostShallowOids);
    }
    mkdirSync(join(scratchBare, 'refs', 'verify'), { recursive: true });
    writeFileSync(
      join(scratchBare, 'refs', 'verify', 'base'),
      `${baseRefOid}\n`,
    );
    writeFileSync(
      join(scratchBare, 'refs', 'verify', 'head'),
      `${headRefOid}\n`,
    );
    const bundleArgs = [
      '--git-dir',
      scratchBare,
      'bundle',
      'create',
      '-',
      'refs/verify/base',
      'refs/verify/head',
    ];
    if (maxBundleBytes <= inMemoryBundleCapBytes) {
      const bundleBytes = runHardenedGit(bundleArgs, {
        // Bound stderr within the total spawnSync cap without enlarging the
        // payload.
        maxBuffer: maxBundleBytes + 64 * 1024,
        payloadLimit: maxBundleBytes,
        encoding: null,
      });
      writeFileSync(tmpOut, bundleBytes, { mode: 0o600 });
    } else {
      // Stream through a capped child: the writer stops at maxBundleBytes + 1
      // and kills the generator, so transient disk use is bounded by the
      // budget instead of the produced bundle. Exit 42 lets the explicit size
      // check below raise the public budget error.
      const res = spawnSync(
        process.execPath,
        [
          '-e',
          CAPPED_BUNDLE_WRITER_SOURCE,
          tmpOut,
          String(maxBundleBytes),
          ...HARDENED_GIT_PREFIX,
          ...bundleArgs,
        ],
        {
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            GIT_CONFIG_NOSYSTEM: '1',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
          encoding: 'utf8',
          maxBuffer: 64 * 1024,
        },
      );
      if (res.error) {
        if (res.error.code === 'ENOBUFS') {
          const error = new Error(
            `ENOBUFS: bundle size or diagnostic output exceeds allowed range (1..${maxBundleBytes})`,
          );
          error.cause = res.error;
          error.code = res.error.code;
          throw error;
        }
        throw res.error;
      }
      if (res.status !== 0 && res.status !== 42) {
        throw new Error(
          `git bundle failed (exit ${res.status}): ${String(res.stderr || '').trim()}`,
        );
      }
    }
    chmodSync(tmpOut, 0o600);
    const { digest, bytes } = sha256FileChunked(tmpOut);
    if (bytes === 0 || bytes > maxBundleBytes) {
      // Noisy diagnostics may avoid a native ENOBUFS while the payload still
      // exceeds its own cap; preserve the public budget error in either case.
      const cause = new Error(`bundle byte budget ${maxBundleBytes} exceeded`);
      cause.code = bytes > maxBundleBytes ? 'ENOBUFS' : 'EMPTY_BUNDLE';
      const error = new Error(
        `bundle size ${bytes} bytes exceeds allowed range (1..${maxBundleBytes})`,
        { cause },
      );
      error.code = cause.code;
      throw error;
    }
    renameSync(tmpOut, absOut);
    return {
      bundlePath: absOut,
      bundleSha256: digest,
      bundleBytes: bytes,
    };
  } catch (error) {
    if (tmpOut !== null) {
      try {
        unlinkSync(tmpOut);
      } catch {
        // Ignore cleanup error.
      }
    }
    throw error;
  } finally {
    if (scratchBare !== null) {
      rmSync(scratchBare, { recursive: true, force: true });
    }
  }
}

function truncateWithMarker(text, maxBytes) {
  if (typeof text !== 'string') return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '\n...[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const keepBytes = Math.max(0, maxBytes - suffixBytes);
  // Slice on UTF-8 byte budget without splitting a surrogate pair or multi-byte char.
  let used = 0;
  let endIdx = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > keepBytes) break;
    used += chBytes;
    endIdx += ch.length;
  }
  return `${text.slice(0, endIdx)}${suffix}`;
}

/**
 * Extracts only guest-safe PR metadata fields from a host context snapshot,
 * stripping host-only fields (such as `trustClassification`,
 * `executionApproval`, and host paths) and bounding large prose payloads.
 */
export function sanitizePrContextForGuest(
  snapshot,
  {
    previousReport = null,
    maxBodyChars = DEFAULT_MAX_PR_BODY_CHARS,
    maxPreviousReportChars = DEFAULT_MAX_PREVIOUS_REPORT_CHARS,
    maxCommits = DEFAULT_MAX_PR_COMMITS,
  } = {},
) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new Error('context snapshot must be an object');
  }
  assertPositiveSafeInt('maxBodyChars', maxBodyChars);
  assertPositiveSafeInt('maxPreviousReportChars', maxPreviousReportChars);
  assertPositiveSafeInt('maxCommits', maxCommits);

  const out = {};
  const rawNumber = snapshot.number ?? snapshot.pr;
  if (Number.isSafeInteger(rawNumber) && rawNumber > 0) {
    out.number = rawNumber;
  }
  if (typeof snapshot.title === 'string') {
    out.title = truncateWithMarker(snapshot.title, 2048);
  }
  if (typeof snapshot.body === 'string') {
    out.body = truncateWithMarker(snapshot.body, maxBodyChars);
  }
  if (typeof snapshot.author === 'string') {
    out.author = snapshot.author.slice(0, 256);
  } else if (
    snapshot.author &&
    typeof snapshot.author === 'object' &&
    !Array.isArray(snapshot.author) &&
    typeof snapshot.author.login === 'string'
  ) {
    out.author = { login: snapshot.author.login.slice(0, 256) };
  }
  if (Array.isArray(snapshot.commits)) {
    const commits = [];
    for (const item of snapshot.commits.slice(0, maxCommits)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const oid =
        typeof item.oid === 'string'
          ? item.oid.slice(0, 64)
          : typeof item.sha === 'string'
            ? item.sha.slice(0, 64)
            : '';
      const rawHeadline =
        typeof item.messageHeadline === 'string'
          ? item.messageHeadline
          : typeof item.message === 'string'
            ? item.message.split(/\r?\n/, 1)[0]
            : '';
      if (oid || rawHeadline) {
        commits.push({
          oid,
          messageHeadline: rawHeadline.slice(0, 512),
        });
      }
    }
    out.commits = commits;
  }
  const rawPrev =
    typeof previousReport === 'string'
      ? previousReport
      : typeof snapshot.previousReport === 'string'
        ? snapshot.previousReport
        : null;
  if (rawPrev !== null) {
    out.previousReport = truncateWithMarker(rawPrev, maxPreviousReportChars);
  }
  return out;
}

function validatePrContextObject(prContext, onInvalid) {
  if (!prContext || typeof prContext !== 'object' || Array.isArray(prContext)) {
    onInvalid('prContext');
  }
  const normalized = {};
  for (const key of Object.keys(prContext)) {
    if (FORBIDDEN_MANIFEST_KEYS.has(key)) {
      throw new Error(
        `refusing to embed forbidden secret field ${JSON.stringify(key)} in guest manifest`,
      );
    }
    if (!PR_CONTEXT_ALLOWED_KEYS.has(key)) {
      onInvalid(`prContext.${key}`);
    }
  }
  if (prContext.number !== undefined) {
    if (!Number.isSafeInteger(prContext.number) || prContext.number <= 0) {
      onInvalid('prContext.number');
    }
    normalized.number = prContext.number;
  }
  if (prContext.title !== undefined) {
    if (typeof prContext.title !== 'string') onInvalid('prContext.title');
    normalized.title = prContext.title;
  }
  if (prContext.body !== undefined) {
    if (typeof prContext.body !== 'string') onInvalid('prContext.body');
    normalized.body = prContext.body;
  }
  if (prContext.author !== undefined) {
    if (typeof prContext.author === 'string') {
      normalized.author = prContext.author;
    } else if (
      prContext.author &&
      typeof prContext.author === 'object' &&
      !Array.isArray(prContext.author) &&
      Object.keys(prContext.author).every((k) => k === 'login') &&
      typeof prContext.author.login === 'string'
    ) {
      normalized.author = { login: prContext.author.login };
    } else {
      onInvalid('prContext.author');
    }
  }
  if (prContext.commits !== undefined) {
    if (
      !Array.isArray(prContext.commits) ||
      prContext.commits.length > DEFAULT_MAX_PR_COMMITS
    ) {
      onInvalid('prContext.commits');
    }
    normalized.commits = prContext.commits.map((entry) => {
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        Object.keys(entry).some(
          (k) => k !== 'oid' && k !== 'messageHeadline',
        ) ||
        typeof entry.oid !== 'string' ||
        typeof entry.messageHeadline !== 'string'
      ) {
        onInvalid('prContext.commits');
      }
      return { oid: entry.oid, messageHeadline: entry.messageHeadline };
    });
  }
  if (prContext.previousReport !== undefined) {
    if (typeof prContext.previousReport !== 'string') {
      onInvalid('prContext.previousReport');
    }
    normalized.previousReport = prContext.previousReport;
  }
  return normalized;
}

function validateDepGatewayObject(depGateway, onInvalid) {
  if (
    !depGateway ||
    typeof depGateway !== 'object' ||
    Array.isArray(depGateway)
  ) {
    onInvalid('depGateway');
  }
  for (const key of Object.keys(depGateway)) {
    if (FORBIDDEN_MANIFEST_KEYS.has(key)) {
      throw new Error(
        `refusing to embed forbidden secret field ${JSON.stringify(key)} in guest manifest`,
      );
    }
    if (!['port', 'token', 'nonce', 'routes'].includes(key)) {
      onInvalid(`depGateway.${key}`);
    }
  }
  assertPositiveSafeInt('depGateway.port', depGateway.port);
  if (depGateway.port > 0xfffffffe) onInvalid('depGateway.port');
  for (const key of ['token', 'nonce']) {
    if (
      typeof depGateway[key] !== 'string' ||
      isBlankCredential(depGateway[key])
    ) {
      onInvalid(`depGateway.${key}`);
    }
  }
  if (
    !Array.isArray(depGateway.routes) ||
    depGateway.routes.length === 0 ||
    depGateway.routes.length > 16
  ) {
    onInvalid('depGateway.routes');
  }
  const routes = [];
  for (const r of depGateway.routes) {
    if (!matchesExactPattern(DEP_ROUTE_RE, r)) {
      onInvalid('depGateway.routes');
    }
    routes.push(r);
  }
  return {
    port: depGateway.port,
    token: depGateway.token,
    nonce: depGateway.nonce,
    routes,
  };
}

/**
 * Builds the canonical read-only input manifest delivered to the guest over
 * vsock port 53. Rejects any accidental upstream secret fields.
 */
export function buildInputManifest({
  runId,
  repo = '',
  prNumber = null,
  baseRefOid,
  headRefOid,
  bundleSha256,
  bundleBytes,
  modelProxy = null,
  depGateway = null,
  entropyHex = null,
  prContext = null,
}) {
  if (!matchesExactPattern(/^[A-Za-z0-9._-]{1,32}$/, runId)) {
    throw new Error('runId must match /^[A-Za-z0-9._-]{1,32}$/');
  }
  assertHex40('baseRefOid', baseRefOid);
  assertHex40('headRefOid', headRefOid);
  if (!matchesExactPattern(HEX64, bundleSha256)) {
    throw new Error('bundleSha256 must be a 64-char lowercase hex SHA-256');
  }
  assertPositiveSafeInt('bundleBytes', bundleBytes);

  const entropy = entropyHex ?? randomBytes(32).toString('hex');
  if (!matchesExactPattern(HEX64, entropy)) {
    throw new Error('entropyHex must be a 64-char lowercase hex string');
  }

  let safeModelProxy = null;
  if (modelProxy !== null) {
    if (typeof modelProxy !== 'object' || Array.isArray(modelProxy)) {
      throw new Error('modelProxy must be an object or null');
    }
    for (const key of Object.keys(modelProxy)) {
      if (FORBIDDEN_MANIFEST_KEYS.has(key)) {
        throw new Error(
          `refusing to embed forbidden secret field ${JSON.stringify(key)} in guest manifest`,
        );
      }
    }
    assertPositiveSafeInt('modelProxy.port', modelProxy.port);
    if (
      typeof modelProxy.token !== 'string' ||
      isBlankCredential(modelProxy.token)
    ) {
      throw new Error('modelProxy.token must be a non-empty string');
    }
    if (
      typeof modelProxy.nonce !== 'string' ||
      isBlankCredential(modelProxy.nonce)
    ) {
      throw new Error('modelProxy.nonce must be a non-empty string');
    }
    const basePath =
      typeof modelProxy.basePath === 'string' ? modelProxy.basePath : '';
    safeModelProxy = {
      port: modelProxy.port,
      basePath,
      token: modelProxy.token,
      nonce: modelProxy.nonce,
    };
    if (modelProxy.model !== undefined && modelProxy.model !== null) {
      if (!matchesExactPattern(MODEL_ID_RE, modelProxy.model)) {
        throw new Error(
          'modelProxy.model must be a single-line model identifier',
        );
      }
      safeModelProxy.model = modelProxy.model;
    }
  }

  let safeDepGateway = null;
  if (depGateway !== null && depGateway !== undefined) {
    safeDepGateway = validateDepGatewayObject(depGateway, (field) => {
      throw new Error(`invalid ${field}`);
    });
  }

  let safePrContext = null;
  if (prContext !== null && prContext !== undefined) {
    safePrContext = validatePrContextObject(prContext, (field) => {
      throw new Error(`invalid ${field}`);
    });
  }

  const manifest = {
    schemaVersion: INPUT_SCHEMA_VERSION,
    runId,
    repo: typeof repo === 'string' ? repo : '',
    prNumber: Number.isSafeInteger(prNumber) && prNumber > 0 ? prNumber : null,
    baseRefOid,
    headRefOid,
    bundleSha256,
    bundleBytes,
    entropyHex: entropy,
    modelProxy: safeModelProxy,
    ...(safeDepGateway !== null ? { depGateway: safeDepGateway } : {}),
    ...(safePrContext !== null ? { prContext: safePrContext } : {}),
  };
  const manifestBytes = Buffer.from(
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  if (manifestBytes.length > DEFAULT_MAX_MANIFEST_BYTES) {
    throw new Error(
      `manifest exceeds max size ${DEFAULT_MAX_MANIFEST_BYTES} bytes`,
    );
  }
  const trustedInputDigest = createHash('sha256')
    .update(manifestBytes)
    .digest('hex');

  return { manifest, manifestBytes, trustedInputDigest };
}

function removeOwnedInputSocket(socketPath, identity) {
  let st;
  try {
    st = lstatSync(socketPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { ok: true, identityChanged: false, error: null };
    }
    return {
      ok: false,
      identityChanged: false,
      error: `input-socket-stat-failed:${error.code}`,
    };
  }
  if (!st.isSocket() || st.dev !== identity.dev || st.ino !== identity.ino) {
    return {
      ok: false,
      identityChanged: true,
      error: 'input-socket-identity-changed',
    };
  }
  try {
    unlinkSync(socketPath);
    return { ok: true, identityChanged: false, error: null };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { ok: true, identityChanged: false, error: null };
    }
    return {
      ok: false,
      identityChanged: false,
      error: `input-socket-remove-failed:${error.code}`,
    };
  }
}

/**
 * Starts the host-side read-only input server on a private Unix domain socket
 * (Firecracker `v.sock_53` or vfkit `in.sock`).
 *
 * Wire protocol (one request per connection, strictly read-only):
 *   Client -> `GET manifest\n`  |  `GET bundle\n`
 *   Host   -> `OK <byteLength>\n<rawBytes>`  |  `ERR <reason>\n`
 */
export function startInputServer({
  socketPath,
  manifest,
  manifestBytes = null,
  bundlePath,
  tokenFile = null,
  vmmUid = null,
  vmmGid = null,
  maxReads = DEFAULT_MAX_INPUT_READS,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  transferIdleTimeoutMs = DEFAULT_TRANSFER_IDLE_TIMEOUT_MS,
  maxCommandBytes = DEFAULT_MAX_COMMAND_BYTES,
  maxConcurrent = 4,
}) {
  assertPositiveSafeInt('maxReads', maxReads);
  assertPositiveSafeInt('commandTimeoutMs', commandTimeoutMs);
  assertPositiveSafeInt('transferIdleTimeoutMs', transferIdleTimeoutMs);
  assertPositiveSafeInt('maxCommandBytes', maxCommandBytes);
  assertPositiveSafeInt('maxConcurrent', maxConcurrent);
  if (
    tokenFile !== null &&
    (typeof tokenFile !== 'string' || tokenFile.trim() === '')
  ) {
    throw new Error('tokenFile must be a non-empty path when provided');
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    manifest.schemaVersion !== INPUT_SCHEMA_VERSION
  ) {
    throw new Error(
      `manifest must carry schemaVersion=${INPUT_SCHEMA_VERSION}`,
    );
  }
  if (typeof bundlePath !== 'string' || bundlePath.trim() === '') {
    throw new Error('bundlePath must be a non-empty path');
  }
  const lenCheck = validateSocketPathLength(socketPath);
  if (!lenCheck.ok) {
    throw new Error(`input-server: ${lenCheck.reason}`);
  }
  try {
    lstatSync(socketPath);
    throw new Error(
      `input-server: refusing existing socket path ${socketPath}`,
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  // Open the validated bundle once with O_NOFOLLOW | O_NONBLOCK and hold the
  // read-only fd for the lifetime of the server. Keeping the inode pinned in
  // the kernel prevents the filesystem from reusing its inode number after an
  // unlink+recreate replacement (fstatSync(bundleFd).nlink drops to 0).
  const preStat = lstatSync(bundlePath);
  if (
    preStat.isSymbolicLink() ||
    !preStat.isFile() ||
    preStat.nlink !== 1 ||
    preStat.size !== manifest.bundleBytes
  ) {
    throw new Error(
      'bundlePath must be a single-link regular file matching manifest.bundleBytes',
    );
  }
  const openFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let bundleFd = openSync(bundlePath, openFlags);
  let activeReads = 0;
  let closeFdPending = false;
  const closeBundleFd = () => {
    if (bundleFd === null) return;
    if (activeReads > 0) {
      closeFdPending = true;
      return;
    }
    const fd = bundleFd;
    bundleFd = null;
    closeFdPending = false;
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
  };
  let bundleIdentity;
  try {
    const fStat = fstatSync(bundleFd);
    if (
      !fStat.isFile() ||
      fStat.nlink !== 1 ||
      fStat.size !== manifest.bundleBytes
    ) {
      throw new Error(
        'bundlePath must be a single-link regular file matching manifest.bundleBytes',
      );
    }
    bundleIdentity = { dev: fStat.dev, ino: fStat.ino };
  } catch (error) {
    closeBundleFd();
    throw error;
  }

  const encodedManifest =
    manifestBytes instanceof Buffer
      ? manifestBytes
      : Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const stats = {
    servedManifest: 0,
    servedBundle: 0,
    rejectedRevoked: 0,
    rejectedBudget: 0,
    rejectedInvalid: 0,
    rejectedBusy: 0,
  };
  const openSockets = new Set();
  const inFlightSockets = new Set();
  let socketIdentity = null;
  let closed = false;

  // Drain unread client bytes so close() never turns into an RST, and force a
  // full close shortly after the write side flushes: Apple VZ / vfkit vsock
  // bridges do not forward a one-way SHUT_WR half-close as guest EOF.
  const scheduleCloseAfterFinish = (socket) => {
    socket.resume();
    let guard = null;
    const armDestroy = () => {
      if (socket.destroyed) return;
      guard = setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
      }, 150);
      guard.unref?.();
    };
    socket.once('close', () => {
      socket.off('finish', armDestroy);
      if (guard) clearTimeout(guard);
    });
    if (socket.writableFinished) {
      armDestroy();
    } else {
      socket.once('finish', armDestroy);
    }
  };

  // Bounds a peer that stops draining: the command timer is cleared before the
  // response starts, and the forced close above is gated on `finish`, which a
  // backpressured stream never reaches. Node resets this idle timer on I/O, so
  // a slow-but-progressing transfer is not cut.
  const armTransferIdleTimeout = (socket) => {
    socket.setTimeout(transferIdleTimeoutMs, () => {
      socket.setTimeout(0);
      if (!socket.destroyed) socket.destroy();
    });
  };

  // Flush the rejection message cleanly before closing so the kernel does not
  // turn unread client bytes into an immediate RST/EPIPE. Release the
  // concurrency slot immediately so a half-closed socket cannot falsely reject
  // the next sequential request under maxConcurrent=1.
  const endAndClose = (socket, message) => {
    inFlightSockets.delete(socket);
    socket.end(message);
    scheduleCloseAfterFinish(socket);
  };

  const createPinnedBundleStream = (fd, totalBytes) => {
    let offset = 0;
    const chunkBytes = 64 * 1024;
    return new Readable({
      read() {
        if (offset >= totalBytes) {
          this.push(null);
          return;
        }
        if (closeFdPending || bundleFd === null) {
          this.destroy(new Error('input server closed while streaming bundle'));
          return;
        }
        const toRead = Math.min(chunkBytes, totalBytes - offset);
        const buf = Buffer.allocUnsafe(toRead);
        activeReads += 1;
        read(fd, buf, 0, toRead, offset, (err, bytesRead) => {
          activeReads -= 1;
          if (closeFdPending && activeReads === 0) {
            closeBundleFd();
          }
          if (err) {
            this.destroy(err);
            return;
          }
          if (bytesRead <= 0) {
            this.destroy(new Error('bundle shrank while streaming'));
            return;
          }
          offset += bytesRead;
          this.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
        });
      },
    });
  };

  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    openSockets.add(socket);
    socket.once('error', () => {
      inFlightSockets.delete(socket);
      openSockets.delete(socket);
      socket.destroy();
    });
    if (closed || inFlightSockets.size >= maxConcurrent) {
      stats.rejectedBusy += 1;
      socket.once('close', () => openSockets.delete(socket));
      endAndClose(socket, 'ERR busy\n');
      return;
    }
    inFlightSockets.add(socket);
    let handled = false;
    let buf = Buffer.alloc(0);

    const timer = setTimeout(() => {
      if (!handled) {
        handled = true;
        stats.rejectedInvalid += 1;
        endAndClose(socket, 'ERR timeout\n');
      }
    }, commandTimeoutMs);
    timer.unref?.();

    const finish = () => {
      clearTimeout(timer);
      socket.setTimeout(0);
      inFlightSockets.delete(socket);
      openSockets.delete(socket);
    };
    socket.once('close', finish);

    const reject = (code, statKey) => {
      handled = true;
      clearTimeout(timer);
      stats[statKey] += 1;
      endAndClose(socket, `ERR ${code}\n`);
    };

    socket.once('end', () => {
      if (!handled) {
        reject('unexpected-eof', 'rejectedInvalid');
      }
    });

    socket.on('data', (chunk) => {
      if (handled) return;
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl === -1) {
        if (buf.length > maxCommandBytes) {
          reject('command-too-long', 'rejectedInvalid');
        }
        return;
      }
      if (nl > maxCommandBytes) {
        reject('command-too-long', 'rejectedInvalid');
        return;
      }
      handled = true;
      clearTimeout(timer);
      const line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '');

      if (tokenFile !== null && isTokenFileRevoked(tokenFile)) {
        stats.rejectedRevoked += 1;
        endAndClose(socket, 'ERR token-revoked\n');
        return;
      }
      const totalServed = stats.servedManifest + stats.servedBundle;
      if (totalServed >= maxReads) {
        stats.rejectedBudget += 1;
        endAndClose(socket, 'ERR read-budget-exceeded\n');
        return;
      }

      if (line === 'GET manifest') {
        stats.servedManifest += 1;
        armTransferIdleTimeout(socket);
        socket.write(`OK ${encodedManifest.length}\n`);
        socket.end(encodedManifest, () => {
          inFlightSockets.delete(socket);
        });
        scheduleCloseAfterFinish(socket);
        return;
      }

      if (line === 'GET bundle') {
        if (bundleFd === null) {
          stats.rejectedInvalid += 1;
          endAndClose(socket, 'ERR bundle-unavailable\n');
          return;
        }
        let fdStat;
        let pathStat;
        try {
          fdStat = fstatSync(bundleFd);
          pathStat = lstatSync(bundlePath);
        } catch {
          stats.rejectedInvalid += 1;
          endAndClose(socket, 'ERR bundle-invalid\n');
          return;
        }
        if (
          !fdStat.isFile() ||
          fdStat.nlink !== 1 ||
          fdStat.size !== manifest.bundleBytes ||
          pathStat.isSymbolicLink() ||
          !pathStat.isFile() ||
          pathStat.nlink !== 1 ||
          pathStat.dev !== bundleIdentity.dev ||
          pathStat.ino !== bundleIdentity.ino ||
          pathStat.size !== manifest.bundleBytes
        ) {
          stats.rejectedInvalid += 1;
          endAndClose(socket, 'ERR bundle-invalid\n');
          return;
        }
        stats.servedBundle += 1;
        armTransferIdleTimeout(socket);
        socket.write(`OK ${fdStat.size}\n`);
        const rs = createPinnedBundleStream(bundleFd, fdStat.size);
        rs.on('end', () => {
          inFlightSockets.delete(socket);
        });
        rs.on('error', () => {
          inFlightSockets.delete(socket);
          socket.destroy();
        });
        socket.on('close', () => {
          rs.destroy();
        });
        scheduleCloseAfterFinish(socket);
        rs.pipe(socket);
        return;
      }

      stats.rejectedInvalid += 1;
      endAndClose(socket, 'ERR unknown-command\n');
    });
  });

  const ready = new Promise((resolveReady, rejectReady) => {
    server.once('error', (err) => {
      closeBundleFd();
      rejectReady(err);
    });
    server.listen(socketPath, () => {
      try {
        const st = lstatSync(socketPath);
        socketIdentity = { dev: st.dev, ino: st.ino };
        chmodSync(socketPath, 0o600);
        if (Number.isInteger(vmmUid) && Number.isInteger(vmmGid)) {
          chownSync(socketPath, vmmUid, vmmGid);
        }
        resolveReady({ socketPath });
      } catch (error) {
        closeBundleFd();
        const cleanup = socketIdentity
          ? removeOwnedInputSocket(socketPath, socketIdentity)
          : { identityChanged: false };
        if (cleanup.identityChanged) {
          server.unref();
        } else {
          server.close();
        }
        rejectReady(error);
      }
    });
  });

  async function close() {
    if (closed) {
      return { ok: true, identityChanged: false, error: null };
    }
    closed = true;
    for (const s of openSockets) {
      s.destroy();
    }
    openSockets.clear();
    inFlightSockets.clear();
    const cleanup = socketIdentity
      ? removeOwnedInputSocket(socketPath, socketIdentity)
      : { ok: true, identityChanged: false, error: null };
    if (server.listening) {
      if (cleanup.identityChanged) {
        // Avoid libuv uv_pipe_close() blind-unlinking the replacement entry.
        server.unref();
      } else {
        await new Promise((done) => {
          server.close(() => done());
        });
      }
    }
    closeBundleFd();
    return cleanup;
  }

  return {
    socketPath,
    ready,
    close,
    getStats: () => ({ ...stats }),
  };
}

function fetchOneFramedItem(
  socketPath,
  command,
  maxBytes,
  outFilePath = null,
  timeoutMs = 30_000,
) {
  return new Promise((resolveFetch, rejectFetch) => {
    const client = net.createConnection(socketPath);
    client.setTimeout(timeoutMs, () => {
      fail(new Error(`input-client: timed out after ${timeoutMs}ms`));
    });
    let headerBuf = Buffer.alloc(0);
    let expectedLength = null;
    let received = 0;
    const chunks = outFilePath ? null : [];
    const hash = createHash('sha256');
    let ws = null;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      client.setTimeout(0);
      if (ws) {
        // Cleanup must not run before a pending asynchronous open completes.
        ws.once('close', () => rejectFetch(err));
        ws.destroy();
      } else {
        rejectFetch(err);
      }
      client.destroy();
    };
    const succeed = () => {
      if (settled) return;
      client.setTimeout(0);
      if (ws) {
        // A write error may arrive after the end() completion callback.
        ws.once('close', () => {
          if (settled) return;
          settled = true;
          resolveFetch({ bytes: received, sha256: hash.digest('hex') });
        });
        ws.end();
      } else {
        settled = true;
        resolveFetch({
          bytes: received,
          sha256: hash.digest('hex'),
          buffer: Buffer.concat(chunks),
        });
      }
    };

    const appendPayload = (slice) => {
      if (slice.length === 0) return;
      received += slice.length;
      if (received > expectedLength) {
        fail(
          new Error(
            `input-client: response exceeded declared ${expectedLength} bytes`,
          ),
        );
        return;
      }
      hash.update(slice);
      if (ws) {
        if (!ws.write(slice)) {
          client.pause();
          ws.once('drain', () => {
            if (!settled) client.resume();
          });
        }
      } else {
        chunks.push(slice);
      }
    };

    client.once('error', fail);
    client.once('connect', () => {
      client.write(`${command}\n`);
    });
    client.on('data', (chunk) => {
      if (settled) return;
      if (expectedLength === null) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const nl = headerBuf.indexOf(0x0a);
        if (nl === -1) {
          if (headerBuf.length > 256) {
            fail(new Error('input-client: response header too long'));
          }
          return;
        }
        if (nl > 256) {
          fail(new Error('input-client: response header too long'));
          return;
        }
        const line = headerBuf.subarray(0, nl).toString('utf8');
        const rest = headerBuf.subarray(nl + 1);
        headerBuf = null;
        if (line.startsWith('ERR ')) {
          fail(new Error(`input-server rejected ${command}: ${line.slice(4)}`));
          return;
        }
        const match = /^OK (\d+)$/.exec(line);
        if (!match) {
          fail(
            new Error(`input-client: malformed header ${JSON.stringify(line)}`),
          );
          return;
        }
        expectedLength = Number(match[1]);
        if (
          !Number.isSafeInteger(expectedLength) ||
          expectedLength < 0 ||
          expectedLength > maxBytes
        ) {
          fail(
            new Error(
              `input-client: payload length ${expectedLength} exceeds maxBytes ${maxBytes}`,
            ),
          );
          return;
        }
        if (outFilePath) {
          ws = createWriteStream(outFilePath, { mode: 0o600 });
          ws.on('error', fail);
        }
        appendPayload(rest);
      } else {
        appendPayload(chunk);
      }
    });
    client.once('end', () => {
      if (settled) return;
      if (expectedLength === null) {
        fail(new Error('input-client: unexpected EOF before header'));
        return;
      }
      if (received !== expectedLength) {
        fail(
          new Error(
            `input-client: truncated payload (${received}/${expectedLength} bytes)`,
          ),
        );
        return;
      }
      succeed();
    });
  });
}

function assertInputManifestShape(manifest) {
  function invalid(field) {
    throw new Error(`input-client: invalid manifest field: ${field}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    invalid('object');
  }
  const allowed = new Set([
    'schemaVersion',
    'runId',
    'repo',
    'prNumber',
    'baseRefOid',
    'headRefOid',
    'bundleSha256',
    'bundleBytes',
    'entropyHex',
    'modelProxy',
    'depGateway',
    'prContext',
  ]);
  if (Object.keys(manifest).some((key) => !allowed.has(key))) {
    invalid('unknown-field');
  }
  if (manifest.schemaVersion !== INPUT_SCHEMA_VERSION) {
    throw new Error('input-client: unsupported manifest schema');
  }
  if (!matchesExactPattern(/^[A-Za-z0-9._-]{1,32}$/, manifest.runId)) {
    invalid('runId');
  }
  if (typeof manifest.repo !== 'string') invalid('repo');
  if (manifest.prNumber !== null && !Number.isSafeInteger(manifest.prNumber)) {
    invalid('prNumber');
  }
  if (manifest.prNumber !== null && manifest.prNumber <= 0) {
    invalid('prNumber');
  }
  assertHex40('baseRefOid', manifest.baseRefOid);
  assertHex40('headRefOid', manifest.headRefOid);
  if (!matchesExactPattern(HEX64, manifest.bundleSha256)) {
    invalid('bundleSha256');
  }
  if (!matchesExactPattern(HEX64, manifest.entropyHex)) {
    invalid('entropyHex');
  }
  assertPositiveSafeInt('bundleBytes', manifest.bundleBytes);

  const proxy = manifest.modelProxy;
  if (proxy !== null) {
    if (typeof proxy !== 'object' || Array.isArray(proxy)) {
      invalid('modelProxy');
    }
    if (
      Object.keys(proxy).some(
        (key) => !['port', 'basePath', 'token', 'nonce', 'model'].includes(key),
      )
    ) {
      invalid('modelProxy');
    }
    for (const key of ['token', 'nonce']) {
      if (typeof proxy[key] !== 'string' || isBlankCredential(proxy[key])) {
        invalid(`modelProxy.${key}`);
      }
    }
    assertPositiveSafeInt('modelProxy.port', proxy.port);
    const basePath = proxy.basePath ?? '';
    if (typeof basePath !== 'string') invalid('modelProxy.basePath');
    if (
      proxy.model !== undefined &&
      !matchesExactPattern(MODEL_ID_RE, proxy.model)
    ) {
      invalid('modelProxy.model');
    }
  }
  if (manifest.depGateway !== undefined) {
    validateDepGatewayObject(manifest.depGateway, invalid);
  }
  if (manifest.prContext !== undefined) {
    validatePrContextObject(manifest.prContext, invalid);
  }
}

/**
 * Fetches `manifest` and `bundle` from a host input server UDS, verifies
 * `bundleSha256` and `bundleBytes` fail-closed, and writes `manifest.json`,
 * `round.bundle`, and `entropy.hex` into `outDir`.
 */
export async function fetchRoundInputFromSocket({
  socketPath,
  outDir,
  maxManifestBytes = DEFAULT_MAX_MANIFEST_BYTES,
  maxBundleBytes = DEFAULT_MAX_BUNDLE_BYTES,
}) {
  assertPositiveSafeInt('maxBundleBytes', maxBundleBytes);
  assertPositiveSafeInt('maxManifestBytes', maxManifestBytes);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const manifestRes = await fetchOneFramedItem(
    socketPath,
    'GET manifest',
    maxManifestBytes,
  );
  let manifest;
  try {
    manifest = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        manifestRes.buffer,
      ),
    );
  } catch (error) {
    throw new Error(
      `input-client: invalid manifest JSON/UTF-8: ${error.message}`,
      { cause: error },
    );
  }
  assertInputManifestShape(manifest);
  if (manifest.bundleBytes > maxBundleBytes) {
    throw new Error(
      'input-client: manifest bundleBytes exceeds maxBundleBytes',
    );
  }
  const manifestPath = join(outDir, 'manifest.json');
  const bundlePath = join(outDir, 'round.bundle');
  const entropyPath = join(outDir, 'entropy.hex');
  const staged = [
    [join(outDir, `.round.bundle.tmp.${process.pid}`), bundlePath],
    [join(outDir, `.manifest.json.tmp.${process.pid}`), manifestPath],
    [join(outDir, `.entropy.hex.tmp.${process.pid}`), entropyPath],
  ];
  const tmpBundle = staged[0][0];
  const tmpManifest = staged[1][0];
  const tmpEntropy = staged[2][0];
  const promoted = [];
  try {
    const bundleRes = await fetchOneFramedItem(
      socketPath,
      'GET bundle',
      maxBundleBytes,
      tmpBundle,
    );
    if (
      bundleRes.bytes !== manifest.bundleBytes ||
      bundleRes.sha256 !== manifest.bundleSha256
    ) {
      throw new Error(
        `input-client: bundle integrity mismatch (got ${bundleRes.bytes}B/${bundleRes.sha256}, expected ${manifest.bundleBytes}B/${manifest.bundleSha256})`,
      );
    }
    writeFileSync(tmpManifest, manifestRes.buffer, { mode: 0o600 });
    writeFileSync(tmpEntropy, `${manifest.entropyHex}\n`, { mode: 0o600 });
    for (const [tmpPath, outputPath] of staged) {
      renameSync(tmpPath, outputPath);
      promoted.push(outputPath);
    }
  } catch (error) {
    for (const [tmpPath] of staged) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error.
      }
    }
    for (const outputPath of promoted) {
      try {
        unlinkSync(outputPath);
      } catch {
        // Ignore cleanup error.
      }
    }
    throw error;
  }
  return {
    manifest,
    manifestPath,
    bundlePath,
    entropyPath,
    manifestSha256: manifestRes.sha256,
  };
}

/**
 * Materializes `baseRefOid` and `headRefOid` into two isolated directories
 * strictly from a local `round.bundle` (no host `.git` sharing, hooks and
 * filters disabled) and verifies both checked-out HEAD OIDs.
 */
export function materializeTwoOidWorktrees({
  bundlePath,
  baseRefOid,
  headRefOid,
  baseDir,
  headDir,
}) {
  assertHex40('baseRefOid', baseRefOid);
  assertHex40('headRefOid', headRefOid);
  const absBundle = resolve(bundlePath);
  const dirs = [
    ['base', baseDir, baseRefOid],
    ['head', headDir, headRefOid],
  ].map(([label, dir, oid]) => {
    const absDir = resolve(dir);
    mkdirSync(absDir, { recursive: true, mode: 0o700 });
    const canonicalDir = realpathSync(absDir);
    return {
      label,
      oid,
      absDir,
      canonicalDir,
      identity: statSync(canonicalDir),
    };
  });
  const relations = [
    relative(dirs[0].canonicalDir, dirs[1].canonicalDir),
    relative(dirs[1].canonicalDir, dirs[0].canonicalDir),
  ];
  if (
    relations.some(
      (rel) =>
        rel === '' ||
        (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)),
    )
  ) {
    throw new Error(
      'baseDir and headDir must be distinct, non-nested directories',
    );
  }
  for (const [current, other] of [
    [dirs[0], dirs[1]],
    [dirs[1], dirs[0]],
  ]) {
    for (let ancestor = current.canonicalDir; ; ancestor = dirname(ancestor)) {
      const st = statSync(ancestor);
      if (st.dev === other.identity.dev && st.ino === other.identity.ino) {
        throw new Error(
          'baseDir and headDir must be distinct, non-nested directories',
        );
      }
      if (dirname(ancestor) === ancestor) break;
    }
  }
  for (const { label, absDir, oid } of dirs) {
    runHardenedGit(['init', '--quiet'], { cwd: absDir });
    runHardenedGit(['bundle', 'unbundle', absBundle], { cwd: absDir });
    const allObjs = runHardenedGit(
      [
        'cat-file',
        '--batch-all-objects',
        '--batch-check=%(objecttype) %(objectname)',
      ],
      { cwd: absDir },
    );
    const commitOids = new Set();
    for (const line of allObjs.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length === 2 && parts[0] === 'commit' && HEX40.test(parts[1])) {
        commitOids.add(parts[1]);
      }
    }
    if (commitOids.size > 0) {
      const parentLines = runHardenedGit(
        ['log', '--no-walk=unsorted', '--stdin', '--format=%H %P'],
        {
          cwd: absDir,
          input: `${[...commitOids].sort().join('\n')}\n`,
        },
      );
      const shallowRoots = [];
      for (const line of parentLines.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/).filter(Boolean);
        if (parts.length < 2) continue;
        const [commitOid, ...parents] = parts;
        if (parents.some((p) => !commitOids.has(p))) {
          shallowRoots.push(commitOid);
        }
      }
      if (shallowRoots.length > 0) {
        writeFileSync(
          join(absDir, '.git', 'shallow'),
          `${[...new Set(shallowRoots)].sort().join('\n')}\n`,
          { mode: 0o644 },
        );
      }
    }
    runHardenedGit(['checkout', '--quiet', '--detach', '--force', oid], {
      cwd: absDir,
    });
    const actual = runHardenedGit(['rev-parse', 'HEAD'], {
      cwd: absDir,
    }).trim();
    if (actual !== oid) {
      throw new Error(
        `materialized ${label} HEAD ${actual} does not match expected ${oid}`,
      );
    }
  }
  return { baseDir: dirs[0].absDir, headDir: dirs[1].absDir };
}

/**
 * Transparent loopback TCP -> UDS tunnel used inside a NIC-less environment
 * so standard HTTP/OpenAI clients can reach a Unix-socket model proxy via
 * `http://127.0.0.1:<port>`.
 */
export async function startLoopbackToUdsBridge({
  upstreamSocketPath,
  listenHost = '127.0.0.1',
  listenPort = 0,
}) {
  if (typeof upstreamSocketPath !== 'string' || upstreamSocketPath === '') {
    throw new Error('upstreamSocketPath is required');
  }
  const active = new Set();
  const server = net.createServer((client) => {
    const upstream = net.createConnection(upstreamSocketPath);
    active.add(client);
    active.add(upstream);
    const cleanup = () => {
      active.delete(client);
      active.delete(upstream);
    };
    client.once('close', cleanup);
    upstream.once('close', cleanup);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(listenPort, listenHost, resolveListen);
  });
  const addr = server.address();
  return {
    host: listenHost,
    port: addr.port,
    close: async () => {
      for (const s of active) s.destroy();
      active.clear();
      if (server.listening) {
        await new Promise((done) => server.close(() => done()));
      }
    },
  };
}
