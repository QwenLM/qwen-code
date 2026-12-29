/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildRuntimeEnvironment,
  preResolveHomeEnvOverrides,
} from '@qwen-code/settings/config/environment.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';

export function readSkydiveSettings() {
  preResolveHomeEnvOverrides();
  const directory = process.cwd();
  const initial = readSettingsSnapshot(directory, {
    environment: process.env,
    workspaceTrusted: false,
  }).merged;
  const env = buildRuntimeEnvironment(initial, directory, process.env, false);
  const settings = readSettingsSnapshot(directory, {
    environment: env.effectiveEnv,
    workspaceTrusted: false,
  }).merged;
  return { env, settings };
}

export async function readBoundedBody(
  stream: AsyncIterable<Uint8Array>,
  limit: number,
): Promise<string> {
  const parts: Uint8Array[] = [];
  for await (const bytes of stream) {
    limit -= bytes.length;
    if (limit < 0) throw new Error();
    parts.push(bytes);
  }
  return Buffer.concat(parts).toString('utf8');
}

async function readRequest(limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin.iterator({
    destroyOnReturn: false,
  })) {
    const bytes: Buffer = chunk;
    const newline = bytes.indexOf(10);
    const part = newline === -1 ? bytes : bytes.subarray(0, newline);
    limit -= part.length;
    if (limit < 0 || (newline >= 0 && newline !== bytes.length - 1))
      throw new Error();
    chunks.push(part);
    if (newline >= 0) {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
  }
  return undefined;
}

export async function runSkydiveWorker(
  requestBytes: number,
  errorMessage: string,
  run: (pipe: {
    receive: () => Promise<unknown>;
    send: (output: object) => void;
    signal: AbortSignal;
  }) => Promise<void>,
) {
  if (process.env['QWEN_CODE_DESKTOP'] !== '1') return;
  const cancelled = new AbortController();
  const cancel = () => cancelled.abort();
  const send = (output: object) => {
    if (!cancelled.signal.aborted)
      process.stdout.write(`${JSON.stringify(output)}\n`);
  };
  process.stdin.once('end', cancel);
  try {
    if (process.env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0') throw new Error();
    await run({
      async receive() {
        const request = await readRequest(requestBytes);
        process.stdin.once('data', cancel);
        process.stdin.resume();
        return request;
      },
      send,
      signal: cancelled.signal,
    });
  } catch {
    send({ kind: 'error', message: errorMessage });
  } finally {
    process.stdin.removeListener('end', cancel);
    process.stdin.removeListener('data', cancel);
    process.stdin.pause();
  }
}
