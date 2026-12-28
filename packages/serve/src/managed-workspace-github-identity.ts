/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { workspaceFileDirectories } from './managed-workspace-files.js';
import { readGitHubRepoIdentity } from './managed-workspace-github-repo.js';

function fields(value: unknown, names: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== names.length ||
    !names.every((name) => Object.hasOwn(value, name))
  ) {
    throw new Error();
  }
  return value as Record<string, unknown>;
}

class UnstableIdentityError extends Error {}

function absolute(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !value.includes('\0') &&
    path.isAbsolute(value) &&
    path.resolve(value) === value
  );
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function probe() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const source = new TextDecoder('utf-8', { fatal: true }).decode(
    Buffer.concat(chunks),
  );
  const request = fields(JSON.parse(source), [
    'protocolVersion',
    'operation',
    'nodeId',
    'root',
    'stateDirectory',
    'allowedRoots',
    'cwdRelative',
    'localRootIdentity',
    'github',
  ]);
  const { root, stateDirectory, allowedRoots, nodeId, cwdRelative } = request;
  const { device, inode } = fields(request['localRootIdentity'], [
    'device',
    'inode',
  ]);
  const github = fields(request['github'], ['protocolVersion', 'operation']);
  if (
    request['protocolVersion'] !== 1 ||
    request['operation'] !== 'probe' ||
    github['protocolVersion'] !== 1 ||
    github['operation'] !== 'listIdentity' ||
    typeof nodeId !== 'string' ||
    !/^[a-zA-Z0-9_.:-]{1,512}$/.test(nodeId) ||
    typeof cwdRelative !== 'string' ||
    typeof device !== 'string' ||
    !/^\d+$/.test(device) ||
    typeof inode !== 'string' ||
    !/^\d+$/.test(inode) ||
    !absolute(root) ||
    !absolute(stateDirectory) ||
    within(root, stateDirectory) ||
    within(stateDirectory, root) ||
    !Array.isArray(allowedRoots) ||
    !allowedRoots.every(absolute) ||
    !allowedRoots.some((allowed) => within(allowed, root))
  ) {
    throw new Error();
  }

  const dirs = await workspaceFileDirectories(
    root,
    cwdRelative,
    { device, inode },
    undefined,
    false,
  );
  const env = {
    PATH: process.env['PATH'],
    HOME: process.env['HOME'],
    GIT_CEILING_DIRECTORIES: path.dirname(root),
  };
  const first = await readGitHubRepoIdentity(root, dirs, env);
  // A failed read can mean a permanent policy rejection (409). Only two
  // valid, conflicting identities establish retryable instability (503).
  const second = await readGitHubRepoIdentity(root, dirs, env);
  if (first.key !== second.key) throw new UnstableIdentityError();
  return first.key;
}

try {
  const key = await probe();
  const github = { protocolVersion: 1, kind: 'ok', key };
  process.stdout.write(
    `${JSON.stringify({ protocolVersion: 1, ok: true, result: { github } })}\n`,
  );
} catch (error) {
  const envelope =
    error instanceof UnstableIdentityError
      ? { protocolVersion: 1, ok: false, code: 'unstable' }
      : { protocolVersion: 1, ok: false };
  process.stdout.write(`${JSON.stringify(envelope)}\n`);
}
