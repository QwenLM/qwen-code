/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as jsonl from '../utils/jsonl-utils.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  readSessionCwdSidecarWithStatus,
  sessionCwdSidecarPath,
} from './session-cwd-sidecar.js';

export type ProjectSessionHeadReadResult =
  | { status: 'readable'; head: ChatRecord }
  | { status: 'absent' }
  | { status: 'invalid' }
  | { status: 'unreadable'; error: unknown };

export type SessionRecordedCwdReadResult =
  | { status: 'found'; cwd: string }
  | { status: 'absent' }
  | { status: 'unreadable' };

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function readProjectSessionHeadResult(
  sessionId: string,
  filePath: string,
  belongsToCurrentProject: (sessionId: string, cwd: string) => Promise<boolean>,
  warn: (message: string) => void,
): Promise<ProjectSessionHeadReadResult> {
  try {
    const records = await jsonl.readLines<ChatRecord>(filePath, 1);
    if (records.length === 0) {
      try {
        fs.lstatSync(filePath);
      } catch (error) {
        if (isMissingPathError(error)) {
          return { status: 'absent' };
        }
        warn(`readProjectSessionHead: failed to read ${filePath}: ${error}`);
        return { status: 'unreadable', error };
      }
      return { status: 'invalid' };
    }
    const firstRecord = records[0];
    if (
      typeof firstRecord.sessionId !== 'string' ||
      typeof firstRecord.cwd !== 'string' ||
      firstRecord.sessionId.toLowerCase() !== sessionId.toLowerCase() ||
      !(await belongsToCurrentProject(sessionId, firstRecord.cwd))
    ) {
      return { status: 'invalid' };
    }
    return { status: 'readable', head: firstRecord };
  } catch (error) {
    if (isMissingPathError(error)) {
      return { status: 'absent' };
    }
    warn(`readProjectSessionHead: failed to read ${filePath}: ${error}`);
    return { status: 'unreadable', error };
  }
}

export async function readSessionRecordedCwdEvidence(input: {
  sessionId: string;
  chatsDir: string;
  readProjectHead: () => Promise<ProjectSessionHeadReadResult>;
}): Promise<SessionRecordedCwdReadResult> {
  const cwdSidecar = readSessionCwdSidecarWithStatus(
    sessionCwdSidecarPath(input.chatsDir, input.sessionId),
  );
  if (cwdSidecar.status === 'found') {
    return { status: 'found', cwd: cwdSidecar.sidecar.cwd };
  }
  const head = await input.readProjectHead();
  if (head.status === 'readable') {
    const cwd = head.head.cwd;
    return typeof cwd === 'string'
      ? { status: 'found', cwd }
      : { status: 'unreadable' };
  }
  if (cwdSidecar.status === 'unreadable' || head.status !== 'absent') {
    return { status: 'unreadable' };
  }
  return { status: 'absent' };
}
