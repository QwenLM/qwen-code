/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as path from 'node:path';
import * as jsonl from '../utils/jsonl-utils.js';
import type { ChatRecord, TitleSource } from './chatRecordingService.js';
import {
  SessionIdCaseConflictError,
  type ConversationRecord,
  type ResumedSessionData,
  type SessionArchiveState,
  type SessionListItem,
  type SessionLocation,
} from './sessionService.js';
import { lookupCachedSessionIdInChatsDirs } from './session-dir-index-cache.js';
import {
  getRustSessionScanMinFiles,
  scanProjectIdsWithRust,
} from './session-scanner.js';
import {
  getSessionTranscriptMaxLineBytes,
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  SessionTranscriptPageTooLargeError,
  SessionTranscriptTooLargeError,
} from './session-transcript-reader.js';
import {
  getHarnessArchiveDir,
  getHarnessDirForState,
  getHarnessProjectDir,
  isLegacyChatsDirPath,
  isRegularTranscriptFileSync,
  readHarnessTranscriptFullAsync,
  readHarnessTranscriptMetaAsync,
  readHarnessTranscriptMetaSync,
  resolveTranscriptPathForStateSync,
} from './harness-transcript-io.js';

export {
  getHarnessArchiveDir,
  getHarnessDirForState,
  getHarnessProjectDir,
  isLegacyChatsDirPath,
  isRegularTranscriptFileSync,
  readHarnessTranscriptMetaAsync,
  readHarnessTranscriptMetaSync,
};

export type ProjectMembershipCheck = (
  sessionId: string,
  cwd: string,
  signal?: AbortSignal,
) => Promise<boolean>;

export interface HarnessServiceHost {
  readonly runtimeBaseDir: string;
  readonly projectRoot: string;
  readonly projectHash: string;
  readonly chatsDir: string;
  belongsToProject: ProjectMembershipCheck;
  truncatePrompt: (text: string) => string;
  warn: (message: string) => void;
}

export function harnessSessionPath(
  host: Pick<HarnessServiceHost, 'runtimeBaseDir' | 'projectRoot'>,
  sessionId: string,
  state: SessionArchiveState = 'active',
): string {
  return path.join(
    getHarnessDirForState(host.runtimeBaseDir, host.projectRoot, state),
    `${sessionId}.jsonl`,
  );
}

export function hasHarnessSessionFile(
  host: Pick<HarnessServiceHost, 'runtimeBaseDir' | 'projectRoot'>,
  sessionId: string,
  state: SessionArchiveState = 'active',
): boolean {
  return isRegularTranscriptFileSync(
    harnessSessionPath(host, sessionId, state),
  );
}

export function resolveReadPath(
  host: Pick<HarnessServiceHost, 'runtimeBaseDir' | 'projectRoot' | 'chatsDir'>,
  legacyFilePath: string,
  sessionId: string,
  state: SessionArchiveState,
): { readonly filePath: string; readonly isHarnessLocation: boolean } {
  return resolveTranscriptPathForStateSync(
    path.dirname(legacyFilePath),
    getHarnessDirForState(host.runtimeBaseDir, host.projectRoot, state),
    sessionId,
  );
}

export function buildHarnessTitleEntry(
  sessionId: string,
  title: string,
  titleSource: TitleSource,
): Record<string, string> {
  return titleSource === 'auto'
    ? { type: 'ai-title', sessionId, aiTitle: title }
    : { type: 'custom-title', sessionId, customTitle: title };
}

