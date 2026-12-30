// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, loadLanguage, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { JavaManagedAgentClient } from './java-managed-agent-client';
import { ManagedGitCredentialsDialog } from './ManagedGitCredentialsDialog';

const empty = {
  workspaceId: 'one',
  configured: false,
  source: 'none',
  localGhFallbackEnabled: false,
};
const saved = {
  ...empty,
  configured: true,
  source: 'workspace',
  host: 'ghe.example.com',
};
const baseUrl = 'https://managed.example.com';
const prefix = `${baseUrl}/api/agent/web-shell/v1/workspaces/github/credentials/`;

describe('ManagedGitCredentialsDialog', () => {
  let root: Root;
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let client: JavaManagedAgentClient;
  const fetch = vi.fn<typeof globalThis.fetch>();
  const close = vi.fn();

  beforeEach(() => {
    portal = document.createElement('div');
    container = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
    fetch.mockReset();
    close.mockReset();
    client = new JavaManagedAgentClient({ baseUrl, fetch });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    portal.remove();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(
    workspaceId = 'one',
    language: WebShellLanguage = 'en',
  ) {
    await loadLanguage(language);
    await act(async () => {
      root.render(
        <I18nProvider language={language}>
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedGitCredentialsDialog
              client={client}
              workspaceId={workspaceId}
              onClose={close}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
  }

  function button(label: string) {
    return Array.from(portal.querySelectorAll('button')).find(
      (b) => b.textContent === label,
    );
  }

  async function click(label: string) {
    await act(async () => button(label)!.click());
  }

  function input(label: string) {
    return portal.querySelector<HTMLInputElement>(
      `input[aria-label="GitHub ${label}"]`,
    )!;
  }

  async function type(label: string, value: string) {
    const field = input(label);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('uses only managed status/set POSTs for save, rotation and clearing to a channel fallback', async () => {
    fetch
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json(saved))
      .mockResolvedValueOnce(Response.json(saved))
      .mockResolvedValueOnce(Response.json({ ...saved, source: 'channel' }));
    await render();
    expect(portal.textContent).toContain('GitHub PRs');
    expect(input('token').type).toBe('password');
    expect(button('Save')!.disabled).toBe(true);
    await type('token', ' first-test-value ');
    await type('host', ' ghe.example.com ');
    await click('Save');
    await click('Update token');
    expect(input('host').value).toBe(saved.host);
    expect(input('token').value).toBe('');
    await type('token', 'rotation-test-value');
    await click('Save');
    await click('Clear token');
    expect(portal.textContent).toContain('Fallback: GitHub Channel token');
    expect(button('Clear token')).toBeUndefined();
    expect(button('Configure token')).toBeDefined();
    expect(
      fetch.mock.calls.map(([url, init]) => [
        url,
        init?.method,
        JSON.parse(String(init?.body)),
      ]),
    ).toEqual([
      [`${prefix}status`, 'POST', { workspaceId: 'one' }],
      [
        `${prefix}set`,
        'POST',
        { workspaceId: 'one', token: 'first-test-value', host: saved.host },
      ],
      [
        `${prefix}set`,
        'POST',
        { workspaceId: 'one', token: 'rotation-test-value', host: saved.host },
      ],
      [`${prefix}set`, 'POST', { workspaceId: 'one', clear: true }],
    ]);
  });

  it('localizes the dialog and the full fallback label', async () => {
    fetch.mockResolvedValueOnce(Response.json({ ...saved, source: 'channel' }));
    await render('one', 'ja');
    expect(portal.textContent).toContain('Git HTTPS 認証情報');
    expect(portal.textContent).toContain('プルリクエスト');
    expect(portal.querySelector('[role="status"]')?.textContent).toBe(
      '代替認証：GitHub チャネルトークン (ghe.example.com)',
    );
  });

  it('clears on submit before the response, preserves operator errors and suppresses echoed tokens', async () => {
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const logs = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
    ];
    const pending = Promise.withResolvers<Response>();
    fetch
      .mockResolvedValueOnce(Response.json(empty))
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('unexpected: second-test-value'));
    await render();
    await type('token', 'reader-test-value');
    button('Save')!.focus();
    await click('Save');
    expect(document.activeElement).toBe(
      portal.querySelector('[role="status"]'),
    );
    expect(input('token').value).toBe('');
    expect(input('token').disabled).toBe(true);
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
      workspaceId: 'one',
      token: 'reader-test-value',
    });
    await act(async () =>
      pending.resolve(
        Response.json(
          { error: { code: 'forbidden', message: 'Operator required' } },
          { status: 403 },
        ),
      ),
    );
    expect(portal.querySelector('[role="alert"]')?.textContent).toBe(
      'Operator required',
    );
    expect(document.activeElement).toBe(input('token'));
    expect(button('Save')!.disabled).toBe(true);
    await type('token', 'second-test-value');
    await click('Save');
    expect(portal.innerHTML).not.toContain('second-test-value');
    expect(portal.textContent).toContain('Failed to save GitHub token');
    expect(input('token').value).toBe('');
    expect(network).not.toHaveBeenCalled();
    for (const spy of [storage, ...logs]) {
      expect(spy.mock.calls.flat().map(String).join(' ')).not.toContain(
        '-test-value',
      );
    }
  });

  it('keeps focus on Close if the user moved there while saving', async () => {
    const pending = Promise.withResolvers<Response>();
    fetch
      .mockResolvedValueOnce(Response.json(empty))
      .mockReturnValueOnce(pending.promise);
    await render();
    await type('token', 'synthetic-test-value');
    await click('Save');
    const closeButton = portal.querySelector<HTMLButtonElement>(
      '[data-dialog-close]',
    )!;
    closeButton.focus();
    await act(async () => pending.reject(new Error('Save failed')));
    expect(portal.querySelector('[role="alert"]')?.textContent).toBe(
      'Save failed',
    );
    expect(document.activeElement).toBe(closeButton);
  });

  it('drops late reads and writes after switching workspaces', async () => {
    const read = Promise.withResolvers<Response>();
    const write = Promise.withResolvers<Response>();
    fetch
      .mockReturnValueOnce(read.promise)
      .mockResolvedValueOnce(Response.json({ ...empty, workspaceId: 'two' }))
      .mockReturnValueOnce(write.promise)
      .mockResolvedValueOnce(
        Response.json({
          ...empty,
          workspaceId: 'three',
          configured: true,
          source: 'local_gh',
          localGhFallbackEnabled: true,
        }),
      );
    await render();
    await render('two');
    await type('token', 'another-test-value');
    await click('Save');
    await render('three');
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetch.mock.calls[2][1]?.signal?.aborted).toBe(true);
    await act(async () => {
      read.resolve(Response.json(saved));
      write.resolve(Response.json({ ...saved, workspaceId: 'two' }));
    });
    expect(portal.textContent).toContain('Fallback: Host gh CLI login');
    expect(button('Clear token')).toBeUndefined();
    await click('Configure token');
    expect(input('host').value).toBe('');
    expect(input('token').value).toBe('');
  });

  it('allows only retry after a failed status request until status is known', async () => {
    const pending = Promise.withResolvers<Response>();
    fetch
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(Response.json(empty));
    await render();
    expect(button('Configure token')?.disabled).toBe(true);
    await act(async () => pending.reject(new Error('status unavailable')));
    await click('Configure token');
    expect(input('token')).toBeNull();
    expect(input('host')).toBeNull();
    expect(button('Save')).toBeUndefined();
    expect(button('Clear token')).toBeUndefined();
    await click('Retry');
    await type('token', 'synthetic-only');
    expect(button('Save')?.disabled).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('wipes unsent values on switch and restores the opener on Escape', async ({
    onTestFinished,
  }) => {
    const opener = document.createElement('button');
    document.body.append(opener);
    onTestFinished(() => opener.remove());
    opener.focus();
    fetch
      .mockResolvedValueOnce(Response.json(empty))
      .mockResolvedValueOnce(Response.json({ ...empty, workspaceId: 'two' }));
    await render();
    const first = input('token');
    await type('token', 'unsent-one');
    await render('two');
    expect(first.value).toBe('');
    const second = input('token');
    expect(second.value).toBe('');
    close.mockImplementation(() => root.render(null));
    await type('token', 'unsent-two');
    await act(async () => {
      second.focus();
      expect(document.activeElement).toBe(second);
      second.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(opener);
    expect(second.value).toBe('');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
