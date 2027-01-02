/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const log = createDebugLogger('CHAT_RECORDING_ASYNC_INIT');
type Cfg = Pick<Config, 'getFirstTurnYieldGate' | 'storage'>;
export type FlushableChatRecording = {
  hasDeferredInitialWrite?(): boolean;
  flush(): Promise<void>;
};
export const plan = (c: Cfg, id: string) =>
  c.getFirstTurnYieldGate?.()?.isArmed()
    ? path.join(c.storage.getProjectDir(), 'chats', `${id}.jsonl`)
    : void 0;
export const prepDir = (f: string, cached?: string) =>
  cached === f
    ? Promise.resolve()
    : fsp.mkdir(path.dirname(f), { recursive: true });
export async function createFile(f: string, retried = false): Promise<void> {
  try {
    await fsp.writeFile(f, '', { flag: 'wx', encoding: 'utf8' });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return;
    if (code === 'ENOENT' && !retried) {
      await prepDir(f);
      return createFile(f, true);
    }
    throw new Error(`Failed to create ${f}: ${String(e)}`);
  }
}
export async function drain(getTail: () => Promise<void>): Promise<void> {
  for (let t = getTail(); ; t = getTail()) {
    await t;
    if (getTail() === t) break;
  }
}
/**
 * Drains the deferred initial JSONL flush before tool execution or transcript
 * inspection. Absorbing initial flush errors matches standard
 * `ChatRecordingService` best-effort semantics so transcript disk failures do
 * not abort active tool execution.
 */
export const flushDeferredRecordingBarrier = (
  r?: FlushableChatRecording | null,
) =>
  r?.hasDeferredInitialWrite?.()
    ? r.flush().catch((e) => log.warn(String(e)))
    : Promise.resolve();
