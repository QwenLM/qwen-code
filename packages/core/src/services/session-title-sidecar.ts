/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import readline from 'node:readline';
import { addAbortSignal } from 'node:stream';
import type { FileHandle } from 'node:fs/promises';
import type { ProjectedHarnessMetadata } from '@qwen-code/acp-protocol/transcript/index.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { readSessionTitleInfoFromFileSync } from '../utils/sessionStorageUtils.js';
import { atomicWriteFileSync } from '../utils/atomicFileWrite.js';
import { openNoFollow, openSyncNoFollow } from '../utils/no-follow-open.js';
import type {
  ChatRecord,
  UserPromptRecordPayload,
} from './chatRecordingService.js';

/**
 * Where a persisted display name came from. `prompt` is derived from the
 * session's first user prompt and only exists so a transcript that loses its
 * head keeps a label; it is not a custom title.
 */
export type SessionTitleSidecarSource = 'manual' | 'auto' | 'prompt';

export interface SessionTitleHistoryEntry {
  displayName: string;
  source: SessionTitleSidecarSource;
  updatedAt: string;
}

export interface SessionTitleSidecar {
  version: 1;
  displayName: string;
  source: SessionTitleSidecarSource;
  updatedAt: string;
  history?: SessionTitleHistoryEntry[];
}

export interface WriteSessionTitleSidecarOptions {
  updatedAt?: string;
  /** Transcript entries before this rename, oldest first. */
  timeline?: readonly SessionTitleHistoryEntry[];
}

export interface SessionTitleHistoryResult {
  current?: SessionTitleHistoryEntry;
  /** Displaced titles ordered newest-first (most recently replaced at index 0). */
  history: SessionTitleHistoryEntry[];
}

/**
 * Maximum character length for a session custom title.
 * Shared across CLI, browser, VS Code, and ACP clients.
 */
export const SESSION_TITLE_MAX_LENGTH = 200;

export const SESSION_TITLE_SIDECAR_SUFFIX = '.title.json';

export const MAX_SESSION_TITLE_HISTORY_ENTRIES = 20;

/** Matches the cap `PATCH /session/:id/metadata` applies to display names. */
const MAX_DISPLAY_NAME_CHARS = 256;
const BUILTIN_COMPOSER_TAG_KINDS = new Set<unknown>([
  'extension',
  'file',
  'mcp',
  'skill',
]);

