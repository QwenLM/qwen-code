/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import semver from 'semver';
import type { ManagedRuntimeTarget } from '../utils/managed-runtime-target.js';

function runtimePath(root: string) {
  return path.join(root, 'lib', 'managed-runtime');
}

export function managedBundleIdentity(root: string, target: string) {
  const manifest = path.join(root, 'manifest.json');
  const runtime = runtimePath(root);
  const directories = [root, path.join(root, 'lib'), runtime].map(
    (directory) => {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory())
        throw new Error(`Invalid managed-local directory: ${directory}`);
      return [stat.dev, stat.ino, stat.birthtimeMs];
    },
  );
  if (!fs.lstatSync(manifest).isFile())
    throw new Error('Invalid managed-local manifest');
  const text = fs.readFileSync(manifest, 'utf8');
  const data = JSON.parse(text) as Record<string, unknown>;
  if (
    data['name'] !== '@qwen-code/qwen-code' ||
    data['target'] !== target ||
    data['runtime'] !== 'node' ||
    data['managedLocal'] !== true ||
    data['flavor'] !== undefined ||
    typeof data['version'] !== 'string' ||
    !semver.valid(data['version'])
  ) {
    throw new Error('Invalid managed-local installation');
  }
  const jar = fs.lstatSync(path.join(runtime, 'server.jar'));
  if (!jar.isFile()) throw new Error('Invalid managed-local server.jar');
  return JSON.stringify([directories, text, jar.dev, jar.ino, jar.ctimeMs]);
}

export function validateManagedBackup(root: string, target: string) {
  const backup = `${root}.old`;
  if (fs.lstatSync(backup, { throwIfNoEntry: false })) {
    managedBundleIdentity(backup, target);
  }
}

export async function stageManagedBundle(
  source: string,
  staged: string,
  dedicated: boolean,
  runtimeTarget: ManagedRuntimeTarget,
) {
  const manifest = path.join(staged, 'manifest.json');
  const data = JSON.parse(fs.readFileSync(manifest, 'utf8')) as Record<
    string,
    unknown
  >;
  const destination = runtimePath(staged);
  const { stageBundledRuntime, verifyBundledRuntime } = await import(
    '@qwen-code/serve/managed-local-update.js'
  );
  if (dedicated) {
    if (data['managedLocal'] !== true)
      throw new Error('Missing managed-local archive marker');
    await verifyBundledRuntime(destination, runtimeTarget);
  } else {
    if (
      data['managedLocal'] ||
      fs.lstatSync(destination, { throwIfNoEntry: false })
    ) {
      throw new Error('Unexpected managed payload in Node archive');
    }
    await stageBundledRuntime(runtimePath(source), destination, runtimeTarget);
    data['managedLocal'] = true;
    fs.writeFileSync(manifest, `${JSON.stringify(data, null, 2)}\n`);
  }
}
