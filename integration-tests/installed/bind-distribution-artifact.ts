/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkout,
  hosts,
  sha,
  type Artifact,
  type Tarball,
} from './npm-distribution-fixture.js';

const [directory, destination, ...extra] = process.argv.slice(2);
assert.ok(
  directory && destination && extra.length === 0,
  'usage: bind-distribution-artifact.ts artifactDir outReceipt',
);
const artifactDir = fs.realpathSync(directory);
const output = path.resolve(destination);
assert.equal(
  fs.existsSync(output),
  false,
  'never overwrite an artifact receipt',
);
const canonicalPath = path.join(artifactDir, 'AUDITED-ARTIFACT.json');
const canonicalHash = sha(canonicalPath);
const canonical = JSON.parse(
  fs.readFileSync(canonicalPath, 'utf8'),
) as Artifact;
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
assert.deepEqual(
  canonical.source,
  checkout(root),
  'canonical artifact belongs to this exact checkout',
);
function bindTarball(entry: Tarball): Tarball {
  assert.equal(typeof entry.path, 'string');
  assert.equal(path.isAbsolute(entry.path), true);
  assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  assert.ok(Number.isSafeInteger(entry.bytes) && entry.bytes > 0);
  const file = fs.realpathSync(
    path.join(artifactDir, 'tarballs', path.basename(entry.path)),
  );
  assert.equal(sha(file), entry.sha256, 'downloaded tarball hash');
  assert.equal(fs.statSync(file).size, entry.bytes, 'downloaded tarball bytes');
  return { ...entry, path: file };
}
assert.equal(typeof canonical.files.path, 'string');
assert.equal(path.isAbsolute(canonical.files.path), true);
assert.match(canonical.files.sha256, /^[0-9a-f]{64}$/);
const files = fs.realpathSync(
  path.join(artifactDir, path.basename(canonical.files.path)),
);
assert.equal(
  sha(files),
  canonical.files.sha256,
  'downloaded published-file map hash',
);
const bound = {
  ...canonical,
  tarball: bindTarball(canonical.tarball),
  natives: Object.fromEntries(
    Object.keys(hosts).map((id) => [id, bindTarball(canonical.natives[id])]),
  ),
  files: { ...canonical.files, path: files },
};
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify(bound, null, 2) + '\n', { flag: 'wx' });
assert.equal(
  sha(canonicalPath),
  canonicalHash,
  'canonical receipt remains unchanged',
);
