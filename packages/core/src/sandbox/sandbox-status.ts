/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { closeSync, constants, openSync, readSync, unlinkSync } from 'node:fs';

export type SandboxStatus =
  | { state: 'confirmed'; exitCode: number }
  | {
      state: 'unconfirmed';
      /**
       * True when backend evidence proves the payload exited. False proves
       * setup failed before exec. Absence remains unknown and must not be
       * interpreted as proof that the payload did not run.
       */
      payloadExitObserved?: boolean;
    }
  | { state: 'interrupted'; namespaceStopped?: true }
  | { state: 'running' };

export const MAX_STATUS_BYTES = 16 * 1024;

// Bun's Linux child_process.spawn drops extra pipe stdio entries (fd >= 3),
// whereas an inherited file descriptor works across both Node and Bun.
// Unlinking right after open keeps the backing inode private and leak-free.
export function openStatusWireFd(statusPath: string): number {
  const wirePath = `${statusPath}.wire`;
  const wireFd = openSync(
    wirePath,
    constants.O_RDWR |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW |
      constants.O_APPEND,
    0o600,
  );
  try {
    unlinkSync(wirePath);
  } catch (error) {
    closeSync(wireFd);
    throw error;
  }
  return wireFd;
}

export function readStatusWireFd(wireFd: number): string | undefined {
  try {
    const buffer = Buffer.alloc(MAX_STATUS_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const read = readSync(
        wireFd,
        buffer,
        bytes,
        buffer.length - bytes,
        bytes,
      );
      if (read === 0) break;
      bytes += read;
    }
    if (bytes > MAX_STATUS_BYTES) return undefined;
    return buffer.subarray(0, bytes).toString('utf8');
  } catch {
    return undefined;
  } finally {
    closeSync(wireFd);
  }
}

export function sandboxStatusError(status: SandboxStatus): Error | undefined {
  if (status.state === 'unconfirmed') {
    if (status.payloadExitObserved === false) {
      return new Error(
        'Sandbox payload did not run: setup failed before execution (the sandbox runner or payload binary may be missing).',
      );
    }
    return new Error(
      'Sandbox execution status could not be confirmed. The command may have run; do not automatically retry it.',
    );
  }
  if (status.state === 'interrupted') {
    return new Error('Sandbox execution was interrupted.');
  }
  return undefined;
}
