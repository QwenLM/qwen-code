/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createSidebarSessionTitleSuggester,
  describeSessionTitleSuggestionFailure,
  isSessionTitleSuggestionSupported,
} from './sessionTitleSuggestion';

describe('sessionTitleSuggestion helpers', () => {
  const makeClient = () => {
    const wsSuggest = vi.fn(async (id: string) => ({
      sessionId: id,
      title: 'Workspace title',
    }));
    return {
      suggestSessionTitle: vi.fn(async (id: string) => ({
        sessionId: id,
        title: 'Primary title',
      })),
      suggestStandaloneSessionTitle: vi.fn(async (id: string) => ({
        sessionId: id,
        title: 'Standalone title',
      })),
      workspaceByCwd: vi.fn(() => ({ suggestSessionTitle: wsSuggest })),
      wsSuggest,
    };
  };

  it('gates AI title suggestion on session_title_suggestion capability', () => {
    const client = makeClient();
    expect(isSessionTitleSuggestionSupported(undefined)).toBe(false);
    expect(isSessionTitleSuggestionSupported({ features: [] })).toBe(false);
    expect(
      isSessionTitleSuggestionSupported({
        features: ['session_title_suggestion'],
      }),
    ).toBe(true);
    expect(
      createSidebarSessionTitleSuggester(
        client,
        { features: [] },
        { sessionId: 's-1' },
        '/tmp/ws',
      ),
    ).toBeUndefined();
  });

  it('excludes qwen-live sessions', () => {
    const client = makeClient();
    expect(
      createSidebarSessionTitleSuggester(
        client,
        { features: ['session_title_suggestion'] },
        { sessionId: 's-live', sourceType: 'qwen-live' },
        '/tmp/ws',
      ),
    ).toBeUndefined();
  });

  it('routes standalone sessions (sourceType) to suggestStandaloneSessionTitle', async () => {
    const client = makeClient();
    const signal = new AbortController().signal;
    const bySource = createSidebarSessionTitleSuggester(
      client,
      { features: ['session_title_suggestion'] },
      { sessionId: 's-2', sourceType: 'standalone' },
    );
    await bySource!(signal);
    expect(client.suggestStandaloneSessionTitle).toHaveBeenCalledWith('s-2', {
      signal,
    });
  });

  it('uses workspace-qualified route when workspace_qualified_rest_core is advertised, otherwise legacy route', async () => {
    const client = makeClient();
    const signal = new AbortController().signal;

    const qualified = createSidebarSessionTitleSuggester(
      client,
      {
        features: ['session_title_suggestion', 'workspace_qualified_rest_core'],
      },
      { sessionId: 's-ws' },
      '/tmp/ws-b',
    );
    await qualified!(signal);
    expect(client.workspaceByCwd).toHaveBeenCalledWith('/tmp/ws-b');
    expect(client.wsSuggest).toHaveBeenCalledWith('s-ws', { signal });

    const legacy = createSidebarSessionTitleSuggester(
      client,
      { features: ['session_title_suggestion'] },
      { sessionId: 's-primary' },
      '/tmp/ws-a',
    );
    await legacy!(signal);
    expect(client.suggestSessionTitle).toHaveBeenCalledWith('s-primary', {
      signal,
    });
  });

  it('maps failure reasons to localized keys', () => {
    const t = (key: string) => key;
    expect(describeSessionTitleSuggestionFailure('empty_history', t)).toBe(
      'sidebar.renameAiSuggestEmpty',
    );
    expect(
      describeSessionTitleSuggestionFailure('transcript_too_large', t),
    ).toBe('sidebar.renameAiSuggestTooLarge');
    expect(describeSessionTitleSuggestionFailure('no_model', t)).toBe(
      'sidebar.renameAiSuggestNoModel',
    );
    expect(describeSessionTitleSuggestionFailure('rate_limited', t)).toBe(
      'sidebar.renameAiSuggestRateLimited',
    );
    expect(describeSessionTitleSuggestionFailure('auth_error', t)).toBe(
      'sidebar.renameAiSuggestAuthError',
    );
    expect(describeSessionTitleSuggestionFailure('network_error', t)).toBe(
      'sidebar.renameAiSuggestNetworkError',
    );
    expect(describeSessionTitleSuggestionFailure('timeout', t)).toBe(
      'sidebar.renameAiSuggestTimeout',
    );
    expect(describeSessionTitleSuggestionFailure('invalid_response', t)).toBe(
      'sidebar.renameAiSuggestInvalidResponse',
    );
    expect(describeSessionTitleSuggestionFailure('model_error', t)).toBe(
      'sidebar.renameAiSuggestFailed',
    );
    expect(describeSessionTitleSuggestionFailure(undefined, t)).toBe(
      'sidebar.renameAiSuggestFailed',
    );
  });
});
