/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  executeWorktreeCleanup,
  preclassifyWorktreeCleanup,
} from './worktree-orphan-cleanup.js';
import {
  archiveDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';

let root: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe.skipIf(process.platform === 'win32')(
  'archive anchor probe failures',
  () => {
    it('moves the snapshot pair when Git rejects the anchor probe as dubious ownership', async () => {
      root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-archive-anchor-probe-failure-'),
      );
      const target = makeRetentionRepo(root, 'primary');
      const session = await makeRetainedSession(target, {
        slug: 'archive-probe-failure',
        dirty: true,
      });
      const plan = await preclassifyWorktreeCleanup(
        target.service,
        session.id,
        target.repo,
      );
      if (!plan) throw new Error('Fixture has no owned binding');
      const removal = await executeWorktreeCleanup(plan, {
        requireSnapshot: true,
      });
      if (!removal.removed || !removal.snapshot) {
        throw new Error('Fixture removal did not complete');
      }
      const archiveKey = path.basename(removal.snapshot.snapshotPath);
      await writeWorktreeSession(session.sidecarPath, {
        ...session.sidecar,
        worktreeRemoved: { archiveKey },
      });
      const activeDir = path.dirname(session.sidecarPath);
      const archivedDir = path.dirname(
        target.service.getWorktreeSessionPathForArchiveState(
          session.id,
          'archived',
        ),
      );
      const snapshotFiles = (directory: string) =>
        fs
          .readdirSync(directory)
          .filter(
            (file) =>
              file.startsWith(`${session.id}.`) &&
              file.includes('.worktree-snapshot.'),
          )
          .sort();
      expect(snapshotFiles(activeDir)).toHaveLength(2);

      const control = path.join(root, 'control');
      const bin = path.join(root, 'bin');
      fs.mkdirSync(control, { recursive: true });
      fs.mkdirSync(bin, { recursive: true });
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!/bin/bash
for arg in "$@"; do
  if [[ "$arg" == "--git-common-dir" ]]; then
    echo "fatal: detected dubious ownership in repository at ${target.repo}" >&2
    exit 128
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
        { mode: 0o755 },
      );
      const originalPath = process.env['PATH'];
      try {
        process.env['PATH'] = `${bin}${path.delimiter}${originalPath ?? ''}`;
        const archive = await archiveDaemonSessions({
          sessionIds: [session.id],
          service: target.service,
          bridge: { closeSession: async () => {} },
          coordinator: new SessionArchiveCoordinator(),
        });
        expect(archive.archived).toEqual([session.id]);
        expect(archive.errors).toEqual([]);
        expect(snapshotFiles(archivedDir)).toHaveLength(2);
        expect(snapshotFiles(activeDir)).toEqual([]);
      } finally {
        if (originalPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = originalPath;
      }
    });
  },
);
