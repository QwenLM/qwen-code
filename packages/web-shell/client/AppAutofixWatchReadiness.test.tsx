// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { act } from 'react';
import {
  flush,
  mockWorkspace,
  mockWorkspaceActions,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App autofix watch readiness', () => {
  it('reports watch state not ready while the latest list refresh failed and recovers', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      workspaceCwd: '/tmp/project',
      features: ['autofix_pr_watches'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          name: 'project',
          primary: true,
          trusted: true,
        },
      ],
    };
    mockWorkspaceActions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    renderApp();
    await flush();
    expect(testState.autofixCtx?.isWatchStateReady?.('/tmp/project')).toBe(
      true,
    );

    mockWorkspaceActions.listAutofixPrWatches.mockRejectedValue(
      new Error('refresh failed'),
    );
    await act(async () => {
      await testState.autofixCtx?.refresh?.();
    });
    await flush();
    expect(testState.autofixCtx?.isWatchStateReady?.('/tmp/project')).toBe(
      false,
    );
    expect(testState.autofixCtx?.errorForWorkspace?.('/tmp/project')).toContain(
      'refresh failed',
    );

    mockWorkspaceActions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      watches: [],
    });
    await act(async () => {
      await testState.autofixCtx?.refresh?.();
    });
    await flush();
    expect(testState.autofixCtx?.isWatchStateReady?.('/tmp/project')).toBe(
      true,
    );
    expect(
      testState.autofixCtx?.errorForWorkspace?.('/tmp/project'),
    ).toBeNull();
  });
});
