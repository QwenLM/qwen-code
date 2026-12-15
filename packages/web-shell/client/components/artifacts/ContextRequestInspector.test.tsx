// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { DaemonSessionContextRequestsStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { ContextRequestInspector } from './ContextRequestInspector';

afterEach(() => {
  cleanup();
});

function makeStatus(
  overrides: Partial<DaemonSessionContextRequestsStatus> = {},
): DaemonSessionContextRequestsStatus {
  return {
    v: 1,
    sessionId: 'sess-1',
    available: true,
    enabled: false,
    captureBoundary: 'pre_provider_adapter',
    limits: {
      maxRequests: 12,
      maxEntriesPerRequest: 80,
      maxPreviewChars: 240,
      maxSessionBytes: 262144,
    },
    truncated: false,
    estimatedMemoryBytes: 0,
    requests: [],
    compressions: [],
    ...overrides,
  };
}

describe('ContextRequestInspector', () => {
  it('stays collapsed by default, does not fetch until expanded, and shows unavailable when backend is absent', () => {
    render(
      <I18nProvider initialLanguage="en">
        <ContextRequestInspector sessionId="sess-managed" />
      </I18nProvider>,
    );

    const toggle = screen.getByTestId('context-request-inspector-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('context-requests-unavailable')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('context-requests-unavailable')).toBeTruthy();
  });

  it('loads opt-in state on expand, enables capture, displays ordered entries, diffs, locates changes, and compares compression', async () => {
    const req1 = {
      seq: 1,
      timestamp: 1_700_000_001_000,
      promptId: 'p-1',
      model: 'qwen-coder',
      protocol: 'openai' as const,
      outcome: 'success' as const,
      reportedUsage: { promptTokens: 5000, cachedTokens: 1000 },
      estimatedTotalTokens: 4800,
      totalEntryCount: 3,
      omittedEntryCount: 2,
      redactedEntryCount: 1,
      entriesTruncated: false,
      entries: [
        {
          order: 1,
          kind: 'system_instruction' as const,
          role: 'system' as const,
          visibility: 'omitted' as const,
          omittedReason: 'internal_instruction' as const,
          estimatedTokens: 800,
          fingerprint: 'sys-1',
        },
        {
          order: 2,
          kind: 'user_message' as const,
          role: 'user' as const,
          visibility: 'safe_excerpt' as const,
          excerpt: 'Use key <redacted> on repo',
          redacted: true,
          estimatedTokens: 20,
          fingerprint: 'u-1',
        },
        {
          order: 3,
          kind: 'tool_result' as const,
          role: 'tool' as const,
          visibility: 'metadata_only' as const,
          omittedReason: 'raw_tool_payload' as const,
          toolName: 'read_file',
          toolOutcome: 'ok' as const,
          estimatedTokens: 3980,
          fingerprint: 'tr-1',
        },
      ],
    };

    const req2 = {
      seq: 2,
      timestamp: 1_700_000_005_000,
      promptId: 'p-2',
      model: 'qwen-coder',
      protocol: 'openai' as const,
      outcome: 'success' as const,
      reportedUsage: { promptTokens: 1800, cachedTokens: 800 },
      estimatedTotalTokens: 1700,
      totalEntryCount: 3,
      omittedEntryCount: 2,
      redactedEntryCount: 0,
      entriesTruncated: false,
      entries: [
        {
          order: 1,
          kind: 'system_instruction' as const,
          role: 'system' as const,
          visibility: 'omitted' as const,
          omittedReason: 'internal_instruction' as const,
          estimatedTokens: 800,
          fingerprint: 'sys-1',
        },
        {
          order: 2,
          kind: 'compaction_summary' as const,
          role: 'user' as const,
          visibility: 'metadata_only' as const,
          omittedReason: 'internal_instruction' as const,
          estimatedTokens: 880,
          fingerprint: 'comp-1',
        },
        {
          order: 3,
          kind: 'user_message' as const,
          role: 'user' as const,
          visibility: 'safe_excerpt' as const,
          excerpt: 'Continue after compression',
          estimatedTokens: 20,
          fingerprint: 'u-2',
        },
      ],
    };

    const populated = makeStatus({
      enabled: true,
      requests: [req1, req2],
      compressions: [
        {
          id: 1,
          timestamp: 1_700_000_003_000,
          triggerReason: 'manual',
          originalTokenCount: 5000,
          newTokenCount: 1600,
          beforeRequestSeq: 1,
          afterRequestSeq: 2,
          evidenceStatus: 'ready',
        },
      ],
    });

    const getContextRequests = vi
      .fn()
      .mockResolvedValueOnce(makeStatus({ enabled: false }))
      .mockResolvedValueOnce(populated);
    const setContextRequestsCapture = vi
      .fn()
      .mockResolvedValueOnce(makeStatus({ enabled: true }))
      .mockResolvedValueOnce(makeStatus({ enabled: false }));

    render(
      <I18nProvider initialLanguage="en">
        <ContextRequestInspector
          sessionId="sess-1"
          getContextRequests={getContextRequests}
          setContextRequestsCapture={setContextRequestsCapture}
        />
      </I18nProvider>,
    );

    expect(getContextRequests).not.toHaveBeenCalled();
    // Must not falsely claim "Off" before reading server state.
    expect(screen.queryByText('Off')).toBeNull();

    fireEvent.click(screen.getByTestId('context-request-inspector-toggle'));
    await waitFor(() =>
      expect(screen.getByTestId('context-requests-opt-in')).toBeTruthy(),
    );

    // Explicitly enable capture
    fireEvent.click(screen.getByTestId('context-requests-enable-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('context-requests-empty')).toBeTruthy(),
    );
    expect(setContextRequestsCapture).toHaveBeenCalledWith('enable', 'sess-1');

    // Refresh to load captured requests + compression evidence
    fireEvent.click(screen.getByTestId('context-requests-refresh-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('context-requests-entry-list')).toBeTruthy(),
    );
    expect(screen.queryByText('Continue after compression')).toBeNull();
    expect(
      screen.getByTestId('context-requests-entry-list').children,
    ).toHaveLength(3);

    // Jump into Compression tab and compare before & after
    fireEvent.click(screen.getByTestId('context-requests-tab-compression'));
    fireEvent.click(
      screen.getByTestId('context-requests-compare-compression-1'),
    );

    await waitFor(() =>
      expect(screen.getByTestId('context-requests-diff-summary')).toBeTruthy(),
    );
    expect(
      screen.getByTestId('context-requests-diff-summary').textContent,
    ).toContain('+2 added');
    expect(
      screen.getByTestId('context-requests-diff-summary').textContent,
    ).toContain('-2 removed');
    expect(screen.getByTestId('context-requests-locate-pos').textContent).toBe(
      '1/4',
    );
    fireEvent.click(screen.getByTestId('context-requests-locate-next'));
    expect(screen.getByTestId('context-requests-locate-pos').textContent).toBe(
      '2/4',
    );

    // Stop & clear returns to default-off state
    fireEvent.click(screen.getByTestId('context-requests-disable-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('context-requests-opt-in')).toBeTruthy(),
    );
    expect(setContextRequestsCapture).toHaveBeenLastCalledWith(
      'disable',
      'sess-1',
    );
  });

  it('resets state cleanly when switching sessionId so sessions never cross-contaminate', async () => {
    const getA = vi.fn().mockResolvedValue(
      makeStatus({
        sessionId: 'sess-a',
        enabled: true,
        requests: [
          {
            seq: 1,
            timestamp: 1_700_000_001_000,
            promptId: 'p-a',
            model: 'qwen-coder',
            protocol: 'openai',
            outcome: 'success',
            estimatedTotalTokens: 10,
            totalEntryCount: 1,
            omittedEntryCount: 0,
            redactedEntryCount: 0,
            entriesTruncated: false,
            entries: [
              {
                order: 1,
                kind: 'user_message',
                role: 'user',
                visibility: 'safe_excerpt',
                excerpt: 'Secret Session A message',
                estimatedTokens: 10,
                fingerprint: 'a-only',
              },
            ],
          },
        ],
      }),
    );
    const getB = vi
      .fn()
      .mockResolvedValue(makeStatus({ sessionId: 'sess-b', enabled: false }));
    const setAny = vi.fn();

    const { rerender } = render(
      <I18nProvider initialLanguage="en">
        <ContextRequestInspector
          sessionId="sess-a"
          getContextRequests={getA}
          setContextRequestsCapture={setAny}
        />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByTestId('context-request-inspector-toggle'));
    await waitFor(() =>
      expect(screen.getByTestId('context-requests-entry-list')).toBeTruthy(),
    );

    rerender(
      <I18nProvider initialLanguage="en">
        <ContextRequestInspector
          sessionId="sess-b"
          getContextRequests={getB}
          setContextRequestsCapture={setAny}
        />
      </I18nProvider>,
    );

    expect(screen.queryByText('Secret Session A message')).toBeNull();
    expect(
      screen
        .getByTestId('context-request-inspector-toggle')
        .getAttribute('aria-expanded'),
    ).toBe('false');
  });

  it('distinguishes untrusted 403, legacy 404 unavailable, and session_not_found retryable error', async () => {
    const untrustedGet = vi.fn().mockRejectedValue({
      status: 403,
      body: { code: 'untrusted_workspace' },
    });
    const { rerender } = render(
      <I18nProvider initialLanguage="en">
        <ContextRequestInspector
          sessionId="sess-untrusted"
          getContextRequests={untrustedGet}
          setContextRequestsCapture={vi.fn()}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('context-request-inspector-toggle'));
    await waitFor(() =>
      expect(screen.getByTestId('context-requests-untrusted')).toBeTruthy(),
    );

    const legacy404Get = vi.fn().mockRejectedValue({ status: 404, body: {} });
    rerender(
      <I18nProvider initialLanguage="en">
        <ContextRequestInspector
          sessionId="sess-legacy"
          getContextRequests={legacy404Get}
          setContextRequestsCapture={vi.fn()}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('context-request-inspector-toggle'));
    await waitFor(() =>
      expect(screen.getByTestId('context-requests-unavailable')).toBeTruthy(),
    );

    const transient404Get = vi.fn().mockRejectedValue({
      status: 404,
      body: { code: 'session_not_found' },
    });
    rerender(
      <I18nProvider initialLanguage="en">
        <ContextRequestInspector
          sessionId="sess-missing"
          getContextRequests={transient404Get}
          setContextRequestsCapture={vi.fn()}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId('context-request-inspector-toggle'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  });
});
