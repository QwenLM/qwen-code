/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { diffLines, structuredPatch } from 'diff';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { MAX_DIFF_SIZE_BYTES } from '../utils/gitDiff.js';
import {
  encodeTextFileContentAsync,
  type CoreWriteTextFileRequest,
} from './fileSystemService.js';

interface Edit {
  before: string | null;
  after: string | null;
  // The actual result can include outside edits that must never become ours.
  codeOnly?: { targetPromptId: string; resultHash: string | null };
}

export type TurnEdits = Record<string, Edit | null>;
export type RecordFileEdit = (
  before: string | null,
  after: string,
  meta: CoreWriteTextFileRequest['_meta'],
) => Promise<void>;

const MAX_RANGES = 64;
const DIFF_TIMEOUT_MS = 100;
const digest = (bytes: Buffer | null) =>
  bytes && createHash('sha256').update(bytes).digest('hex');

async function readRegular(path: string) {
  const stats = await lstat(path);
  if (!stats.isFile()) throw new Error('Expected a regular file');
  return readFile(path);
}

function lines(bytes: Buffer) {
  if (!isUtf8(bytes) || bytes.includes(0) || bytes.length > MAX_DIFF_SIZE_BYTES)
    throw new Error('Not a supported text file');
  return bytes.toString().split(/(?<=\n)/);
}

// Tool input can be normalized (mixed EOLs, Windows batch files). Always
// bind the first edit to the raw checkpoint, never to re-encoded input.
export async function describeEdit(
  path: string,
  before: string | null,
  after: string,
  meta: CoreWriteTextFileRequest['_meta'],
  previous: Edit | null | undefined,
  backupPath: string | null,
) {
  const input =
    before === null
      ? null
      : await encodeTextFileContentAsync(path, before, meta);
  const output = await encodeTextFileContentAsync(path, after, meta);
  if (previous !== undefined) {
    if (!previous || previous.after !== digest(input))
      throw new Error('Discontinuous edits');
    return { edit: { before: previous.before, after: digest(output) }, output };
  }
  const original = backupPath === null ? null : await readRegular(backupPath);
  if (
    !same(original, input) &&
    (!original ||
      !input ||
      !isUtf8(original) ||
      !isUtf8(input) ||
      original.toString().replaceAll('\r\n', '\n') !==
        input.toString().replaceAll('\r\n', '\n'))
  )
    throw new Error('Stale file backup');
  return { edit: { before: digest(original), after: digest(output) }, output };
}

// Only invoked for external changes. Never relocate a hunk onto a nearby
// matching block. Retain all bytes outside the verified context.
function reverse(current: Buffer, original: Buffer, output: Buffer) {
  const source = lines(current);
  const backup = lines(original);
  const written = lines(output);
  const live = current.toString();
  const text = output.toString();
  const patch = structuredPatch(
    'after',
    'before',
    text,
    original.toString(),
    undefined,
    undefined,
    { context: 3, timeout: DIFF_TIMEOUT_MS },
  );
  if (!patch?.hunks.length || patch.hunks.length > MAX_RANGES)
    throw new Error('Unsupported patch');
  const result: string[] = [];
  let cursor = 0;
  for (const hunk of patch.hunks) {
    const start = hunk.oldStart - 1;
    const end = start + hunk.oldLines;
    const segment = written.slice(start, end).join('');
    const replacement = backup
      .slice(hunk.newStart - 1, hunk.newStart - 1 + hunk.newLines)
      .join('');
    if (
      !segment ||
      source.slice(start, end).join('') !== segment ||
      text.indexOf(segment) !== text.lastIndexOf(segment) ||
      live.indexOf(segment) !== live.lastIndexOf(segment) ||
      (end < source.length && replacement && !replacement.endsWith('\n'))
    )
      throw new Error('Ambiguous file edit');
    result.push(source.slice(cursor, start).join(''), replacement);
    cursor = end;
  }
  return Buffer.from(result.join('') + source.slice(cursor).join(''));
}

interface RewindStep {
  edit?: Edit;
  backupPath: string | null;
  afterPath: string | null;
}

async function readOriginal(step: RewindStep) {
  const bytes =
    step.backupPath === null ? null : await readRegular(step.backupPath);
  if (step.edit && digest(bytes) !== step.edit.before)
    throw new Error('Backup mismatch');
  return bytes;
}

async function undo(
  current: Buffer | null,
  original: Buffer | null,
  { edit, afterPath }: RewindStep,
) {
  if (!edit || edit.before === edit.after || same(original, current))
    return current;
  if (digest(current) === edit.after) return original;
  if (!current || !original || !afterPath) throw new Error('File changed');
  const output = await readRegular(afterPath);
  if (digest(output) !== edit.after) throw new Error('Output mismatch');
  return reverse(current, original, output);
}

function same(a: Buffer | null, b: Buffer | null) {
  return a === b || (a !== null && b !== null && a.equals(b));
}

// Adjacent tool writes cancel or combine. A gap belongs to another writer,
// so never merge across it or match an arbitrary intermediate version.
async function undoWrites(current: Buffer | null, steps: RewindStep[]) {
  for (let i = 0; i < steps.length; i++) {
    const newest = steps[i];
    if (!newest.edit) continue;
    let oldest = newest;
    while (
      steps[i + 1]?.edit &&
      steps[i + 1].edit?.after === oldest.edit?.before
    )
      oldest = steps[++i];
    const original = await readOriginal(oldest);
    current = await undo(current, original, {
      ...newest,
      edit: { before: digest(original), after: newest.edit.after },
    });
  }
  return current;
}

// Compute what this session owns independently of the live workspace.
// This also works when conversation truncation removes the last checkpoint.
export async function projectRewind([latest, ...earlier]: RewindStep[]) {
  const base = await readOriginal(latest);
  const projected = await undoWrites(base, earlier);
  return {
    base,
    projected,
    change: { before: digest(base), after: digest(projected) },
  };
}

export async function planFileRewind(filePath: string, steps: RewindStep[]) {
  const current = await readRegular(filePath).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    },
  );
  const latest = steps[0];
  if (steps.at(-1)?.edit?.before === digest(current)) return;
  const result = await undoWrites(current, steps);
  if (same(current, result)) return;
  const { base, projected, change } = await projectRewind(steps);
  if (!same(result, projected)) {
    const start = await undo(current, base, latest);
    const restored = same(base, projected)
      ? result
      : result && base && projected
        ? reverse(result, base, projected)
        : undefined;
    if (restored === undefined || !same(restored, start))
      throw new Error('Cannot preserve independent file changes');
  }

  const createMode =
    !current && latest.backupPath
      ? (await lstat(latest.backupPath)).mode & 0o777
      : undefined;
  const assertCanCommit = () => {
    if (
      !current ||
      !lstatSync(filePath).isFile() ||
      !readFileSync(filePath).equals(current)
    )
      throw new Error('File changed during rewind');
  };
  return {
    filePath,
    change,
    projected,
    resultHash: digest(result),
    // Execution only needs the verified bytes, not preview statistics.
    diff: () =>
      diffLines(result?.toString() ?? '', current?.toString() ?? '', {
        timeout: DIFF_TIMEOUT_MS,
      }),
    async apply() {
      if (result === null) {
        assertCanCommit();
        unlinkSync(filePath);
      } else if (!current) {
        await writeFile(filePath, result, { flag: 'wx', mode: createMode });
      } else {
        await atomicWriteFile(filePath, result, {
          noFollow: true,
          assertCanCommit,
        });
      }
    },
  };
}
