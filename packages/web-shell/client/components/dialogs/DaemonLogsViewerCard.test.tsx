// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonLogsQuery,
  DaemonLogsResponse,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import * as clipboard from '../../utils/clipboard';
import {
  DaemonLogsViewerCard,
  type DaemonLogsClient,
} from './DaemonLogsViewerCard';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function makeResponse(
  overrides: Partial<DaemonLogsResponse> = {},
): DaemonLogsResponse {
  return {
    available: true,
    mode: 'stable',
    health: 'ok',
    logPath: '/home/user/.qwen/debug/daemon/daemon.log',
    truncated: false,
    totalMatched: 2,
    returnedCount: 2,
    fileSizeBytes: 2048,
    generatedAt: '2026-12-18T00:00:00.000Z',
    entries: [
      {
        timestamp: '2026-12-18T00:00:01.000Z',
        level: 'INFO',
        message: 'runId=r1 pid=10 ready',
        raw: '2026-12-18T00:00:01.000Z [INFO] [DAEMON] runId=r1 pid=10 ready',
      },
      {
        timestamp: '2026-12-18T00:00:02.000Z',
        level: 'ERROR',
        message: 'runId=r1 pid=10 worker crashed\n  Error: boom',
        raw: '2026-12-18T00:00:02.000Z [ERROR] [DAEMON] runId=r1 pid=10 worker crashed\n  Error: boom',
      },
    ],
    ...overrides,
  };
}