/** Projects the same first-prompt label for the list and its sidecar. */
export function firstPromptLabelText(
  record: Pick<ChatRecord, 'systemPayload' | 'message'>,
): string {
  const payload = record.systemPayload as UserPromptRecordPayload | undefined;
  const prompt = payload?.displayText;
  if (typeof prompt !== 'string') {
    return record.message?.parts?.find((part) => 'text' in part)?.text ?? '';
  }
  if (!Array.isArray(payload?.inputAnnotations)) return prompt;

  const parts: string[] = [];
  let cursor = 0;
  for (const annotation of payload.inputAnnotations) {
    if (!annotation || typeof annotation !== 'object') continue;
    const { type, start, end, text, reference } = annotation as Record<
      string,
      unknown
    >;
    if (
      type !== 'reference' ||
      typeof start !== 'number' ||
      !Number.isInteger(start) ||
      start < cursor ||
      typeof text !== 'string' ||
      !text ||
      end !== start + text.length ||
      !prompt.startsWith(text, start) ||
      !reference ||
      typeof reference !== 'object'
    ) {
      continue;
    }
    const { id, kind, label, value } = reference as Record<string, unknown>;
    if (typeof id !== 'string' || BUILTIN_COMPOSER_TAG_KINDS.has(kind)) {
      continue;
    }
    const displayLabel = typeof label === 'string' ? label.trim() : '';
    const displayValue = typeof value === 'string' ? value.trim() : '';
    const tagTitle =
      displayLabel ||
      (displayValue !== text.trim() ? displayValue : '') ||
      id.trim() ||
      text;
    parts.push(prompt.slice(cursor, start), tagTitle);
    cursor = end;
  }
  if (cursor === 0) return prompt;
  parts.push(prompt.slice(cursor));
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/**
 * The list reader's prompt policy: at most 200 code points, then an ellipsis.
 * Shared by every writer so the sidecar never stores a string the list would
 * have rendered differently (UTF-16 `slice` could also split a surrogate pair).
 */
export function truncateTitleForList(
  text: string,
  maxCodePoints = 200,
): string {
  const codePoints: string[] = [];
  for (const codePoint of text) {
    if (codePoints.length === maxCodePoints) {
      return `${codePoints.join('')}...`;
    }
    codePoints.push(codePoint);
  }
  return text;
}

/** Hard cap without an ellipsis, counted in code points so no pair splits. */
function truncateCodePoints(text: string, maxCodePoints: number): string {
  const codePoints = Array.from(text);
  return codePoints.length <= maxCodePoints
    ? text
    : codePoints.slice(0, maxCodePoints).join('');
}

export function sessionTitleSidecarPath(
  chatsDir: string,
  sessionId: string,
): string {
  return path.join(chatsDir, `${sessionId}${SESSION_TITLE_SIDECAR_SUFFIX}`);
}

export function boundSessionTitleHistory(
  entries: readonly SessionTitleHistoryEntry[],
  maxEntries: number = MAX_SESSION_TITLE_HISTORY_ENTRIES,
): SessionTitleHistoryEntry[] {
  const deduped: SessionTitleHistoryEntry[] = [];
  for (const entry of entries) {
    const displayName = truncateCodePoints(
      entry.displayName.trim(),
      MAX_DISPLAY_NAME_CHARS,
    );
    if (displayName.length === 0) continue;
    const existingIdx = deduped.findIndex(
      (candidate) => candidate.displayName === displayName,
    );
    if (existingIdx !== -1) {
      deduped.splice(existingIdx, 1);
    }
    deduped.push({
      displayName,
      source: entry.source,
      updatedAt: entry.updatedAt,
    });
  }
  if (deduped.length <= maxEntries) {
    return deduped;
  }
  if (maxEntries <= 0) {
    return [];
  }
  const earliestPromptIdx = deduped.findIndex((e) => e.source === 'prompt');
  if (earliestPromptIdx === -1) {
    return deduped.slice(-maxEntries);
  }
  if (maxEntries === 1) {
    return [deduped[earliestPromptIdx]!];
  }
  const promptEntry = deduped[earliestPromptIdx]!;
  const rest = deduped.filter((_, idx) => idx !== earliestPromptIdx);
  return [promptEntry, ...rest.slice(-(maxEntries - 1))];
}

function parseSessionTitleHistory(
  raw: unknown,
): SessionTitleHistoryEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const parsed: SessionTitleHistoryEntry[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const displayName =
      typeof entry['displayName'] === 'string'
        ? entry['displayName'].trim()
        : '';
    const source = entry['source'];
    if (
      displayName.length === 0 ||
      Array.from(displayName).length > MAX_DISPLAY_NAME_CHARS ||
      (source !== 'manual' && source !== 'auto' && source !== 'prompt')
    ) {
      continue;
    }
    const updatedAt =
      typeof entry['updatedAt'] === 'string' ? entry['updatedAt'] : '';
    parsed.push({ displayName, source, updatedAt });
  }
  const bounded = boundSessionTitleHistory(parsed);
  return bounded.length > 0 ? bounded : undefined;
}

function parseSessionTitleSidecar(
  raw: string,
): SessionTitleSidecar | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const displayName =
    typeof record['displayName'] === 'string'
      ? record['displayName'].trim()
      : '';
  const source = record['source'];
  if (
    record['version'] !== 1 ||
    displayName.length === 0 ||
    Array.from(displayName).length > MAX_DISPLAY_NAME_CHARS ||
    (source !== 'manual' && source !== 'auto' && source !== 'prompt')
  ) {
    return undefined;
  }
  const updatedAt =
    typeof record['updatedAt'] === 'string' ? record['updatedAt'] : '';
  const history = parseSessionTitleHistory(record['history']);
  return {
    version: 1,
    displayName,
    source,
    updatedAt,
    ...(history ? { history } : {}),
  };
}

export function readSessionTitleSidecar(
  filePath: string,
): SessionTitleSidecar | undefined {
  try {
    return readSidecarForWrite(filePath);
  } catch {
    return undefined;
  }
}

function readSidecarForWrite(
  filePath: string,
): SessionTitleSidecar | undefined {
  let raw: string;
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(filePath, { nonBlocking: true });
    if (!fs.fstatSync(fd).isFile()) {
      return undefined;
    }
    raw = fs.readFileSync(fd, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
  }
  return parseSessionTitleSidecar(raw);
}

const NON_TRANSIENT_TITLE_SIDECAR_ERRNOS = new Set([
  'ENOENT',
  'ENOTDIR',
  'ELOOP',
  'EISDIR',
  'EACCES',
  'EPERM',
]);

export async function readSessionTitleSidecarAsync(
  filePath: string,
  options: { signal?: AbortSignal; rethrowTransientError?: boolean } = {},
): Promise<SessionTitleSidecar | undefined> {
  options.signal?.throwIfAborted();
  let handle: FileHandle | undefined;
  let raw: string;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
    options.signal?.throwIfAborted();
    if (!(await handle.stat()).isFile()) {
      return undefined;
    }
    raw = await handle.readFile({ encoding: 'utf8', signal: options.signal });
    options.signal?.throwIfAborted();
  } catch (error) {
    options.signal?.throwIfAborted();
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (
      options.rethrowTransientError &&
      (code === undefined || !NON_TRANSIENT_TITLE_SIDECAR_ERRNOS.has(code))
    ) {
      throw error;
    }
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
  return parseSessionTitleSidecar(raw);
}