export async function buildListItem(
  host: Pick<HarnessServiceHost, 'belongsToProject' | 'truncatePrompt'>,
  filePath: string,
  mtime: number,
  options?: {
    signal?: AbortSignal;
    scratchBuffer?: Buffer;
    throwOnReadError?: boolean;
    isArchived?: boolean;
  },
): Promise<SessionListItem | null> {
  const meta = await readHarnessTranscriptMetaAsync(filePath, options);
  options?.signal?.throwIfAborted();
  if (!meta || !meta.sessionId || !meta.cwd) return null;
  if (
    !(await host.belongsToProject(meta.sessionId, meta.cwd, options?.signal))
  ) {
    return null;
  }
  const rawPrompt = meta.firstPrompt ?? meta.lastPrompt ?? '';
  const prompt = rawPrompt ? host.truncatePrompt(rawPrompt) : '';
  return {
    sessionId: meta.sessionId,
    cwd: meta.cwd,
    startTime: meta.startTime ?? new Date(mtime).toISOString(),
    mtime,
    prompt,
    ...(meta.gitBranch ? { gitBranch: meta.gitBranch } : {}),
    filePath,
    ...(meta.title ? { customTitle: meta.title } : {}),
    ...(meta.titleSource ? { titleSource: meta.titleSource } : {}),
    isArchived: options?.isArchived === true,
  };
}

export async function readHeadOwnership(
  host: Pick<HarnessServiceHost, 'belongsToProject'>,
  filePath: string,
  sessionId: string,
): Promise<{ handled: boolean; owned: boolean | undefined }> {
  const meta = await readHarnessTranscriptMetaAsync(filePath);
  if (!meta) return { handled: false, owned: undefined };
  if (typeof meta.cwd !== 'string') return { handled: true, owned: undefined };
  return {
    handled: true,
    owned: await host.belongsToProject(sessionId, meta.cwd),
  };
}

export async function readProjectHead(
  host: Pick<HarnessServiceHost, 'belongsToProject'>,
  sessionId: string,
  filePath: string,
): Promise<{ handled: boolean; record: ChatRecord | undefined }> {
  if (isLegacyChatsDirPath(filePath)) {
    return { handled: false, record: undefined };
  }
  const meta = await readHarnessTranscriptMetaAsync(filePath);
  if (!meta) return { handled: false, record: undefined };
  if (
    typeof meta.sessionId !== 'string' ||
    typeof meta.cwd !== 'string' ||
    meta.sessionId.toLowerCase() !== sessionId.toLowerCase() ||
    !(await host.belongsToProject(sessionId, meta.cwd))
  ) {
    return { handled: true, record: undefined };
  }
  return {
    handled: true,
    record: {
      uuid: '',
      parentUuid: null,
      sessionId: meta.sessionId,
      timestamp: meta.startTime ?? new Date(meta.mtimeMs).toISOString(),
      type: 'user',
      cwd: meta.cwd,
      version: 'harness',
      ...(meta.gitBranch ? { gitBranch: meta.gitBranch } : {}),
    },
  };
}

export async function readHarnessHead(
  host: Pick<
    HarnessServiceHost,
    'runtimeBaseDir' | 'projectRoot' | 'belongsToProject'
  >,
  sessionId: string,
  state: SessionArchiveState = 'active',
): Promise<ChatRecord | undefined> {
  const harnessPath = harnessSessionPath(host, sessionId, state);
  if (!isRegularTranscriptFileSync(harnessPath)) return undefined;
  return (await readProjectHead(host, sessionId, harnessPath)).record;
}

export async function readActiveHarnessHead(
  host: Pick<
    HarnessServiceHost,
    'runtimeBaseDir' | 'projectRoot' | 'belongsToProject'
  >,
  sessionId: string,
): Promise<ChatRecord | undefined> {
  return readHarnessHead(host, sessionId, 'active');
}

export async function isReadableCreationMeta(
  host: Pick<HarnessServiceHost, 'belongsToProject'>,
  filePath: string,
  sessionId: string,
  requireCompleteLines: boolean,
): Promise<boolean> {
  const meta = await readHarnessTranscriptMetaAsync(filePath);
  return Boolean(
    meta &&
      typeof meta.sessionId === 'string' &&
      typeof meta.cwd === 'string' &&
      (!requireCompleteLines ||
        meta.sessionId.toLowerCase() === sessionId.toLowerCase()) &&
      (await host.belongsToProject(meta.sessionId, meta.cwd)),
  );
}

