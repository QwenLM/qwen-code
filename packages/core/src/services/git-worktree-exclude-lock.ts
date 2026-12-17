/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';

const excludeMutationTails = new Map<string, Promise<void>>();

export async function withExcludeMutationLock<T>(
  excludePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(excludePath);
  const previous = excludeMutationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const settled = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => settled);
  excludeMutationTails.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (excludeMutationTails.get(key) === tail) {
      excludeMutationTails.delete(key);
    }
  }
}
