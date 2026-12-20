/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const excludeMutationTails = new Map<string, Promise<void>>();

async function canonicalLockKey(excludePath: string): Promise<string> {
  const resolved = path.resolve(excludePath);
  const pending: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return pending.length > 0 ? path.join(real, ...pending.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      pending.push(path.basename(current));
      current = parent;
    }
  }
}

export async function withExcludeMutationLock<T>(
  excludePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = await canonicalLockKey(excludePath);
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