export function getTitleInfo(filePath: string): {
  handled: boolean;
  info: { title?: string; source?: TitleSource };
} {
  const meta = readHarnessTranscriptMetaSync(filePath);
  if (!meta) return { handled: false, info: {} };
  return {
    handled: true,
    info: meta.title ? { title: meta.title, source: meta.titleSource } : {},
  };
}

export async function countMessages(
  host: Pick<HarnessServiceHost, 'belongsToProject'>,
  filePath: string,
  sessionId: string,
): Promise<{ handled: boolean; count: number }> {
  try {
    const harness = await readHarnessTranscriptFullAsync(filePath, {
      fallbackSessionId: sessionId,
      maxBytes: SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
      maxLineBytes: getSessionTranscriptMaxLineBytes(),
      onTooLarge: (size, limit) =>
        new SessionTranscriptTooLargeError(sessionId, size, limit),
      onLineTooLarge: (lineBytes, limit) =>
        new SessionTranscriptPageTooLargeError(sessionId, lineBytes, limit),
    });
    if (!harness) return { handled: false, count: 0 };
    if (
      (harness.metadata.sessionId &&
        harness.metadata.sessionId.toLowerCase() !== sessionId.toLowerCase()) ||
      !harness.metadata.cwd ||
      !(await host.belongsToProject(sessionId, harness.metadata.cwd))
    ) {
      return { handled: true, count: 0 };
    }
    const uniqueUuids = new Set<string>();
    for (const record of harness.records) {
      if (record.type === 'user' || record.type === 'assistant') {
        uniqueUuids.add(record.uuid);
      }
    }
    return { handled: true, count: uniqueUuids.size };
  } catch {
    return { handled: true, count: 0 };
  }
}

export async function discoverSessionFiles(params: {
  chatsDir: string;
  harnessDir: string | undefined;
  pattern: RegExp;
  concurrency: number;
  signal?: AbortSignal;
}): Promise<{
  legacyDirMissing: boolean;
  matchingLegacyNames: string[];
  matchingHarnessNames: string[];
  statAll: () => Promise<
    Array<{
      name: string;
      mtime: number;
      filePath: string;
      isHarness: boolean;
    }>
  >;
}> {
  const { chatsDir, harnessDir, pattern, concurrency, signal } = params;
  let legacyFileNames: string[] = [];
  let legacyDirMissing = false;
  try {
    legacyFileNames = await fs.promises.readdir(chatsDir);
  } catch (error) {
    signal?.throwIfAborted();
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENAMETOOLONG') {
      legacyDirMissing = true;
    } else {
      throw error;
    }
  }
  signal?.throwIfAborted();

  let harnessFileNames: string[] = [];
  if (harnessDir !== undefined) {
    let harnessDirIsDirectory = false;
    try {
      const st = await fs.promises.lstat(harnessDir);
      signal?.throwIfAborted();
      harnessDirIsDirectory = st.isDirectory();
    } catch (error) {
      signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG') {
        throw error;
      }
    }
    if (harnessDirIsDirectory) {
      try {
        harnessFileNames = await fs.promises.readdir(harnessDir);
      } catch (error) {
        signal?.throwIfAborted();
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  signal?.throwIfAborted();

  const matchingLegacyNames = legacyFileNames.filter((n) => pattern.test(n));
  const matchingHarnessNames = harnessFileNames.filter((n) => pattern.test(n));

  const statAll = async () => {
    const files: Array<{
      name: string;
      mtime: number;
      filePath: string;
      isHarness: boolean;
    }> = [];
    const seenLowerNames = new Set<string>();
    const legacyLowerNames = new Set(
      matchingLegacyNames.map((n) => n.toLowerCase()),
    );

    if (harnessDir !== undefined && matchingHarnessNames.length > 0) {
      let idx = 0;
      const workers = Math.min(concurrency, matchingHarnessNames.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (idx < matchingHarnessNames.length) {
            signal?.throwIfAborted();
            const name = matchingHarnessNames[idx++]!;
            const filePath = path.join(harnessDir, name);
            try {
              const stats = await fs.promises.lstat(filePath);
              signal?.throwIfAborted();
              if (!stats.isFile() || stats.isSymbolicLink()) continue;
              const lowerName = name.toLowerCase();
              if (legacyLowerNames.has(lowerName)) {
                if (stats.size === 0) continue;
                const meta = await readHarnessTranscriptMetaAsync(filePath, {
                  signal,
                });
                const expectedId = name
                  .slice(0, -'.jsonl'.length)
                  .toLowerCase();
                if (
                  !meta ||
                  !meta.sessionId ||
                  !meta.cwd ||
                  meta.sessionId.toLowerCase() !== expectedId
                ) {
                  continue;
                }
              }
              seenLowerNames.add(lowerName);
              files.push({
                name,
                mtime: stats.mtimeMs,
                filePath,
                isHarness: true,
              });
            } catch {
              signal?.throwIfAborted();
            }
          }
        }),
      );
      signal?.throwIfAborted();
    }

    const legacyToStat = matchingLegacyNames.filter(
      (name) => !seenLowerNames.has(name.toLowerCase()),
    );
    if (legacyToStat.length > 0) {
      let idx = 0;
      const workers = Math.min(concurrency, legacyToStat.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (idx < legacyToStat.length) {
            signal?.throwIfAborted();
            const name = legacyToStat[idx++]!;
            const filePath = path.join(chatsDir, name);
            try {
              const stats = await fs.promises.stat(filePath);
              signal?.throwIfAborted();
              files.push({
                name,
                mtime: stats.mtimeMs,
                filePath,
                isHarness: false,
              });
            } catch {
              signal?.throwIfAborted();
            }
          }
        }),
      );
    }
    signal?.throwIfAborted();
    return files;
  };

  return {
    legacyDirMissing,
    matchingLegacyNames,
    matchingHarnessNames,
    statAll,
  };
}

