/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  belongsToCurrentProject,
  LEGACY_SESSION_FILE_PATTERN,
  resolveLegacyAndHarnessConfigHomes,
  resolveProjectTranscriptDirs,
} from './legacy-paths.js';
import {
  isManagedSessionFile,
  parseJsonLineTolerant,
} from './legacy-reader.js';
import type { LegacyTitleSidecar } from './types.js';

const CATALOG_CHUNK_BYTES = 64 * 1024;
const MAX_CWD_PROBE_BYTES = 10 * 1024 * 1024;
const MAX_PREVIEW_CHARS = 120;

export interface MergedSessionCatalogItem {
  readonly sessionId: string;
  readonly source: 'harness' | 'legacy';
  readonly displayName: string;
  readonly firstPrompt?: string;
  readonly gitBranch?: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly srcPath: string;
  readonly dstPath: string;
  readonly legacyChatsDir: string;
  readonly legacySubagentsDir: string;
  readonly harnessProjectDir: string;
}

type CwdProbeResult =
  | { readonly kind: 'cwd'; readonly cwd: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' };

/**
 * Reads forward until at least one complete JSONL line is available (up to
 * `maxProbeBytes`). Returns `'unreadable'` (fail-closed) if the first line
 * exceeds `maxProbeBytes` or cannot be parsed.
 */
export function probeFirstRecordCwd(
  filePath: string,
  maxProbeBytes: number = MAX_CWD_PROBE_BYTES,
): CwdProbeResult {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunkSize = 8192;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let sawNewline = false;

    while (totalBytes < maxProbeBytes) {
      const toRead = Math.min(chunkSize, maxProbeBytes - totalBytes);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, totalBytes);
      if (bytesRead <= 0) {
        sawNewline = true;
        break;
      }
      const slice = buf.subarray(0, bytesRead);
      chunks.push(slice);
      totalBytes += bytesRead;
      if (slice.includes(0x0a)) {
        sawNewline = true;
        break;
      }
    }

    if (!sawNewline || totalBytes === 0) {
      return { kind: 'unreadable' };
    }

    const head = Buffer.concat(chunks).toString('utf8');
    const lines = head.split(/\r?\n/);
    let parsedAnyRecord = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      const objs = parseJsonLineTolerant(line);
      for (const obj of objs) {
        parsedAnyRecord = true;
        if (typeof obj['cwd'] === 'string' && obj['cwd'].trim()) {
          return { kind: 'cwd', cwd: obj['cwd'] };
        }
      }
      if (parsedAnyRecord) {
        break;
      }
    }
    return parsedAnyRecord ? { kind: 'missing' } : { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function readHeadAndTailLines(
  filePath: string,
  fileSize: number,
): { headLines: string[]; tailLines: string[] } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    if (fileSize <= CATALOG_CHUNK_BYTES * 2) {
      const buf = Buffer.allocUnsafe(fileSize);
      const read = fs.readSync(fd, buf, 0, fileSize, 0);
      const lines = buf.toString('utf8', 0, read).split(/\r?\n/);
      return { headLines: lines, tailLines: lines };
    }
    const headBuf = Buffer.allocUnsafe(CATALOG_CHUNK_BYTES);
    const headRead = fs.readSync(fd, headBuf, 0, CATALOG_CHUNK_BYTES, 0);
    const headLines = headBuf.toString('utf8', 0, headRead).split(/\r?\n/);

    const tailBuf = Buffer.allocUnsafe(CATALOG_CHUNK_BYTES);
    const tailRead = fs.readSync(
      fd,
      tailBuf,
      0,
      CATALOG_CHUNK_BYTES,
      fileSize - CATALOG_CHUNK_BYTES,
    );
    const tailLines = tailBuf.toString('utf8', 0, tailRead).split(/\r?\n/);
    return { headLines, tailLines };
  } catch {
    return { headLines: [], tailLines: [] };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function truncatePreview(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= MAX_PREVIEW_CHARS) {
    return singleLine;
  }
  return `${singleLine.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
}

function extractHarnessUserText(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const content = (message as Record<string, unknown>)['content'];
  if (typeof content === 'string' && content.trim()) {
    return content.trim();
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        typeof block === 'object' &&
        block !== null &&
        (block as Record<string, unknown>)['type'] === 'text' &&
        typeof (block as Record<string, unknown>)['text'] === 'string'
      ) {
        const text = (
          (block as Record<string, unknown>)['text'] as string
        ).trim();
        if (text) return text;
      }
    }
  }
  return undefined;
}

function extractLegacyUserText(
  obj: Record<string, unknown>,
): string | undefined {
  const msg = obj['message'];
  if (typeof msg === 'object' && msg !== null) {
    const parts = (msg as Record<string, unknown>)['parts'];
    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (
          typeof p === 'object' &&
          p !== null &&
          !(p as Record<string, unknown>)['thought'] &&
          typeof (p as Record<string, unknown>)['text'] === 'string'
        ) {
          const text = (
            (p as Record<string, unknown>)['text'] as string
          ).trim();
          if (text) return text;
        }
      }
    }
  }
  const payload = obj['systemPayload'];
  if (
    typeof payload === 'object' &&
    payload !== null &&
    typeof (payload as Record<string, unknown>)['displayText'] === 'string'
  ) {
    const dt = (
      (payload as Record<string, unknown>)['displayText'] as string
    ).trim();
    if (dt) return dt;
  }
  return undefined;
}

function readHarnessMetadata(
  filePath: string,
  fileSize: number,
): {
  displayName: string;
  firstPrompt?: string;
  gitBranch?: string;
} {
  const { headLines, tailLines } = readHeadAndTailLines(filePath, fileSize);
  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  let lastPrompt: string | undefined;
  let firstPrompt: string | undefined;
  let gitBranch: string | undefined;

  for (const line of headLines) {
    for (const obj of parseJsonLineTolerant(line)) {
      if (!gitBranch && typeof obj['gitBranch'] === 'string') {
        gitBranch = obj['gitBranch'];
      }
      if (
        !firstPrompt &&
        obj['type'] === 'user' &&
        !obj['isMeta'] &&
        !obj['isSidechain'] &&
        !obj['isCompactSummary']
      ) {
        const txt = extractHarnessUserText(obj['message']);
        if (txt) firstPrompt = truncatePreview(txt);
      }
    }
  }

  for (const line of tailLines) {
    for (const obj of parseJsonLineTolerant(line)) {
      if (typeof obj['gitBranch'] === 'string') {
        gitBranch = obj['gitBranch'];
      }
      if (
        obj['type'] === 'custom-title' &&
        typeof obj['customTitle'] === 'string' &&
        obj['customTitle'].trim()
      ) {
        customTitle = obj['customTitle'].trim();
      } else if (
        obj['type'] === 'ai-title' &&
        typeof obj['aiTitle'] === 'string' &&
        obj['aiTitle'].trim()
      ) {
        aiTitle = obj['aiTitle'].trim();
      } else if (
        obj['type'] === 'last-prompt' &&
        typeof obj['lastPrompt'] === 'string' &&
        obj['lastPrompt'].trim()
      ) {
        lastPrompt = truncatePreview(obj['lastPrompt']);
      }
    }
  }

  return {
    displayName: truncatePreview(
      customTitle ??
        aiTitle ??
        lastPrompt ??
        firstPrompt ??
        'Empty conversation',
    ),
    firstPrompt,
    gitBranch,
  };
}

function readLegacyMetadata(
  filePath: string,
  fileSize: number,
  chatsDir: string,
  sessionId: string,
): {
  displayName: string;
  firstPrompt?: string;
  gitBranch?: string;
} {
  const { headLines, tailLines } = readHeadAndTailLines(filePath, fileSize);
  let customTitle: string | undefined;
  let firstPrompt: string | undefined;
  let gitBranch: string | undefined;

  for (const line of headLines) {
    for (const obj of parseJsonLineTolerant(line)) {
      if (!gitBranch && typeof obj['gitBranch'] === 'string') {
        gitBranch = obj['gitBranch'];
      }
      if (
        !firstPrompt &&
        obj['type'] === 'user' &&
        !obj['isSidechain'] &&
        obj['subtype'] !== 'notification' &&
        obj['subtype'] !== 'cron' &&
        obj['subtype'] !== 'agent_message' &&
        obj['subtype'] !== 'agent_mention'
      ) {
        const txt = extractLegacyUserText(obj);
        if (txt) firstPrompt = truncatePreview(txt);
      }
    }
  }

  for (const line of tailLines) {
    for (const obj of parseJsonLineTolerant(line)) {
      if (typeof obj['gitBranch'] === 'string') {
        gitBranch = obj['gitBranch'];
      }
      if (obj['type'] === 'system' && obj['subtype'] === 'custom_title') {
        const payload = obj['systemPayload'];
        if (
          typeof payload === 'object' &&
          payload !== null &&
          typeof (payload as Record<string, unknown>)['customTitle'] ===
            'string'
        ) {
          const t = (
            (payload as Record<string, unknown>)['customTitle'] as string
          ).trim();
          if (t) customTitle = t;
        }
      }
    }
  }

  if (!customTitle) {
    const sidecarPath = path.join(chatsDir, `${sessionId}.title.json`);
    try {
      if (fs.existsSync(sidecarPath)) {
        const parsed = JSON.parse(
          fs.readFileSync(sidecarPath, 'utf8'),
        ) as LegacyTitleSidecar;
        if (
          typeof parsed.displayName === 'string' &&
          parsed.displayName.trim()
        ) {
          customTitle = parsed.displayName.trim();
        }
      }
    } catch {
      // Ignore malformed sidecar.
    }
  }

  return {
    displayName: truncatePreview(
      customTitle ?? firstPrompt ?? 'Empty conversation',
    ),
    firstPrompt,
    gitBranch,
  };
}

export interface ListMergedSessionsOptions {
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly currentSessionId?: string;
}

/**
 * Pure read-only merged session catalog: scans both Harness (`<harnessDir>/*.jsonl`)
 * and Legacy (`<legacyDir>/chats/*.jsonl`), deduplicates by `sessionId` (Harness
 * takes precedence), filters out Managed Journals and foreign colliding projects,
 * and sorts newest-first by `mtimeMs`. Never writes or converts any files.
 */
export function listMergedSessions(
  options: ListMergedSessionsOptions = {},
): MergedSessionCatalogItem[] {
  const argv = options.argv ?? process.argv.slice(2);
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  const { legacyRuntimeDir, harnessConfigHomeDir } =
    resolveLegacyAndHarnessConfigHomes(argv, env, options.homeDir, cwd);
  const dirs = resolveProjectTranscriptDirs(
    legacyRuntimeDir,
    cwd,
    platform,
    harnessConfigHomeDir,
  );

  const byId = new Map<string, MergedSessionCatalogItem>();

  // 1. Scan Harness sessions first (authoritative when both exist).
  if (fs.existsSync(dirs.harnessProjectDir)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dirs.harnessProjectDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const dirent of entries) {
      if (!dirent.isFile() || !dirent.name.endsWith('.jsonl')) continue;
      const sessionId = dirent.name.slice(0, -'.jsonl'.length);
      if (options.currentSessionId && sessionId === options.currentSessionId) {
        continue;
      }
      const filePath = path.join(dirs.harnessProjectDir, dirent.name);
      try {
        const stat = fs.statSync(filePath);
        if (stat.size === 0) continue;
        const probe = probeFirstRecordCwd(filePath);
        if (probe.kind === 'unreadable') continue;
        if (
          probe.kind === 'cwd' &&
          !belongsToCurrentProject(probe.cwd, cwd, platform)
        ) {
          continue;
        }
        const meta = readHarnessMetadata(filePath, stat.size);
        byId.set(sessionId, {
          sessionId,
          source: 'harness',
          displayName: meta.displayName,
          firstPrompt: meta.firstPrompt,
          gitBranch: meta.gitBranch,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          srcPath: filePath,
          dstPath: filePath,
          legacyChatsDir: dirs.legacyChatsDir,
          legacySubagentsDir: dirs.legacySubagentsDir,
          harnessProjectDir: dirs.harnessProjectDir,
        });
      } catch {
        // Ignore unreadable file.
      }
    }
  }

  // 2. Scan Legacy sessions (read-only, skipped if already in Harness).
  if (fs.existsSync(dirs.legacyChatsDir)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dirs.legacyChatsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const dirent of entries) {
      if (!dirent.isFile() || !LEGACY_SESSION_FILE_PATTERN.test(dirent.name)) {
        continue;
      }
      const sessionId = dirent.name.slice(0, -'.jsonl'.length);
      if (byId.has(sessionId)) continue;
      if (options.currentSessionId && sessionId === options.currentSessionId) {
        continue;
      }
      const srcPath = path.join(dirs.legacyChatsDir, dirent.name);
      try {
        const stat = fs.statSync(srcPath);
        if (stat.size === 0) continue;
        if (isManagedSessionFile(srcPath)) continue;
        const probe = probeFirstRecordCwd(srcPath);
        if (probe.kind === 'unreadable') continue;
        if (
          probe.kind === 'cwd' &&
          !belongsToCurrentProject(probe.cwd, cwd, platform)
        ) {
          continue;
        }
        const meta = readLegacyMetadata(
          srcPath,
          stat.size,
          dirs.legacyChatsDir,
          sessionId,
        );
        byId.set(sessionId, {
          sessionId,
          source: 'legacy',
          displayName: meta.displayName,
          firstPrompt: meta.firstPrompt,
          gitBranch: meta.gitBranch,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          srcPath,
          dstPath: path.join(dirs.harnessProjectDir, `${sessionId}.jsonl`),
          legacyChatsDir: dirs.legacyChatsDir,
          legacySubagentsDir: dirs.legacySubagentsDir,
          harnessProjectDir: dirs.harnessProjectDir,
        });
      } catch {
        // Ignore unreadable file.
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Case-insensitive substring filter over title, firstPrompt, sessionId, and gitBranch.
 */
export function filterMergedSessions(
  items: readonly MergedSessionCatalogItem[],
  query: string,
): MergedSessionCatalogItem[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return [...items];
  }
  return items.filter(
    (item) =>
      item.displayName.toLowerCase().includes(q) ||
      (item.firstPrompt?.toLowerCase().includes(q) ?? false) ||
      item.sessionId.toLowerCase().includes(q) ||
      (item.gitBranch?.toLowerCase().includes(q) ?? false),
  );
}
