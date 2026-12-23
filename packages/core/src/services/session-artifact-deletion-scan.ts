/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { finished } from 'node:stream/promises';
import * as jsonl from '../utils/jsonl-utils.js';
import { ARTIFACT_RECORD_SUBTYPES } from '../utils/transcript-records.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  getWebPreviewSnapshotId,
  isSessionArtifactRecord,
  rebuildSessionArtifactSnapshot,
  type PersistedSessionArtifact,
} from './session-artifact-persistence.js';

const ARTIFACT_SUBTYPE_LITERALS: readonly string[] = [
  ...ARTIFACT_RECORD_SUBTYPES,
];

const JSON_SHORT_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  '\b': 'b',
  '\f': 'f',
  '\n': 'n',
  '\r': 'r',
  '\t': 't',
};

function escapeRegExpChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildHexEscapePattern(codeUnit: number): string {
  const hex = codeUnit.toString(16).padStart(4, '0');
  let pattern = '\\\\u';
  for (const digit of hex) {
    pattern +=
      digit >= 'a' && digit <= 'f' ? `[${digit}${digit.toUpperCase()}]` : digit;
  }
  return pattern;
}

function buildJsonStringCharPattern(ch: string, codeUnit: number): string {
  const alternatives: string[] = [];
  if (codeUnit >= 0x20 && ch !== '"' && ch !== '\\') {
    alternatives.push(escapeRegExpChar(ch));
  }
  const shortEscape = JSON_SHORT_ESCAPES[ch];
  if (shortEscape !== undefined) {
    alternatives.push(`\\\\${escapeRegExpChar(shortEscape)}`);
  }
  alternatives.push(buildHexEscapePattern(codeUnit));
  return alternatives.length === 1
    ? alternatives[0]!
    : `(?:${alternatives.join('|')})`;
}

function buildJsonEscapedLiteralPattern(literal: string): string {
  let pattern = '';
  for (let i = 0; i < literal.length; i++) {
    pattern += buildJsonStringCharPattern(literal[i]!, literal.charCodeAt(i));
  }
  return pattern;
}

function buildEscapeTriggerLiterals(subtypes: readonly string[]): string[] {
  const triggers = new Set<string>();
  for (const subtype of subtypes) {
    for (let i = 0; i < subtype.length; i++) {
      const ch = subtype[i]!;
      const shortEscape = JSON_SHORT_ESCAPES[ch];
      if (shortEscape !== undefined) {
        triggers.add(`\\${shortEscape}`);
      }
      const prefix3 = subtype
        .charCodeAt(i)
        .toString(16)
        .padStart(4, '0')
        .slice(0, 3);
      let variants = ['\\u'];
      for (const digit of prefix3) {
        if (digit >= 'a' && digit <= 'f') {
          const upper = digit.toUpperCase();
          variants = variants.flatMap((v) => [v + digit, v + upper]);
        } else {
          variants = variants.map((v) => v + digit);
        }
      }
      for (const variant of variants) {
        triggers.add(variant);
      }
    }
  }
  return [...triggers];
}

const ARTIFACT_SUBTYPE_ESCAPE_TRIGGERS: readonly string[] =
  buildEscapeTriggerLiterals(ARTIFACT_SUBTYPE_LITERALS);

const ARTIFACT_SUBTYPE_ESCAPED_REGEX: RegExp | undefined =
  ARTIFACT_SUBTYPE_LITERALS.length > 0
    ? new RegExp(
        ARTIFACT_SUBTYPE_LITERALS.map(buildJsonEscapedLiteralPattern).join('|'),
      )
    : undefined;

/**
 * Lossless pre-filter for JSONL lines before calling `JSON.parse`:
 * checks literal `ARTIFACT_RECORD_SUBTYPES` values first, then only runs the
 * exact RFC 8259 escape-aware regex when the line actually contains a JSON
 * escape prefix capable of spelling a character in one of those subtypes.
 * This rejects ANSI-colored tool output (`\u001b`), line separators
 * (`\u2028`/`\u2029`), and surrogate pairs via fast `indexOf` checks while
 * never missing `\uXXXX`-escaped artifact subtypes or `}{`-glued records.
 */
export function lineMayContainArtifactRecord(line: string): boolean {
  if (line.length === 0 || ARTIFACT_SUBTYPE_ESCAPED_REGEX === undefined) {
    return false;
  }
  for (const subtype of ARTIFACT_SUBTYPE_LITERALS) {
    if (line.includes(subtype)) {
      return true;
    }
  }
  let hasEscapeTrigger = false;
  for (const trigger of ARTIFACT_SUBTYPE_ESCAPE_TRIGGERS) {
    if (line.includes(trigger)) {
      hasEscapeTrigger = true;
      break;
    }
  }
  if (!hasEscapeTrigger) {
    return false;
  }
  return ARTIFACT_SUBTYPE_ESCAPED_REGEX.test(line);
}

async function hasAnyArtifactSnapshotOnDisk(
  runtimeBaseDir: string,
): Promise<boolean> {
  const snapshotsDir = path.join(runtimeBaseDir, 'artifacts', 'snapshots');
  let dir: fs.Dir | undefined;
  try {
    dir = await fs.promises.opendir(snapshotsDir);
    const firstEntry = await dir.read();
    return firstEntry !== null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    // Fail-safe: unexpected filesystem errors must not skip snapshot
    // reclamation; fall back to streaming the transcript.
    return true;
  } finally {
    await dir?.close().catch(() => undefined);
  }
}

export async function collectSessionArtifactSnapshotsForDeletion(
  filePath: string,
  sessionId: string,
  runtimeBaseDir: string,
): Promise<PersistedSessionArtifact[]> {
  if (!(await hasAnyArtifactSnapshotOnDisk(runtimeBaseDir))) {
    return [];
  }

  const artifacts = new Map<string, PersistedSessionArtifact>();
  let stream: fs.ReadStream | undefined;
  let lines: readline.Interface | undefined;
  try {
    stream = fs.createReadStream(filePath);
    lines = readline.createInterface({
      input: stream,
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (!lineMayContainArtifactRecord(line)) {
        continue;
      }
      for (const record of jsonl.parseLineTolerant<ChatRecord>(
        line,
        filePath,
      )) {
        if (record.sessionId !== sessionId || !isSessionArtifactRecord(record))
          continue;
        for (const artifact of rebuildSessionArtifactSnapshot(
          [record],
          sessionId,
        )?.artifacts ?? []) {
          const id = getWebPreviewSnapshotId(artifact);
          if (id) artifacts.set(id, artifact);
        }
      }
    }
  } catch {
    // Unreadable history must not prevent deleting the session. Keep files
    // whose ownership cannot be established instead of scanning other projects.
  } finally {
    lines?.close();
    if (stream && !stream.closed) {
      const closed = finished(stream, { cleanup: true }).catch(() => undefined);
      if (!stream.destroyed) {
        stream.destroy();
      }
      await closed;
    }
  }
  return [...artifacts.values()];
}
