/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLIENT =
  'packages/core/src/managed-runtime/http-managed-session-store-commit-batch.ts';
const STORE =
  'packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/JournalCommit.java';

function literals(file, declaration) {
  const body = readFileSync(resolve(repoRoot, file), 'utf8').match(
    declaration,
  )?.[1];
  expect(body, `${declaration} in ${file}`).toBeDefined();
  return [...body.matchAll(/["']([^"']+)["']/g)].map(([, name]) => name);
}

// A Store that refuses an operation the client batches costs the Session its
// writer. This lives here, not in packages/core, because a Java-only change
// skips the TypeScript unit shards but runs the suites that name its tree.
it('batches exactly the operations the Session Store admits', () => {
  const client = [
    ...literals(
      CLIENT,
      /const BATCHABLE_OPERATIONS\b[^=]*= new Set\(\[([^\]]*)\]\)/,
    ),
    ...literals(
      CLIENT,
      /const EXTENDED_BATCHABLE_OPERATIONS\b[^=]*= new Set\(\[([^\]]*)\]\)/,
    ),
  ];
  const store = literals(STORE, /Set<String> BATCHABLE = Set\.of\(([^)]*)\)/);

  expect(client.sort()).toEqual(store.sort());
});
