/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat } from 'node:fs/promises';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';

export const SESSION_ATTACHMENTS_ROOT_ENV =
  'QWEN_SERVE_SESSION_ATTACHMENTS_ROOT';

export function defaultSessionAttachmentsRoot(
  workspace: string,
  runtimeBaseDir: string,
): string {
  return path.join(
    new Storage(workspace, runtimeBaseDir).getProjectTempDir(),
    'attachments',
  );
}

export function resolveConfiguredSessionAttachmentsRoot(
  configured: string,
): string {
  const expanded =
    configured === '~'
      ? homedir()
      : configured.startsWith('~/') || configured.startsWith('~\\')
        ? path.join(
            homedir(),
            ...configured
              .slice(2)
              .split(/[/\\]+/)
              .filter(Boolean),
          )
        : configured;
  return path.resolve(process.cwd(), expanded);
}

export function sessionAttachmentsRoots(
  workspace: string,
  runtimeBaseDir: string,
  configured: string | undefined,
): { root: string; fallback?: string } {
  const defaultRoot = defaultSessionAttachmentsRoot(workspace, runtimeBaseDir);
  if (!configured) return { root: defaultRoot };
  const projectHash = path.basename(path.dirname(defaultRoot));
  return {
    root: path.join(
      resolveConfiguredSessionAttachmentsRoot(configured),
      projectHash,
      'attachments',
    ),
    fallback: defaultRoot,
  };
}

export async function resolveVideoAttachment(
  config: Config,
  sessionId: string,
  ref: string,
): Promise<string | undefined> {
  if (sessionId !== config.getSessionId()) return undefined;
  const roots = sessionAttachmentsRoots(
    config.getTargetDir(),
    config.storage.getRuntimeBaseDir(),
    process.env[SESSION_ATTACHMENTS_ROOT_ENV]?.trim(),
  );
  const name = ref.startsWith('attachment:')
    ? ref.slice('attachment:'.length)
    : path.basename(ref);
  if (
    !name ||
    name !== path.basename(name) ||
    name === '.' ||
    name === '..' ||
    name.includes('\\')
  )
    return undefined;
  for (const root of [roots.root, roots.fallback]) {
    if (!root) continue;
    const directory = path.join(
      root,
      'session-' + encodeURIComponent(sessionId),
    );
    const file = path.join(directory, name);
    if (!ref.startsWith('attachment:') && path.resolve(ref) !== file) continue;
    Storage.assertPathWithinDirectory(file, root, 'Invalid attachment path.');
    if (
      (await lstat(directory).catch(() => undefined))?.isDirectory() &&
      (await lstat(file).catch(() => undefined))?.isFile()
    )
      return file;
  }
  return undefined;
}
