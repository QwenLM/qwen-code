/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { ManagedWorkspaceDetails } from './ManagedWorkspaceDetails';

describe('Managed workspace discovery', () => {
  let container: HTMLDivElement;
  let root: Root;
  let props: ComponentProps<typeof ManagedWorkspaceDetails>;
  const request = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.useFakeTimers();
    request.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    props = {
      provider: {
        ...createJavaManagedAgentProvider({
          baseUrl: 'https://managed.test',
          fetch: request,
        }),
        extensions: undefined,
        status: undefined,
      },
      clientId: 'client',
      bindingKey: 'binding',
      workspaceId: 'ws',
      cwdRelative: 'sub',
      label: 'Project',
      sessions: [],
      truncated: false,
      children: <button>Project</button>,
    };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  async function render(overrides: Partial<typeof props> = {}) {
    props = { ...props, ...overrides };
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedWorkspaceDetails {...props} />
        </I18nProvider>,
      ),
    );
  }

  async function open() {
    await render();
    expect(request).not.toHaveBeenCalled();
    await act(async () => container.querySelector('button')!.focus());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  }

  function rows() {
    return Array.from(
      document.querySelectorAll('[data-web-shell-workspace-discovery]'),
      (row) => row.getAttribute('aria-label'),
    );
  }

  it('queries only the displayed workspace and renders complete zero counts as read-only rows', async () => {
    request.mockResolvedValue(
      Response.json({ discoveredSkills: 0, contextFiles: 0, rules: 0 }),
    );
    await open();
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0];
    expect(url).toBe(
      'https://managed.test/api/agent/web-shell/v1/workspaces/discovery/query',
    );
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      workspaceId: 'ws',
      cwdRelative: 'sub',
    });
    expect(rows()).toEqual([
      'Discovered skills: 0',
      'Context files: 0',
      'Rule files: 0',
    ]);
    expect(
      document.querySelector('button[data-web-shell-workspace-discovery]'),
    ).toBeNull();
  });

  it.each([
    [{ discoveredSkills: 2, rules: -1 }, ['Discovered skills: 2']],
    [
      { discoveredSkills: '1', contextFiles: 1, rules: 0.5 },
      ['Context files: 1'],
    ],
    [
      { discoveredSkills: null, contextFiles: 2 ** 53, rules: 3 },
      ['Rule files: 3'],
    ],
    [{}, []],
  ] as const)('keeps only valid fields from %j', async (value, expected) => {
    request.mockResolvedValue(Response.json(value));
    await open();
    expect(rows()).toEqual(expected);
  });

  it('does not fall back on failure', async () => {
    request.mockResolvedValue(Response.json({}, { status: 403 }));
    await open();
    expect(request).toHaveBeenCalledOnce();
    expect(rows()).toEqual([]);
  });

  it('skips Worker workspaces', async () => {
    props.worker = { workspaceId: 'ws' };
    await open();
    expect(request).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });

  it('ignores a late response after the discovery handle changes', async () => {
    const first = createDeferred<Response>();
    request
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(Response.json({ rules: 4 }));
    await open();
    await render({
      provider: {
        ...props.provider,
        workspaceDiscovery: { ...props.provider.workspaceDiscovery! },
      },
    });
    await act(async () => first.resolve(Response.json({ rules: 9 })));
    expect(rows()).toEqual(['Rule files: 4']);
  });

  it('cancels on scope changes and dismissal, discarding late results', async () => {
    const first = createDeferred<Response>();
    request
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(Response.json({ rules: 4 }));
    await open();
    await render({ cwdRelative: 'other' });
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => first.resolve(Response.json({ rules: 9 })));
    expect(rows()).toEqual(['Rule files: 4']);
    await act(async () => container.querySelector('button')!.click());
    expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  });
});
