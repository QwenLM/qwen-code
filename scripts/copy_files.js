#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Copyright 2025 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  copyRunnerAssets,
  writeBundledSkillsManifest,
} from './copy_bundle_assets.js';

const extensionsToCopy = ['.md', '.json', '.sb'];

const EXCLUDED_SKILL_BUNDLE_DIRS = new Set([
  'skills/bundled/browser-use',
  'skills/bundled/computer-use',
]);

function isBundledSkillDesignDoc(normalizedPath) {
  // DESIGN.md files are maintainer design narratives, not runtime inputs
  // (see copy_bundle_assets.js); the transpiled build loads bundled skills
  // from dist/src/, so they must stay out of it too.
  return (
    normalizedPath.startsWith('skills/bundled/') &&
    path.basename(normalizedPath) === 'DESIGN.md'
  );
}

function copyFilesRecursive(source, target, rootSourceDir) {
  if (!fs.existsSync(target)) {
    fs.mkdirSync(target, { recursive: true });
  }

  const items = fs.readdirSync(source, { withFileTypes: true });

  for (const item of items) {
    const sourcePath = path.join(source, item.name);
    const targetPath = path.join(target, item.name);
    const relativePath = path.relative(rootSourceDir, sourcePath);
    const normalizedPath = relativePath.replace(/\\/g, '/');

    if (item.isDirectory()) {
      if (EXCLUDED_SKILL_BUNDLE_DIRS.has(normalizedPath)) continue;
      copyFilesRecursive(sourcePath, targetPath, rootSourceDir);
    } else {
      const ext = path.extname(item.name);
      if (
        extensionsToCopy.includes(ext) &&
        !isBundledSkillDesignDoc(normalizedPath)
      ) {
        fs.copyFileSync(sourcePath, targetPath);
      }
    }
  }
}

function pruneStaleCopiedFiles(sourceDir, targetDir) {
  if (!fs.existsSync(targetDir)) return;
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const targetPath = path.join(dir, item.name);
      const relativePath = path.relative(targetDir, targetPath);
      const sourcePath = path.join(sourceDir, relativePath);
      const normalizedSourcePath = relativePath.replace(/\\/g, '/');

      if (item.isDirectory()) {
        walk(targetPath);
        try {
          if (fs.readdirSync(targetPath).length === 0) fs.rmdirSync(targetPath);
        } catch {
          // Ignore races/removal errors for empty-directory cleanup.
        }
        continue;
      }
      if (!extensionsToCopy.includes(path.extname(item.name))) continue;
      if (
        isBundledSkillDesignDoc(normalizedSourcePath) ||
        !fs.existsSync(sourcePath)
      ) {
        fs.rmSync(targetPath, { force: true });
      }
    }
  };
  walk(targetDir);
}

export function copyFiles({ root = process.cwd() } = {}) {
  const packageName = path.basename(root);
  const sourceDir = path.join(root, 'src');
  // Serve compiles src/ into dist/ rather than dist/src/, and looks for its
  // assets beside the compiled modules.
  const targetDir =
    packageName === 'serve'
      ? path.join(root, 'dist')
      : path.join(root, 'dist', 'src');

  if (!fs.existsSync(sourceDir)) {
    console.error(`Source directory ${sourceDir} not found.`);
    process.exit(1);
  }

  for (const name of ['browser-use', 'computer-use']) {
    fs.rmSync(path.join(targetDir, 'skills/bundled', name), {
      recursive: true,
      force: true,
    });
  }
  copyFilesRecursive(sourceDir, targetDir, sourceDir);
  pruneStaleCopiedFiles(sourceDir, targetDir);

  const bundledSkillsTarget = path.join(targetDir, 'skills', 'bundled');
  if (fs.existsSync(bundledSkillsTarget)) {
    writeBundledSkillsManifest(bundledSkillsTarget);
  }

  if (packageName === 'cli') {
    const runnerSource = path.resolve(
      root,
      '..',
      '..',
      'scripts',
      'ci',
      'ephemeral-runner',
    );
    copyRunnerAssets(
      path.join(root, 'dist'),
      fs.existsSync(runnerSource) ? runnerSource : undefined,
    );

    // Copy example extensions into the bundle.
    const examplesSource = path.join(
      sourceDir,
      'commands',
      'extensions',
      'examples',
    );
    const examplesTarget = path.join(
      targetDir,
      'commands',
      'extensions',
      'examples',
    );
    fs.rmSync(examplesTarget, { recursive: true, force: true });
    if (fs.existsSync(examplesSource)) {
      fs.cpSync(examplesSource, examplesTarget, { recursive: true });
    }
  }
  if (packageName === 'serve') {
    const localesTarget = path.join(targetDir, 'support', 'i18n', 'locales');
    fs.rmSync(localesTarget, { recursive: true, force: true });
    fs.cpSync(
      path.join(sourceDir, 'support', 'i18n', 'locales'),
      localesTarget,
      { recursive: true },
    );
  }

  console.log('Successfully copied files.');
}

if (isDirectRun()) {
  copyFiles();
}

function isDirectRun() {
  return process.argv[1]
    ? fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
    : false;
}