/**
 * Persists the session's current display name next to the transcript.
 * Best-effort: a session must keep working when the sidecar cannot be
 * written, so callers get a boolean instead of an exception.
 */
export function writeSessionTitleSidecar(
  filePath: string,
  displayName: string,
  source: SessionTitleSidecarSource,
  options?: WriteSessionTitleSidecarOptions,
): boolean {
  const normalized = truncateCodePoints(
    displayName.trim(),
    MAX_DISPLAY_NAME_CHARS,
  );
  if (normalized.length === 0) return false;
  const now = options?.updatedAt || new Date().toISOString();
  let existing: SessionTitleSidecar | undefined;
  try {
    existing = readSidecarForWrite(filePath);
  } catch {
    // An unreadable history may be the only copy of a displaced title.
    return false;
  }
  const nextHistory = mergeTitleTimeline(
    existing,
    options?.timeline ?? [],
  ).filter((entry) => entry.displayName !== normalized);
  const boundedHistory = boundSessionTitleHistory(nextHistory);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(
      filePath,
      `${JSON.stringify(
        {
          version: 1,
          displayName: normalized,
          source,
          updatedAt: now,
          ...(boundedHistory.length > 0 ? { history: boundedHistory } : {}),
        } satisfies SessionTitleSidecar,
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    return true;
  } catch {
    return false;
  }
}

export function removeSessionTitleSidecar(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup; the transcript is already gone.
  }
}

/**
 * Moves a title sidecar across archive states. A missing source is a no-op
 * because most sessions never get an explicit title.
 */
export function moveSessionTitleSidecar(from: string, to: string): void {
  if (!fs.existsSync(from)) return;
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    fs.copyFileSync(from, to);
    fs.unlinkSync(from);
  }
}

function appendTitle(
  timeline: SessionTitleHistoryEntry[],
  entry: SessionTitleHistoryEntry,
) {
  const prev = timeline.at(-1);
  if (prev?.displayName === entry.displayName && prev.source === entry.source)
    return;
  timeline.push(entry);
  if (timeline.length > MAX_SESSION_TITLE_HISTORY_ENTRIES + 1) {
    timeline.splice(timeline[0]?.source === 'prompt' ? 1 : 0, 1);
  }
}

export function appendHarnessTitleLine(
  timeline: SessionTitleHistoryEntry[],
  line: string,
  filePath: string,
) {
  if (!line.includes('"ai-title"') && !line.includes('"custom-title"')) return;
  for (const entry of jsonl.parseLineTolerant<Record<string, unknown>>(
    line,
    filePath,
  )) {
    const auto = entry['type'] === 'ai-title';
    if (!auto && entry['type'] !== 'custom-title') continue;
    const raw = auto ? entry['aiTitle'] : entry['customTitle'];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    appendTitle(timeline, {
      displayName: truncateCodePoints(raw.trim(), MAX_DISPLAY_NAME_CHARS),
      source: auto ? 'auto' : 'manual',
      updatedAt:
        typeof entry['timestamp'] === 'string' ? entry['timestamp'] : '',
    });
  }
}

/**
 * Streams a `.jsonl` transcript once (skipping JSON parsing for non-title lines)
 * to reconstruct title history for legacy sessions whose `.title.json` predates
 * the `history` field. Returns chronological entries `[oldest ... newest]`.
 * A failed read is distinct from an empty history so writers can retry later.
 */
export async function extractTitleTimelineFromJsonlFile(
  filePath: string,
  signal?: AbortSignal,
  options: { beforeUuid?: string; harness?: boolean } = {},
): Promise<SessionTitleHistoryEntry[] | undefined> {
  signal?.throwIfAborted();
  let handle: FileHandle | undefined;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return [];
    const fallbackTs = stat.mtime.toISOString();
    const stream = handle.createReadStream({
      encoding: 'utf8',
      autoClose: true,
    });
    // Ownership of `handle` transfers to the read stream once created.
    handle = undefined;
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    if (signal) addAbortSignal(signal, stream);
    const timeline: SessionTitleHistoryEntry[] = [];
    let foundFirstPrompt = false;
    try {
      lines: for await (const line of rl) {
        signal?.throwIfAborted();
        if (options.harness) {
          appendHarnessTitleLine(timeline, line, filePath);
          continue;
        }
        if (
          !line.includes('"custom_title"') &&
          (foundFirstPrompt || !/"type"\s*:\s*"user"/.test(line))
        )
          continue;
        for (const record of jsonl.parseLineTolerant<ChatRecord>(
          line,
          filePath,
        )) {
          if (options.beforeUuid && record.uuid === options.beforeUuid)
            break lines;
          const updatedAt =
            (typeof record.timestamp === 'string' && record.timestamp) ||
            fallbackTs;
          if (
            !foundFirstPrompt &&
            record.type === 'user' &&
            record.subtype === undefined
          ) {
            const label = firstPromptLabelText(record).trim();
            if (label) {
              foundFirstPrompt = true;
              timeline.unshift({
                displayName: truncateTitleForList(label),
                source: 'prompt',
                updatedAt,
              });
            }
          } else if (
            record.type === 'system' &&
            record.subtype === 'custom_title'
          ) {
            const payload = record.systemPayload as
              | { customTitle?: unknown; titleSource?: unknown }
              | undefined;
            if (
              typeof payload?.customTitle !== 'string' ||
              !payload.customTitle.trim()
            )
              continue;
            const displayName = truncateCodePoints(
              payload.customTitle.trim(),
              MAX_DISPLAY_NAME_CHARS,
            );
            const source = payload.titleSource === 'auto' ? 'auto' : 'manual';
            appendTitle(timeline, { displayName, source, updatedAt });
          }
        }
      }
    } finally {
      await jsonl.closeLineReader(rl, stream);
    }
    signal?.throwIfAborted();
    return boundSessionTitleHistory(
      timeline,
      MAX_SESSION_TITLE_HISTORY_ENTRIES + 1,
    );
  } catch {
    signal?.throwIfAborted();
    return undefined;
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {});
    }
  }
}

function mergeTitleTimeline(
  sidecar: SessionTitleSidecar | undefined,
  timeline: readonly SessionTitleHistoryEntry[],
): SessionTitleHistoryEntry[] {
  if (!sidecar) return [...timeline];
  const { displayName, source, updatedAt } = sidecar;
  const stored = { displayName, source, updatedAt };
  const latest = timeline.at(-1);
  if (!latest) return [...(sidecar.history ?? []), stored];
  if (latest.displayName === displayName) {
    const current =
      latest.source === 'prompt' || latest.source === source ? stored : latest;
    return [...(sidecar.history ?? timeline.slice(0, -1)), current];
  }

  // A transcript rename can succeed even when its sidecar write failed.
  const match = timeline.findLastIndex(
    (entry) => entry.displayName === displayName,
  );
  if (match !== -1) {
    return [
      ...(sidecar.history ?? timeline.slice(0, match)),
      stored,
      ...timeline.slice(match + 1),
    ];
  }
  if (latest.source === 'prompt')
    return [
      ...(sidecar.history ?? (source === 'prompt' ? [] : timeline)),
      stored,
    ];
  if (sidecar.history)
    return [
      ...sidecar.history,
      stored,
      ...timeline.filter((entry) => entry.source !== 'prompt'),
    ];
  if (source === 'prompt')
    return [stored, ...timeline.filter((entry) => entry.source !== 'prompt')];
  return [...timeline.slice(0, -1), stored, latest];
}

export function resolveSessionTitleHistoryResult(
  sidecar: SessionTitleSidecar | undefined,
  reconstructedTimeline: readonly SessionTitleHistoryEntry[] = [],
): SessionTitleHistoryResult {
  const prior = mergeTitleTimeline(sidecar, reconstructedTimeline);
  const current = prior.pop();
  if (!current) return { history: [] };
  const displaced = prior.filter(
    (entry) => entry.displayName !== current.displayName,
  );
  return {
    current,
    history: boundSessionTitleHistory(displaced).reverse(),
  };
}

export function resolveHarnessTitleHistory(
  metadata: ProjectedHarnessMetadata,
  timeline: SessionTitleHistoryEntry[] = [],
): SessionTitleHistoryResult {
  if (!timeline.length && metadata.title) {
    timeline.push({
      displayName: metadata.title,
      source: metadata.titleSource ?? 'manual',
      updatedAt: '',
    });
  }
  if (metadata.firstPrompt?.trim()) {
    timeline.unshift({
      displayName: truncateTitleForList(metadata.firstPrompt.trim()),
      source: 'prompt',
      updatedAt: metadata.startTime ?? '',
    });
  }
  return resolveSessionTitleHistoryResult(undefined, timeline);
}

export async function readTitleTimelineIfNeeded(
  filePath: string,
  sidecar: SessionTitleSidecar | undefined,
  signal?: AbortSignal,
): Promise<SessionTitleHistoryEntry[] | undefined> {
  signal?.throwIfAborted();
  if (sidecar?.history?.length) {
    const { title, source } = readSessionTitleInfoFromFileSync(filePath);
    if (
      !title ||
      (title === sidecar.displayName && (source ?? 'manual') === sidecar.source)
    )
      return [];
  }
  return extractTitleTimelineFromJsonlFile(filePath, signal);
}