export async function readCatalogItem(
  host: Pick<HarnessServiceHost, 'belongsToProject' | 'truncatePrompt'>,
  filePath: string,
  mtime: number,
  isMissingErr: (err: unknown) => boolean,
  signal?: AbortSignal,
  scratchBuffer?: Buffer,
  isArchived = false,
): Promise<SessionListItem | null | undefined> {
  try {
    return await buildListItem(host, filePath, mtime, {
      signal,
      scratchBuffer,
      throwOnReadError: true,
      isArchived,
    });
  } catch (error) {
    signal?.throwIfAborted();
    return isMissingErr(error) ? null : undefined;
  }
}

export async function getListItem(
  host: Pick<
    HarnessServiceHost,
    'belongsToProject' | 'truncatePrompt' | 'warn'
  >,
  filePath: string,
  sessionId: string,
  isArchived = false,
): Promise<SessionListItem | undefined> {
  try {
    const stats = await fs.promises.lstat(filePath);
    if (!stats.isFile() || stats.isSymbolicLink()) return undefined;
    return (
      (await buildListItem(host, filePath, stats.mtimeMs, { isArchived })) ??
      undefined
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    host.warn(`getSessionListItem: failed to read ${sessionId}: ${error}`);
    return undefined;
  }
}

export async function getRecencyAt(
  getItem: () => Promise<SessionListItem | undefined>,
  getLastPrompt: () => Promise<string | undefined>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const item = await getItem();
  signal?.throwIfAborted();
  if (!item) return undefined;
  const prompt = await getLastPrompt();
  signal?.throwIfAborted();
  if (!prompt) return item.startTime;
  return Date.parse(prompt) >= Date.parse(item.startTime)
    ? prompt
    : item.startTime;
}

export async function collectProjectSessionIds(
  host: Pick<HarnessServiceHost, 'belongsToProject'>,
  harnessDir: string | undefined,
  pattern: RegExp,
  maxFiles: number,
): Promise<{ harnessIds: string[]; seenLowerIds: Set<string> }> {
  const harnessIds: string[] = [];
  const seenLowerIds = new Set<string>();
  if (harnessDir === undefined) return { harnessIds, seenLowerIds };
  let harnessFileNames: string[] = [];
  try {
    harnessFileNames = await fs.promises.readdir(harnessDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  harnessFileNames.sort();
  let processed = 0;
  for (const name of harnessFileNames) {
    if (!pattern.test(name)) continue;
    if (processed >= maxFiles) break;
    processed += 1;
    const filePath = path.join(harnessDir, name);
    try {
      const meta = await readHarnessTranscriptMetaAsync(filePath);
      if (!meta || !meta.sessionId || !meta.cwd) continue;
      if (!(await host.belongsToProject(meta.sessionId, meta.cwd))) continue;
      const lower = meta.sessionId.toLowerCase();
      if (!seenLowerIds.has(lower)) {
        seenLowerIds.add(lower);
        harnessIds.push(meta.sessionId);
      }
    } catch {
      continue;
    }
  }
  return { harnessIds, seenLowerIds };
}

export async function listAllProjectSessionIdsWithHarness(
  host: Pick<HarnessServiceHost, 'belongsToProject'>,
  chatsDir: string,
  harnessDir: string | undefined,
  pattern: RegExp,
  maxFiles: number,
): Promise<string[]> {
  const { harnessIds, seenLowerIds } = await collectProjectSessionIds(
    host,
    harnessDir,
    pattern,
    maxFiles,
  );

  let fileNames: string[];
  try {
    fileNames = await fs.promises.readdir(chatsDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENAMETOOLONG') return harnessIds;
    throw error;
  }

  let sessionFileCount = 0;
  for (const name of fileNames) {
    if (pattern.test(name)) sessionFileCount++;
  }
  if (sessionFileCount >= getRustSessionScanMinFiles()) {
    const rustEntries = await scanProjectIdsWithRust(chatsDir, { maxFiles });
    if (rustEntries !== undefined) {
      const sessionIds: string[] = [...harnessIds];
      for (const entry of rustEntries) {
        if (entry.status === 'skip') continue;
        if (entry.status === 'ok') {
          if (seenLowerIds.has(entry.sessionId.toLowerCase())) continue;
          if (await host.belongsToProject(entry.sessionId, entry.cwd)) {
            seenLowerIds.add(entry.sessionId.toLowerCase());
            sessionIds.push(entry.sessionId);
          }
          continue;
        }
        const filePath = path.join(chatsDir, entry.name);
        try {
          const records = await jsonl.readLines<ChatRecord>(filePath, 1);
          if (records.length === 0) continue;
          const firstRecord = records[0]!;
          if (seenLowerIds.has(firstRecord.sessionId.toLowerCase())) continue;
          if (
            !(await host.belongsToProject(
              firstRecord.sessionId,
              firstRecord.cwd,
            ))
          ) {
            continue;
          }
          seenLowerIds.add(firstRecord.sessionId.toLowerCase());
          sessionIds.push(firstRecord.sessionId);
        } catch {
          continue;
        }
      }
      return sessionIds;
    }
  }

  fileNames.sort();
  const sessionIds: string[] = [...harnessIds];
  let filesProcessed = 0;
  for (const name of fileNames) {
    if (!pattern.test(name)) continue;
    if (filesProcessed >= maxFiles) break;
    filesProcessed += 1;
    const filePath = path.join(chatsDir, name);
    try {
      const records = await jsonl.readLines<ChatRecord>(filePath, 1);
      if (records.length === 0) continue;
      const firstRecord = records[0]!;
      if (seenLowerIds.has(firstRecord.sessionId.toLowerCase())) continue;
      if (
        !(await host.belongsToProject(firstRecord.sessionId, firstRecord.cwd))
      ) {
        continue;
      }
      seenLowerIds.add(firstRecord.sessionId.toLowerCase());
      sessionIds.push(firstRecord.sessionId);
    } catch {
      continue;
    }
  }
  return sessionIds;
}

export async function findSessionIdIgnoringCaseWithHarness(params: {
  sessionId: string;
  activeChatsDir: string;
  archivedChatsDir: string;
  harnessDir: string;
  harnessArchiveDir?: string;
  pattern: RegExp;
  locate: (candidateSessionId: string) => Promise<SessionLocation>;
  resolveAliased: (
    readable: Array<{ candidateSessionId: string; state: SessionArchiveState }>,
    candidates: Map<string, Set<SessionArchiveState>>,
  ) => string | undefined;
  resolvePath: (
    candidateSessionId: string,
    state: SessionArchiveState,
  ) => string;
}): Promise<string | undefined> {
  const {
    sessionId,
    activeChatsDir,
    archivedChatsDir,
    harnessDir,
    harnessArchiveDir,
    pattern,
    locate,
    resolveAliased,
    resolvePath,
  } = params;
  const cachedLookup = await lookupCachedSessionIdInChatsDirs(
    activeChatsDir,
    archivedChatsDir,
    sessionId,
    locate,
    undefined,
    harnessDir,
    harnessArchiveDir,
  );
  if (cachedLookup.kind === 'resolved') {
    return cachedLookup.sessionId;
  }
  const expectedFileName = `${sessionId}.jsonl`.toLowerCase();
  const candidates = new Map<string, Set<SessionArchiveState>>();
  const dirsToScan: Array<{
    dir: string;
    state: SessionArchiveState;
    onlyIfDirExists?: boolean;
  }> = [
    { dir: activeChatsDir, state: 'active' },
    { dir: archivedChatsDir, state: 'archived' },
    { dir: harnessDir, state: 'active', onlyIfDirExists: true },
    ...(harnessArchiveDir
      ? [
          {
            dir: harnessArchiveDir,
            state: 'archived' as const,
            onlyIfDirExists: true,
          },
        ]
      : []),
  ];
  for (const { dir, state, onlyIfDirExists } of dirsToScan) {
    if (onlyIfDirExists) {
      try {
        if (!(await fs.promises.lstat(dir)).isDirectory()) continue;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          code === 'ENOENT' ||
          code === 'ENOTDIR' ||
          code === 'ENAMETOOLONG'
        ) {
          continue;
        }
        throw error;
      }
    }
    let fileNames: string[];
    try {
      fileNames = await fs.promises.readdir(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENAMETOOLONG') continue;
      throw error;
    }
    for (const fileName of fileNames) {
      if (fileName.toLowerCase() !== expectedFileName) continue;
      if (!pattern.test(fileName)) continue;
      const candidateSessionId = fileName.slice(0, -'.jsonl'.length);
      const states = candidates.get(candidateSessionId) ?? new Set();
      states.add(state);
      candidates.set(candidateSessionId, states);
    }
  }
  const readable: Array<{
    candidateSessionId: string;
    state: SessionArchiveState;
  }> = [];
  for (const candidateSessionId of candidates.keys()) {
    const location = await locate(candidateSessionId);
    if (location === 'conflict') {
      throw new SessionIdCaseConflictError(sessionId, candidateSessionId);
    }
    if (location !== undefined) {
      readable.push({ candidateSessionId, state: location });
    }
  }
  if (readable.length === 1) return readable[0].candidateSessionId;
  if (readable.length > 1) {
    const aliased = resolveAliased(readable, candidates);
    if (aliased !== undefined) return aliased;
    throw new SessionIdCaseConflictError(sessionId);
  }
  let occupyingSpelling: string | undefined;
  for (const [candidateSessionId, states] of candidates) {
    if (candidateSessionId === sessionId) continue;
    for (const state of states) {
      if (fs.existsSync(resolvePath(candidateSessionId, state))) {
        occupyingSpelling = candidateSessionId;
        break;
      }
    }
    if (occupyingSpelling !== undefined) break;
  }
  if (occupyingSpelling === undefined) return undefined;
  throw new SessionIdCaseConflictError(
    sessionId,
    candidates.size === 1 ? occupyingSpelling : undefined,
    'unreadable_transcript',
  );
}

function isRealDirectorySync(dirPath: string): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    return Boolean(
      st && typeof st.isDirectory === 'function' && st.isDirectory(),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENAMETOOLONG') {
      return false;
    }
    throw error;
  }
}

function isRealRegularFileSync(filePath: string): fs.Stats | undefined {
  try {
    const st = fs.lstatSync(filePath);
    if (
      !st ||
      typeof st.isFile !== 'function' ||
      !st.isFile() ||
      (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink())
    ) {
      return undefined;
    }
    return st;
  } catch {
    return undefined;
  }
}

export async function collectTitlesByPrefix(
  host: Pick<HarnessServiceHost, 'belongsToProject' | 'truncatePrompt'>,
  harnessDir: string,
  normalizedPrefix: string,
  pattern: RegExp,
  maxFiles: number,
  seenLowerIds: Set<string>,
): Promise<{ titles: string[]; processed: number }> {
  const titles: string[] = [];
  if (!isRealDirectorySync(harnessDir)) return { titles, processed: 0 };

  let fileNames: string[];
  try {
    fileNames = fs.readdirSync(harnessDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return { titles, processed: 0 };
    throw error;
  }
  let processed = 0;
  for (const name of fileNames) {
    if (!pattern.test(name)) continue;
    if (processed >= maxFiles) break;
    processed++;
    const filePath = path.join(harnessDir, name);
    if (!isRealRegularFileSync(filePath)) continue;
    const meta = await readHarnessTranscriptMetaAsync(filePath);
    const expectedId = name.slice(0, -'.jsonl'.length).toLowerCase();
    if (
      !meta ||
      !meta.sessionId ||
      !meta.cwd ||
      meta.sessionId.toLowerCase() !== expectedId
    ) {
      continue;
    }
    if (!(await host.belongsToProject(meta.sessionId, meta.cwd))) continue;
    seenLowerIds.add(expectedId);
    const rawDisplay = meta.title ?? meta.firstPrompt ?? meta.lastPrompt;
    if (!rawDisplay) continue;
    const displayName = meta.title
      ? meta.title
      : host.truncatePrompt(rawDisplay);
    if (displayName.toLowerCase().trim().startsWith(normalizedPrefix)) {
      titles.push(displayName);
    }
  }
  return { titles, processed };
}

export async function findHarnessSessionsByTitle(
  host: Pick<HarnessServiceHost, 'belongsToProject' | 'truncatePrompt'>,
  harnessDir: string,
  normalizedTitle: string,
  pattern: RegExp,
  maxFiles: number,
  seenLowerIds: Set<string>,
  signal?: AbortSignal,
): Promise<{ matches: SessionListItem[]; processed: number }> {
  const matches: SessionListItem[] = [];
  if (!isRealDirectorySync(harnessDir)) return { matches, processed: 0 };

  let fileNames: string[];
  try {
    fileNames = fs.readdirSync(harnessDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { matches, processed: 0 };
    }
    throw error;
  }

  const files: Array<{ name: string; mtime: number; filePath: string }> = [];
  for (const name of fileNames) {
    if (!pattern.test(name)) continue;
    const filePath = path.join(harnessDir, name);
    const stats = isRealRegularFileSync(filePath);
    if (!stats) continue;
    files.push({ name, mtime: stats.mtimeMs, filePath });
  }
  files.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));

  let processed = 0;
  for (const file of files) {
    signal?.throwIfAborted();
    if (processed >= maxFiles) break;
    processed++;
    const meta = await readHarnessTranscriptMetaAsync(file.filePath, {
      signal,
    });
    signal?.throwIfAborted();
    const expectedId = file.name.slice(0, -'.jsonl'.length).toLowerCase();
    if (
      !meta ||
      !meta.sessionId ||
      !meta.cwd ||
      meta.sessionId.toLowerCase() !== expectedId
    ) {
      continue;
    }
    if (!(await host.belongsToProject(meta.sessionId, meta.cwd, signal))) {
      continue;
    }
    seenLowerIds.add(expectedId);
    if (meta.title?.toLowerCase().trim() !== normalizedTitle) continue;
    const rawPrompt = meta.firstPrompt ?? meta.lastPrompt ?? '';
    matches.push({
      sessionId: meta.sessionId,
      cwd: meta.cwd,
      startTime: meta.startTime ?? new Date(file.mtime).toISOString(),
      mtime: file.mtime,
      prompt: rawPrompt ? host.truncatePrompt(rawPrompt) : '',
      ...(meta.gitBranch ? { gitBranch: meta.gitBranch } : {}),
      filePath: file.filePath,
      customTitle: meta.title,
      ...(meta.titleSource ? { titleSource: meta.titleSource } : {}),
    });
  }
  return { matches, processed };
}

export async function countHarnessSessionsInDir(
  host: Pick<HarnessServiceHost, 'belongsToProject'>,
  harnessDir: string,
  pattern: RegExp,
  maxFiles: number,
  seenLowerIds: Set<string>,
): Promise<{ count: number; truncated: boolean; processed: number }> {
  if (!isRealDirectorySync(harnessDir)) {
    return { count: 0, truncated: false, processed: 0 };
  }

  let fileNames: string[];
  try {
    fileNames = fs.readdirSync(harnessDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { count: 0, truncated: false, processed: 0 };
    }
    throw error;
  }
  let count = 0;
  let processed = 0;
  let truncated = false;
  for (const name of fileNames) {
    if (!pattern.test(name)) continue;
    if (processed >= maxFiles) {
      truncated = true;
      break;
    }
    processed++;
    const filePath = path.join(harnessDir, name);
    try {
      if (!isRealRegularFileSync(filePath)) continue;
      const meta = await readHarnessTranscriptMetaAsync(filePath);
      const expectedId = name.slice(0, -'.jsonl'.length).toLowerCase();
      if (
        !meta ||
        !meta.sessionId ||
        !meta.cwd ||
        meta.sessionId.toLowerCase() !== expectedId
      ) {
        continue;
      }
      if (!(await host.belongsToProject(meta.sessionId, meta.cwd))) continue;
      if (!seenLowerIds.has(expectedId)) {
        seenLowerIds.add(expectedId);
        count++;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      truncated = true;
    }
  }
  return { count, truncated, processed };
}

export async function loadSession(
  host: Pick<
    HarnessServiceHost,
    'runtimeBaseDir' | 'projectRoot' | 'projectHash' | 'belongsToProject'
  >,
  sessionId: string,
  maxBytes?: number,
  state: SessionArchiveState = 'active',
): Promise<{ handled: boolean; data: ResumedSessionData | undefined }> {
  const harnessPath = harnessSessionPath(host, sessionId, state);
  if (!isRegularTranscriptFileSync(harnessPath)) {
    return { handled: false, data: undefined };
  }
  const harness = await readHarnessTranscriptFullAsync(harnessPath, {
    fallbackSessionId: sessionId,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    onTooLarge: (size, limit) =>
      new SessionTranscriptTooLargeError(sessionId, size, limit),
  });
  if (!harness) return { handled: false, data: undefined };
  if (
    harness.metadata.sessionId &&
    harness.metadata.sessionId.toLowerCase() !== sessionId.toLowerCase()
  ) {
    return { handled: true, data: undefined };
  }
  const resolvedSessionId = harness.metadata.sessionId ?? sessionId;
  const resolvedCwd = harness.metadata.cwd;
  if (
    !resolvedCwd ||
    !(await host.belongsToProject(resolvedSessionId, resolvedCwd))
  ) {
    return { handled: true, data: undefined };
  }
  if (harness.records.length === 0) return { handled: true, data: undefined };
  const lastMessage = harness.records[harness.records.length - 1]!;
  const conversation: ConversationRecord = {
    sessionId: resolvedSessionId,
    projectHash: host.projectHash,
    startTime:
      harness.metadata.startTime ??
      harness.records[0]!.timestamp ??
      new Date(harness.stats.mtimeMs).toISOString(),
    lastUpdated: new Date(harness.stats.mtimeMs).toISOString(),
    messages: harness.records,
  };
  return {
    handled: true,
    data: {
      conversation,
      filePath: harnessPath,
      lastCompletedUuid: lastMessage.uuid,
    },
  };
}
