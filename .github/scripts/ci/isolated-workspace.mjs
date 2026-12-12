/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getWorkspacePackageJsonPaths } from '../../../scripts/workspaces.js';

// A graph leaf alone is insufficient: no-AK, the CLI bundle and Web Shell
// also load some workspaces by path. Only include audited standalone sources.
const leaves = [
  'packages/channels/aone',
  'packages/channels/msteams',
  'packages/chrome-extension',
  'packages/vscode-ide-companion',
];

export function isolatedWorkspace(files, root) {
  // The compare API returns at most 300 files, even with pagination.
  if (!Array.isArray(files) || !files.length || files.length >= 300) return '';
  const dir = leaves.find((leaf) =>
    files.every(({ status, filename, previous_filename: previous }) => {
      const local = (path) =>
        typeof path === 'string' &&
        path.startsWith(leaf + '/src/') &&
        !path.endsWith('/package.json');
      return (
        local(filename) &&
        (status === 'renamed'
          ? local(previous)
          : ['modified', 'removed', 'added'].includes(status))
      );
    }),
  );
  if (!dir) return '';

  // Only trusted base manifests participate. The pnpm workspace list is
  // mirrored in package.json and checked for parity in workspaces.test.js.
  const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
  const manifests = getWorkspacePackageJsonPaths(
    root,
    read('package.json').workspaces,
  );
  if (!manifests.includes(dir + '/package.json')) return '';
  const { name, scripts } = read(dir + '/package.json');
  if (!name || !scripts?.build || !scripts['test:ci']) return '';
  for (const file of ['package.json', ...manifests]) {
    const pkg = read(file);
    if (
      [
        pkg.dependencies,
        pkg.devDependencies,
        pkg.peerDependencies,
        pkg.optionalDependencies,
      ].some((deps) => deps && Object.hasOwn(deps, name))
    )
      return '';
  }
  return dir;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
  console.log(isolatedWorkspace(JSON.parse(readFileSync(0, 'utf8')), root));
}
