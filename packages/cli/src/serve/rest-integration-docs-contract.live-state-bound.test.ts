/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES } from './workspace-route-runtime.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);

describe('live-state batch bound documentation contract', () => {
  it('publishes the runtime-owned live-state batch bound in SDK and design docs', () => {
    const sdkGuide = readFileSync(
      path.join(REPO_ROOT, 'docs/developers/daemon/13-sdk-daemon-client.md'),
      'utf8',
    );
    expect(sdkGuide).toContain(
      `1–${MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES} explicitly selected registered workspaces (advertised via \`limits.maxSessionLiveStateBatchWorkspaces\`; older daemons cap at 20)`,
    );
    const sdkTypes = readFileSync(
      path.join(REPO_ROOT, 'packages/sdk-typescript/src/daemon/types.ts'),
      'utf8',
    );
    expect(sdkTypes).toContain(
      `1–${MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES} registered workspace ids or absolute cwd paths (see`,
    );
    expect(sdkTypes).toContain('`limits.maxSessionLiveStateBatchWorkspaces`');

    const docs = [
      [
        'docs/design/daemon-batch-session-live-state.md',
        `1–${MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES} registered workspace IDs`,
      ],
      [
        'docs/design/daemon-batch-session-live-state.zh-CN.md',
        `1–${MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES} 个显式`,
      ],
      [
        'docs/design/2026-11-17-daemon-restart-recovery-inbox.md',
        `1–${MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES} workspace selectors`,
      ],
      [
        'docs/design/2026-11-17-daemon-restart-recovery-inbox.zh-CN.md',
        `1–${MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES} 个 workspace 选择器`,
      ],
      [
        'docs/design/2026-12-14-daemon-0300-poll-git-watches-trim.md',
        `MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES = ${MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES}`,
      ],
      [
        'docs/design/2026-12-14-daemon-0300-poll-git-watches-trim.zh-CN.md',
        `MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES = ${MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES}`,
      ],
    ] as const;
    for (const [file, expected] of docs) {
      const source = readFileSync(path.join(REPO_ROOT, file), 'utf8');
      expect(source).toContain(expected);
      expect(source).toContain('limits.maxSessionLiveStateBatchWorkspaces');
    }

    expect(
      readFileSync(
        path.join(REPO_ROOT, 'docs/design/daemon-batch-session-live-state.md'),
        'utf8',
      ),
    ).not.toContain('1–20');
    expect(
      readFileSync(
        path.join(
          REPO_ROOT,
          'docs/design/daemon-batch-session-live-state.zh-CN.md',
        ),
        'utf8',
      ),
    ).not.toContain('1–20');
    expect(
      readFileSync(
        path.join(
          REPO_ROOT,
          'docs/design/2026-11-17-daemon-restart-recovery-inbox.md',
        ),
        'utf8',
      ),
    ).not.toContain('1–20 workspace selectors');
    expect(
      readFileSync(
        path.join(
          REPO_ROOT,
          'docs/design/2026-11-17-daemon-restart-recovery-inbox.zh-CN.md',
        ),
        'utf8',
      ),
    ).not.toContain('1–20 个 workspace 选择器');
  });
});
