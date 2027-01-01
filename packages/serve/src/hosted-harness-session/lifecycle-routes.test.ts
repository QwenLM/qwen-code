/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { HostedContextCompression } from '../hosted-context-compression.js';
import { compressionFor } from './lifecycle-routes.js';
import type { HostedSession } from './session-state.js';

vi.mock('../hosted-context-compression.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../hosted-context-compression.js')
  >()),
  HostedContextCompression: vi.fn(),
}));

it('gives a compaction the baseline and the active rules of the Session', async () => {
  compressionFor({
    managed: { resources: {} },
    workspaceContext: 'WORKSPACE',
    rules: { baseline: 'BASELINE', active: 'ACTIVE' },
  } as unknown as HostedSession);
  const [options] = vi.mocked(HostedContextCompression).mock.calls[0];
  expect(await options.instructions()).toBe('WORKSPACE\n\nBASELINE\n\nACTIVE');
});
