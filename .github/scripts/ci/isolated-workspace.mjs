/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspacePackageJsonPaths } from '../../../scripts/workspaces.js';
import { isInertMarkdownFile } from './classify-profile.mjs';

// A graph leaf alone is insufficient: no-AK, the CLI bundle and Web Shell
// also load some workspaces by path. Only include audited standalone sources.
const leaves = [
  'packages/channels/aone',
  'packages/channels/msteams',
  'packages/chrome-extension',
  'packages/vscode-ide-companion',
];

const WEB_SHELL_DIR = 'packages/web-shell';
// Read directly by scripts/tests/qwen-triage-workflow.test.js, which is
// excluded from the scoped web-shell unit run to avoid its ~145s wall time.
const WEB_SHELL_FULL_CI_FILES = new Set([
  'packages/web-shell/client/styles/globals.css',
  'packages/web-shell/client/pwa-registration.ts',
  'packages/web-shell/client/sw.js',
]);
const WEB_SHELL_AUDITED_CONSUMERS = new Set([
  'package.json',
  'packages/web-templates/package.json',
  'packages/vscode-ide-companion/package.json',
]);
const WEB_TEMPLATES_AUDITED_CONSUMERS = new Set([
  'package.json',
  'packages/cli/package.json',
  'packages/serve/package.json',
]);
const VALID_CHANGE_STATUSES = new Set([
  'added',
  'modified',
  'removed',
  'renamed',
]);

function isValidEntry(entry, predicate) {
  const { status, filename, previous_filename: previous } = entry ?? {};
  if (!VALID_CHANGE_STATUSES.has(status)) return false;
  return (
    predicate(filename) && (status === 'renamed' ? predicate(previous) : true)
  );
}

function isInertDocsEntry(entry) {
  if (!VALID_CHANGE_STATUSES.has(entry?.status)) return false;
  if (typeof entry?.filename !== 'string') return false;
  if (entry.status === 'renamed') {
    if (typeof entry.previous_filename !== 'string') return false;
    return (
      isInertMarkdownFile(entry.filename) &&
      isInertMarkdownFile(entry.previous_filename)
    );
  }
  return isInertMarkdownFile(entry.filename);
}

function manifestConsumers(read, manifests, packageName) {
  const consumers = [];
  for (const file of ['package.json', ...manifests]) {
    const pkg = read(file);
    if (
      [
        pkg.dependencies,
        pkg.devDependencies,
        pkg.peerDependencies,
        pkg.optionalDependencies,
      ].some((deps) => deps && Object.hasOwn(deps, packageName))
    ) {
      consumers.push(file);
    }
  }
  return consumers;
}

export function isolatedWorkspace(files, root) {
  // The compare API returns at most 300 files, even with pagination.
  if (!Array.isArray(files) || !files.length || files.length >= 300) return '';
  const codeFiles = files.filter((entry) => !isInertDocsEntry(entry));
  if (!codeFiles.length) return '';

  // Only trusted base manifests participate. The pnpm workspace list is
  // mirrored in package.json and checked for parity in workspaces.test.js.
  const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
  const manifests = getWorkspacePackageJsonPaths(
    root,
    read('package.json').workspaces,
  );

  const isWebShellClient = (path) =>
    typeof path === 'string' &&
    path.startsWith(WEB_SHELL_DIR + '/client/') &&
    !path.endsWith('/package.json') &&
    !WEB_SHELL_FULL_CI_FILES.has(path);

  const isWebShellE2ePath = (path) =>
    typeof path === 'string' && path.startsWith(WEB_SHELL_DIR + '/client/e2e/');

  // Pure web-shell E2E PRs do not need 1,976 web-shell unit tests or shard-1
  // no-AK; leave them to pr-test-scope.mjs (which skips unit + no-AK while
  // keeping test_build + web_shell_e2e_smoke).
  if (
    codeFiles.every((entry) => isValidEntry(entry, isWebShellClient)) &&
    !codeFiles.every((entry) => isValidEntry(entry, isWebShellE2ePath))
  ) {
    const requiredManifests = [
      WEB_SHELL_DIR + '/package.json',
      'packages/web-templates/package.json',
      'packages/vscode-ide-companion/package.json',
      'packages/cli/package.json',
    ];
    if (requiredManifests.some((m) => !manifests.includes(m))) return '';
    const webShell = read(WEB_SHELL_DIR + '/package.json');
    const webTemplates = read('packages/web-templates/package.json');
    const companion = read('packages/vscode-ide-companion/package.json');
    if (
      !webShell.name ||
      !webShell.scripts?.build ||
      !webShell.scripts['test:ci'] ||
      !webTemplates.name ||
      !companion.name ||
      !companion.scripts?.['test:ci']
    ) {
      return '';
    }
    const webShellConsumers = manifestConsumers(read, manifests, webShell.name);
    if (webShellConsumers.some((m) => !WEB_SHELL_AUDITED_CONSUMERS.has(m))) {
      return '';
    }
    const templateConsumers = manifestConsumers(
      read,
      manifests,
      webTemplates.name,
    );
    if (
      templateConsumers.some((m) => !WEB_TEMPLATES_AUDITED_CONSUMERS.has(m))
    ) {
      return '';
    }
    if (manifestConsumers(read, manifests, companion.name).length > 0) {
      return '';
    }
    return WEB_SHELL_DIR;
  }

  const dir = leaves.find((leaf) => {
    const local = (path) =>
      typeof path === 'string' &&
      path.startsWith(leaf + '/src/') &&
      !path.endsWith('/package.json');
    return codeFiles.every((entry) => isValidEntry(entry, local));
  });
  if (!dir) return '';

  if (!manifests.includes(dir + '/package.json')) return '';
  const { name, scripts } = read(dir + '/package.json');
  if (!name || !scripts?.build || !scripts['test:ci']) return '';
  if (manifestConsumers(read, manifests, name).length > 0) return '';
  return dir;
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
  console.log(isolatedWorkspace(JSON.parse(readFileSync(0, 'utf8')), root));
}
