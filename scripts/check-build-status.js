/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';

// --- Configuration ---
const packageDirs = ['cli', 'serve'].map((name) =>
  path.resolve('packages', name),
);
const warningsFilePath = process.env['QWEN_CODE_WARNINGS_FILE'];
// ---------------------

function clearWarningsFile() {
  if (!warningsFilePath) return;
  try {
    if (fs.existsSync(warningsFilePath)) {
      fs.unlinkSync(warningsFilePath);
    }
  } catch (err) {
    console.warn(
      `[Check Script] Warning: Could not delete previous warnings file: ${err.message}`,
    );
  }
}

function writeWarningsFile(content) {
  if (!warningsFilePath) return;
  try {
    fs.writeFileSync(warningsFilePath, content, { mode: 0o600 });
  } catch (err) {
    console.error(`[Check Script] Error writing warnings file: ${err.message}`);
  }
}

function getMtime(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs; // Use mtimeMs for higher precision
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null; // File doesn't exist
    }
    console.error(`Error getting stats for ${filePath}:`, err);
    process.exit(1); // Exit on unexpected errors getting stats
  }
}

function findSourceFiles(dir, allFiles = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules') {
      findSourceFiles(fullPath, allFiles);
    } else if (entry.isFile()) {
      allFiles.push(fullPath);
    }
  }
  return allFiles;
}

// stderr, not stdout: scripts/start.js runs this with `stdio: 'inherit'` in
// front of EVERY spawn, and start.js is a QWEN_CODE_CLI entry — its stdout is
// consumed by callers (`… review parse-args --stdin | tee plan.json` writes a
// file whose first line must be JSON, not a status message). Status and
// warnings are operator chatter; they belong on stderr with the rest.
console.error('Checking build status...');

// Clean up old warnings file before check
clearWarningsFile();

let newerSourceFileFound = false;
const warningMessages = []; // Collect warnings here

for (const packageDir of packageDirs) {
  const buildTimestampPath = path.join(packageDir, 'dist', '.last_build');
  const buildMtime = getMtime(buildTimestampPath);
  if (!buildMtime) {
    // If build is missing, write that as a warning and exit(0) so app can display it
    const errorMessage = `ERROR: Build timestamp file (${path.relative(process.cwd(), buildTimestampPath)}) not found. Run \`npm run build\` first.`;
    console.error(errorMessage); // Still log error here
    writeWarningsFile(errorMessage);
    process.exit(0); // Allow app to start and show the error
  }

  const sourceFiles = [];
  const sourceDir = path.join(packageDir, 'src');
  if (fs.existsSync(sourceDir)) {
    findSourceFiles(sourceDir, sourceFiles);
  } else {
    console.warn(`Warning: Source directory "${sourceDir}" not found.`);
  }
  for (const name of ['package.json', 'tsconfig.json']) {
    const file = path.join(packageDir, name);
    if (fs.existsSync(file)) {
      sourceFiles.push(file);
    } else {
      console.warn(`Warning: Watched file "${file}" not found.`);
    }
  }

  // Check modification times
  for (const file of sourceFiles) {
    const sourceMtime = getMtime(file);
    const relativePath = path.relative(process.cwd(), file);
    const isNewer = sourceMtime && sourceMtime > buildMtime;

    if (isNewer) {
      const warning = `Warning: Source file "${relativePath}" has been modified since the last build.`;
      console.warn(warning); // Keep console warning for script debugging
      warningMessages.push(warning);
      newerSourceFileFound = true;
      // break; // Uncomment to stop checking after the first newer file
    }
  }
}

if (newerSourceFileFound) {
  const finalWarning =
    '\nRun "npm run build" to incorporate changes before starting.';
  warningMessages.push(finalWarning);
  console.warn(finalWarning);

  // Write warnings to the temp file
  writeWarningsFile(warningMessages.join('\n'));
} else {
  console.error('Build is up-to-date.');
  // Ensure no stale warning file exists if build is ok
  clearWarningsFile();
}

process.exit(0); // Always exit successfully so the app starts
