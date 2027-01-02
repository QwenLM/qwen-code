/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileHandle } from 'node:fs/promises';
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

export interface SessionTitleSidecar {
  version: 1;
  displayName: string;
  source: SessionTitleSidecarSource;
  updatedAt: string;
}

/**
 * Maximum character length for a session custom title.
 * Shared across CLI, browser, VS Code, and ACP clients.
 */
export const SESSION_TITLE_MAX_LENGTH = 200;

export const SESSION_TITLE_SIDECAR_SUFFIX = '.title.json';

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

/**
 * The display name to re-register for a session: only a manual rename is a
 * handle the user chose. Auto and prompt labels stay decorative, so a
 * restart re-derives the directory name for them.
 */
export async function manualSessionDisplayName(
  chatsDir: string,
  sessionId: string,
): Promise<string | undefined> {
  const sidecar = await readSessionTitleSidecarAsync(
    sessionTitleSidecarPath(chatsDir, sessionId),
  );
  return sidecar?.source === 'manual' ? sidecar.displayName : undefined;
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
  return {
    version: 1,
    displayName,
    source,
    updatedAt,
  };
}

export function readSessionTitleSidecar(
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
  } catch {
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
    raw = await handle.readFile({ encoding: 'utf8' });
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
): boolean {
  const normalized = truncateCodePoints(
    displayName.trim(),
    MAX_DISPLAY_NAME_CHARS,
  );
  if (normalized.length === 0) return false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(
      filePath,
      `${JSON.stringify(
        {
          version: 1,
          displayName: normalized,
          source,
          updatedAt: new Date().toISOString(),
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