describe('DaemonLogsViewerCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function render(node: ReactNode, language: WebShellLanguage = 'en') {
    await act(async () => {
      root.render(<I18nProvider language={language}>{node}</I18nProvider>);
    });
  }

  function clickButton(label: string) {
    const button = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === label,
    );
    expect(button, `button "${label}"`).toBeTruthy();
    return button!;
  }

  it('stays collapsed by default with zero network requests until expanded', async () => {
    const getDaemonLogs = vi.fn(async () => makeResponse());
    await render(<DaemonLogsViewerCard client={{ getDaemonLogs }} />);

    expect(getDaemonLogs).not.toHaveBeenCalled();
    expect(container.querySelector('[data-daemon-logs-viewport]')).toBeNull();

    const expandBtn = clickButton('View recent logs');
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      expandBtn.click();
    });

    expect(getDaemonLogs).toHaveBeenCalledTimes(1);
    expect(getDaemonLogs).toHaveBeenCalledWith(
      { tailLines: 200 },
      expect.any(AbortSignal),
    );
    const viewport = container.querySelector('[data-daemon-logs-viewport]');
    expect(viewport?.getAttribute('tabindex')).toBe('0');
    expect(viewport?.getAttribute('role')).toBe('region');
    expect(viewport?.getAttribute('aria-label')).toBe(
      'Scrollable daemon log entries',
    );
    expect(container.querySelector('ul[role="list"]')).not.toBeNull();
    expect(container.textContent).toContain('worker crashed');
    expect(container.textContent).toContain('Showing 2 of 2 matched');

    // Collapsing hides the panel without issuing another request
    await act(async () => {
      clickButton('Hide logs').click();
    });
    expect(getDaemonLogs).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-daemon-logs-viewport]')).toBeNull();
  });

  it('filters by level and search, aborts stale requests, and copies visible logs', async () => {
    const resolvers: Array<{
      query?: DaemonLogsQuery;
      signal?: AbortSignal;
      resolve: (value: DaemonLogsResponse) => void;
    }> = [];
    const getDaemonLogs = vi.fn(
      (query?: DaemonLogsQuery, signal?: AbortSignal) =>
        new Promise<DaemonLogsResponse>((resolve) => {
          resolvers.push({ query, signal, resolve });
        }),
    );
    const writeSpy = vi
      .spyOn(clipboard, 'writeClipboardText')
      .mockResolvedValue(undefined);

    await render(<DaemonLogsViewerCard client={{ getDaemonLogs }} />);

    await act(async () => {
      clickButton('View recent logs').click();
    });
    expect(resolvers).toHaveLength(1);
    const firstReq = resolvers[0]!;

    // Switch to ERROR before first response returns: first request must abort
    await act(async () => {
      clickButton('ERROR').click();
    });
    expect(firstReq.signal?.aborted).toBe(true);
    expect(resolvers).toHaveLength(2);
    expect(resolvers[1]!.query).toEqual({ tailLines: 200, level: 'ERROR' });

    // Resolve the newer ERROR response first, then resolve the stale response
    const errorOnly = makeResponse({
      truncated: true,
      totalMatched: 10,
      returnedCount: 1,
      entries: [makeResponse().entries[1]!],
    });
    await act(async () => {
      resolvers[1]!.resolve(errorOnly);
    });
    await act(async () => {
      firstReq.resolve(makeResponse());
    });

    // Stale first response must NOT overwrite the newer ERROR filter result
    const viewport = container.querySelector('[data-daemon-logs-viewport]')!;
    expect(viewport.textContent).toContain('worker crashed');
    expect(viewport.textContent).not.toContain('runId=r1 pid=10 ready');
    expect(container.textContent).toContain('Tail window truncated');

    // Copy visible logs writes raw text and flashes Copied
    await act(async () => {
      clickButton('Copy logs').click();
    });
    expect(writeSpy).toHaveBeenCalledWith(errorOnly.entries[0]!.raw);
    expect(container.textContent).toContain('Copied');

    // Submit search via form Enter immediately triggers request
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(input, 'crash');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(resolvers[2]!.query).toEqual({
      tailLines: 200,
      level: 'ERROR',
      search: 'crash',
    });

    // Resolve empty filtered result -> shows filtered empty message
    await act(async () => {
      resolvers[2]!.resolve(
        makeResponse({ totalMatched: 0, returnedCount: 0, entries: [] }),
      );
    });
    expect(container.textContent).toContain(
      'No log entries match the current filter.',
    );
    expect(
      container
        .querySelector('[data-daemon-logs-state="empty"]')
        ?.getAttribute('role'),
    ).toBe('status');

    // Clear search triggers a fresh request without search param
    await act(async () => {
      clickButton('Clear filter').click();
    });
    expect(resolvers[3]!.query).toEqual({ tailLines: 200, level: 'ERROR' });
  });

  it('aborts in-flight request when unmounted', async () => {
    let capturedSignal: AbortSignal | undefined;
    const getDaemonLogs = vi.fn(
      (_query?: DaemonLogsQuery, signal?: AbortSignal) => {
        capturedSignal = signal;
        return new Promise<DaemonLogsResponse>(() => {});
      },
    );
    await render(<DaemonLogsViewerCard client={{ getDaemonLogs }} />);
    await act(async () => {
      clickButton('View recent logs').click();
    });
    expect(capturedSignal?.aborted).toBe(false);
    expect(
      container
        .querySelector('[data-daemon-logs-state="loading"]')
        ?.getAttribute('role'),
    ).toBe('status');

    await act(async () => {
      root.unmount();
    });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('gracefully degrades for older daemon 404, missing client method, 403 permission, sandbox unsupported_operation, and stderr-only mode', async () => {
    // 1. Old daemon 404
    const err404 = Object.assign(new Error('Not Found'), { status: 404 });
    await render(
      <DaemonLogsViewerCard
        client={{ getDaemonLogs: vi.fn().mockRejectedValue(err404) }}
      />,
    );
    await act(async () => {
      clickButton('View recent logs').click();
    });
    expect(
      container.querySelector('[data-daemon-logs-state="unsupported"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain(
      'does not support online log viewing',
    );

    // 2. Client without getDaemonLogs method
    const oldClient: DaemonLogsClient = {};
    await render(<DaemonLogsViewerCard client={oldClient} />);
    expect(
      container.querySelector('[data-daemon-logs-state="unsupported"]'),
    ).not.toBeNull();

    // 3. 403 logs_connection_unsupported
    const err403 = Object.assign(new Error('Forbidden'), {
      status: 403,
      body: { code: 'logs_connection_unsupported' },
    });
    await render(
      <DaemonLogsViewerCard
        client={{ getDaemonLogs: vi.fn().mockRejectedValue(err403) }}
      />,
    );
    expect(
      container.querySelector('[data-daemon-logs-state="permission-denied"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('primary daemon connection');

    // 3b. Sandboxed daemon rejects with 400 unsupported_operation (no retry loop)
    const errSandbox = Object.assign(new Error('Unsupported operation'), {
      status: 400,
      body: { code: 'unsupported_operation' },
    });
    await render(
      <DaemonLogsViewerCard
        client={{ getDaemonLogs: vi.fn().mockRejectedValue(errSandbox) }}
      />,
    );
    expect(
      container.querySelector('[data-daemon-logs-state="unsupported"]'),
    ).not.toBeNull();

    // 4. stderr-only structured 200 response
    await render(
      <DaemonLogsViewerCard
        client={{
          getDaemonLogs: vi.fn().mockResolvedValue(
            makeResponse({
              available: false,
              reason: 'stderr_only',
              mode: 'stderr-only',
              entries: [],
              totalMatched: 0,
              returnedCount: 0,
            }),
          ),
        }}
      />,
    );
    expect(
      container.querySelector('[data-daemon-logs-state="stderr_only"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('stderr-only');

    // 3c. Path-safety rejection keeps its dedicated notice
    const errPath = Object.assign(new Error('Rejected'), {
      status: 403,
      body: { code: 'log_path_rejected' },
    });
    await render(
      <DaemonLogsViewerCard
        client={{ getDaemonLogs: vi.fn().mockRejectedValue(errPath) }}
      />,
    );
    expect(
      container.querySelector('[data-daemon-logs-state="path-rejected"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('safety verification');

    // 5. log_unavailable structured 200 response
    await render(
      <DaemonLogsViewerCard
        client={{
          getDaemonLogs: vi.fn().mockResolvedValue(
            makeResponse({
              available: false,
              reason: 'log_unavailable',
              health: 'degraded',
              entries: [],
              totalMatched: 0,
              returnedCount: 0,
            }),
          ),
        }}
      />,
    );
    expect(
      container.querySelector('[data-daemon-logs-state="log_unavailable"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('log file is unavailable');
  });

  it('disables Copy on refresh error and syncs pending debounced search across collapse/re-expand', async () => {
    vi.useFakeTimers();
    const getDaemonLogs = vi
      .fn()
      .mockResolvedValueOnce(makeResponse())
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(makeResponse());

    await render(<DaemonLogsViewerCard client={{ getDaemonLogs }} />);
    await act(async () => {
      clickButton('View recent logs').click();
    });
    expect(clickButton('Copy logs').disabled).toBe(false);

    // Refresh fails: Copy must be disabled while showing error notice
    await act(async () => {
      clickButton('Refresh').click();
    });
    expect(
      container.querySelector('[data-daemon-logs-state="error"]'),
    ).not.toBeNull();
    expect(clickButton('Copy logs').disabled).toBe(true);

    // Type search text and collapse BEFORE the 250ms debounce fires
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(input, 'pending-term');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      clickButton('Hide logs').click();
    });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(getDaemonLogs).toHaveBeenCalledTimes(2);

    // Re-expanding must query with the pending search text shown in the input
    await act(async () => {
      clickButton('View recent logs').click();
    });
    expect(getDaemonLogs).toHaveBeenLastCalledWith(
      { tailLines: 200, search: 'pending-term' },
      expect.any(AbortSignal),
    );
  });

  it('disables Copy while a filter request is pending so stale levels cannot be copied', async () => {
    const resolvers: Array<{
      query?: DaemonLogsQuery;
      resolve: (value: DaemonLogsResponse) => void;
    }> = [];
    const getDaemonLogs = vi.fn(
      (query?: DaemonLogsQuery) =>
        new Promise<DaemonLogsResponse>((resolve) => {
          resolvers.push({ query, resolve });
        }),
    );
    const writeSpy = vi
      .spyOn(clipboard, 'writeClipboardText')
      .mockResolvedValue(undefined);

    await render(<DaemonLogsViewerCard client={{ getDaemonLogs }} />);
    await act(async () => {
      clickButton('View recent logs').click();
    });
    await act(async () => {
      resolvers[0]!.resolve(makeResponse());
    });
    expect(clickButton('Copy logs').disabled).toBe(false);

    // Switch to ERROR while its request stays pending: stale ALL entries must
    // not be copied.
    await act(async () => {
      clickButton('ERROR').click();
    });
    expect(resolvers).toHaveLength(2);
    expect(resolvers[1]!.query).toEqual({ tailLines: 200, level: 'ERROR' });
    expect(clickButton('Copy logs').disabled).toBe(true);
    await act(async () => {
      clickButton('Copy logs').click();
    });
    expect(writeSpy).not.toHaveBeenCalled();

    // The matching ERROR response re-enables Copy for ERROR entries only.
    const errorOnly = makeResponse({
      totalMatched: 1,
      returnedCount: 1,
      entries: [makeResponse().entries[1]!],
    });
    await act(async () => {
      resolvers[1]!.resolve(errorOnly);
    });
    expect(clickButton('Copy logs').disabled).toBe(false);
    await act(async () => {
      clickButton('Copy logs').click();
    });
    expect(writeSpy).toHaveBeenCalledWith(errorOnly.entries[0]!.raw);
  });

  it('maps a 401 credential rejection to the permission notice', async () => {
    const err401 = Object.assign(new Error('Unauthorized'), { status: 401 });
    const getDaemonLogs = vi.fn().mockRejectedValue(err401);
    await render(<DaemonLogsViewerCard client={{ getDaemonLogs }} />);
    await act(async () => {
      clickButton('View recent logs').click();
    });
    expect(
      container.querySelector('[data-daemon-logs-state="permission-denied"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('primary daemon connection');
  });

  it('renders localized strings in non-English locales (zh-CN)', async () => {
    const getDaemonLogs = vi.fn(async () => makeResponse());
    await render(<DaemonLogsViewerCard client={{ getDaemonLogs }} />, 'zh-CN');

    expect(container.textContent).toContain('最近 Daemon 日志');
    const expandBtn = clickButton('查看最近日志');
    await act(async () => {
      expandBtn.click();
    });
    expect(container.textContent).toContain('收起日志');
    expect(container.textContent).toContain('凭据已脱敏');
    expect(container.textContent).toContain('复制当前日志');
  });

  it('defers search commits during IME composition and only references the mounted panel', async () => {
    vi.useFakeTimers();
    const getDaemonLogs = vi.fn(async () => makeResponse());
    await render(<DaemonLogsViewerCard client={{ getDaemonLogs }} />);

    const collapsedToggle = clickButton('View recent logs');
    expect(collapsedToggle.getAttribute('aria-controls')).toBeNull();

    await act(async () => {
      collapsedToggle.click();
    });
    const expandedToggle = clickButton('Hide logs');
    const panelId = expandedToggle.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    expect(container.querySelector(`#${panelId}`)).not.toBeNull();
    expect(getDaemonLogs).toHaveBeenCalledTimes(1);

    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      setter.call(input, '崩溃');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(getDaemonLogs).toHaveBeenCalledTimes(1);

    await act(async () => {
      input.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(getDaemonLogs).toHaveBeenCalledTimes(2);
    expect(getDaemonLogs).toHaveBeenLastCalledWith(
      { tailLines: 200, search: '崩溃' },
      expect.any(AbortSignal),
    );
  });

  it('catches synchronous throws from getDaemonLogs and renders generic error notice', async () => {
    const getDaemonLogs = vi.fn(() => {
      throw new Error('sync client crash');
    });
    await render(<DaemonLogsViewerCard client={{ getDaemonLogs }} />);

    await act(async () => {
      clickButton('View recent logs').click();
    });
    expect(
      container.querySelector('[data-daemon-logs-state="error"]')?.textContent,
    ).toContain('sync client crash');
  });
});
