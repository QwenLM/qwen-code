/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { workspaceIdentity } from './personal-worker-git-legacy.js';
import {
  isWorkspaceFilePath,
  readWorkspaceFiles,
} from '@qwen-code/serve/managed-workspace-files.js';
import { evaluateDirectoryAccess } from './personal-worker-policy.js';

let activeReads = 0;

function relative(value: unknown) {
  return (
    isWorkspaceFilePath(value) &&
    !/^[a-zA-Z]:/.test(value) &&
    (process.platform !== 'win32' || !value.includes(':'))
  );
}

function validRequest(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { protocolVersion, operation, ...fields } = value as Record<
    string,
    unknown
  >;
  if (protocolVersion !== 1) return false;
  const keys = Object.keys(fields);
  if (operation === 'read')
    return keys.length === 1 && relative(fields['path']);
  return (
    operation === 'query' &&
    fields['query'] === '' &&
    (fields['directory'] === '.' || relative(fields['directory'])) &&
    typeof fields['scopeRevision'] === 'string' &&
    /^[a-f0-9]{64}$/.test(fields['scopeRevision']) &&
    (keys.length === 3 ||
      (keys.length === 4 && typeof fields['cursor'] === 'string'))
  );
}

export async function readPersonalWorkspaceFiles(
  body: Record<string, unknown> | null,
  allowedRoots: readonly string[],
) {
  const root = body?.['canonicalRoot'];
  const cwd = body?.['cwdRelative'];
  const request = body?.['files'];
  if (
    body?.['protocolVersion'] !== 1 ||
    typeof root !== 'string' ||
    typeof cwd !== 'string' ||
    (cwd !== '.' && !relative(cwd)) ||
    !validRequest(request)
  ) {
    return { status: 400, body: {}, errorCode: 'invalid_request' };
  }
  if (activeReads >= 4) {
    return { status: 503, body: {}, errorCode: 'workspace_files_busy' };
  }
  activeReads++;
  const denied = {
    status: 409,
    body: {},
    errorCode: 'workspace_file_unavailable',
  };
  try {
    const before = await evaluateDirectoryAccess(root, allowedRoots);
    if (!before.allowed || before.canonicalPath !== root) return denied;
    const identity = await workspaceIdentity(root);
    if (identity.markerId !== body['markerId']) return denied;
    const files = await readWorkspaceFiles(root, cwd, request, identity);
    const after = await evaluateDirectoryAccess(root, allowedRoots);
    if (
      !after.allowed ||
      after.canonicalPath !== root ||
      (await workspaceIdentity(root)).markerId !== identity.markerId
    )
      return denied;
    delete files['maxUploadBytes'];
    delete files['maxEditBytes'];
    return { status: 200, body: { files } };
  } catch {
    return denied;
  } finally {
    activeReads--;
  }
}
