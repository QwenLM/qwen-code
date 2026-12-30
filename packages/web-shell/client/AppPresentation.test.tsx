// @vitest-environment jsdom
import {
  approvalModesProbe,
  editorAddTags,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  mockWorkspaceActions,
  mockFollowup,
  testState,
  rawEnqueuePrompt,
  editLastQueuedPrompt,
  editorCommit,
  editorFocus,
  overloadPauseStub,
  mentionApiSpy,
  App,
  renderApp,
  flush,
  clickSubmit,
  deferred,
  makePendingPermissionBlock,
  makePlanPermissionBlock,
} from './test/app-fixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import {
  DaemonHttpError,
  type DaemonSessionShellTaskStatus,
  type DaemonSettingDescriptor,
} from '@qwen-code/sdk/daemon';
import type { WebShellApi } from './App';
import type { WebShellFooterRenderInfo } from './customization';

import { type WebShellSidebarPrimaryNavItem } from './components/sidebar/WebShellSidebar';

import { offlineDaemon } from './daemon/availability.test-fixtures.js';

import { HotkeySetter } from './live/HotkeySetter';
import { TOUCH_COMPOSER_QUERY } from './hooks/useIsTouchComposer';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';

describe('modelPicker customization plumbing', () => {
  it('shares and updates the host picker configuration through customization', async () => {
    const first = { mountHeader: () => null };
    const second = { displayContentByModelId: { qwen: () => null } };
    const { rerender } = renderApp({ modelPicker: first });
    await flush();
    expect(testState.latestModelPicker).toBe(first);

    rerender({ modelPicker: second });
    await flush();
    expect(testState.latestModelPicker).toBe(second);

    rerender({});
    await flush();
    expect(testState.latestModelPicker).toBeUndefined();
  });

  it.each(['workspace', 'standalone'] as const)(
    'uses the main %s composer scope and preserves the full daemon base URL',
    async (kind) => {
      mockConnection.sessionContext =
        kind === 'workspace' ? { kind, cwd: '/tmp/project' } : { kind };
      mockWorkspace.baseUrl = 'https://models.example/daemon/proxy';
      renderApp();
      await flush();
      expect(testState.latestChatEditorProps?.modelPickerScope).toEqual({
        sessionId: 'session-1',
        workspaceCwd: kind === 'workspace' ? '/tmp/project' : undefined,
        daemonBaseUrl: 'https://models.example/daemon/proxy',
      });
    },
  );
});

describe('fileUploadEnabled customization plumbing', () => {
  it.each(['upload', 'attach'] as const)(
    'passes the %s drop preference to composers',
    (fileDropAction) => {
      const { container } = renderApp({ fileDropAction });
      expect(
        container
          .querySelector('[data-web-shell-composer]')
          ?.getAttribute('data-file-drop-action'),
      ).toBe(fileDropAction);
    },
  );

  it('reaches the composer customization when the host disables upload', () => {
    const { container } = renderApp({ fileUploadEnabled: false });
    const composer = container.querySelector('[data-web-shell-composer]');
    expect(composer?.getAttribute('data-file-upload-enabled')).toBe('false');
  });

  it('leaves the customization unset when the prop is omitted', () => {
    const { container } = renderApp({});
    const composer = container.querySelector('[data-web-shell-composer]');
    expect(composer?.hasAttribute('data-file-upload-enabled')).toBe(false);
  });

  it('reaches the composer customization with the upload directory', () => {
    const { container } = renderApp({ fileUploadDirectory: 'uploads' });
    const composer = container.querySelector('[data-web-shell-composer]');
    expect(composer?.getAttribute('data-file-upload-directory')).toBe(
      'uploads',
    );
  });

  it('leaves the upload directory unset when the prop is omitted', () => {
    const { container } = renderApp({});
    const composer = container.querySelector('[data-web-shell-composer]');
    expect(composer?.hasAttribute('data-file-upload-directory')).toBe(false);
  });
});

describe('artifact customization plumbing', () => {
  it('reaches artifact renderers from the host prop', async () => {
    const { container } = renderApp({
      artifact: { renderImage: () => null },
    });
    await flush();
    const composer = container.querySelector('[data-web-shell-composer]');
    expect(composer?.getAttribute('data-artifact-image-renderer')).toBe('true');
  });

  it('keeps shallow-equal artifact customization stable and forwards renderer changes', async () => {
    const renderActions = () => null;
    const artifact = { renderActions };
    const { rerender } = renderApp({ artifact });
    await flush();
    expect(testState.latestArtifactCustomization).toBe(artifact);

    rerender({ artifact: { renderActions } });
    await flush();
    expect(testState.latestArtifactCustomization).toBe(artifact);

    const nextRenderActions = () => false;
    rerender({ artifact: { renderActions: nextRenderActions } });
    await flush();
    expect(testState.latestArtifactCustomization?.renderActions).toBe(
      nextRenderActions,
    );
  });
});

describe('App connection error reporting (#10406)', () => {
  it.each(['session_writer_conflict', 'session_writer_unavailable'])(
    'presents a direct standalone restore %s locally and retries the same session',
    async (code) => {
      mockConnection.sessionContext = { kind: 'standalone' };
      mockConnection.sessionId = 'fenced';
      mockConnection.status = 'error';
      mockConnection.error = 'writer fenced';
      mockConnection.standaloneSession = { errorCode: code };
      const onError = vi.fn();
      const { container, rerender } = renderApp({ onError });
      await flush();
      const banner = container.querySelector(
        '[data-testid="standalone-writer-blocked"]',
      );
      expect(banner?.textContent).toContain('fenced');
      expect(onError).not.toHaveBeenCalled();
      expect(testState.latestChatEditorProps).toMatchObject({ disabled: true });
      const retry = deferred<void>();
      mockSessionActions.loadSession.mockReturnValueOnce(retry.promise);
      await act(async () => {
        (banner?.querySelector('button') as HTMLButtonElement)?.click();
        (banner?.querySelector('button') as HTMLButtonElement)?.click();
      });
      expect(banner?.querySelector('button')?.disabled).toBe(true);
      expect(mockSessionActions.loadSession).toHaveBeenCalledOnce();
      await act(async () => retry.reject(new Error('still fenced')));
      expect(banner?.querySelector('button')?.disabled).toBe(false);
      expect(mockSessionActions.loadSession).toHaveBeenCalledWith('fenced', {
        workspaceCwd: undefined,
        sessionContext: { kind: 'standalone' },
      });
      mockConnection.status = 'connected';
      mockConnection.error = undefined;
      mockConnection.standaloneSession = {};
      rerender({ onError });
      await flush();
      expect(testState.latestChatEditorProps).toMatchObject({
        disabled: false,
      });
      expect(
        container.querySelector('[data-testid="standalone-writer-blocked"]'),
      ).toBeNull();
      mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
      mockConnection.sessionId = 'different';
      mockConnection.standaloneSession = undefined;
      mockConnection.error = 'unrelated error';
      rerender({ onError });
      await flush();
      expect(
        container.querySelector('[data-testid="standalone-writer-blocked"]'),
      ).toBeNull();
      expect(onError).toHaveBeenCalledOnce();
    },
  );

  it('reports a persistent connection error once even while host re-renders pass a fresh inline onError', async () => {
    // Daemon unreachable: connection.error persists. A host may store each
    // reported error in its own state, which re-renders the host and hands
    // App an onError with a fresh identity (inline or otherwise). Before the
    // fix, every new callback identity re-fired the notification effect for
    // the same persistent error — an infinite re-render loop.
    mockConnection.error = 'daemon unreachable';
    const calls: string[] = [];
    const HOST_NOTICE_CAP = 5;

    function Host() {
      const [noticeCount, setNoticeCount] = useState(0);
      return (
        <App
          sidebar={{ enabled: true }}
          header={{}}
          onError={(error: Error) => {
            calls.push(error.message);
            if (noticeCount < HOST_NOTICE_CAP) {
              setNoticeCount((count) => count + 1);
            }
          }}
        />
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Host />);
    });
    await flush();
    await act(async () => {
      root.unmount();
    });
    container.remove();

    expect(calls).toEqual(['daemon unreachable']);
  });

  it('still reports when the connection error changes to a different value', async () => {
    mockConnection.error = 'daemon unreachable';
    const calls: string[] = [];
    const { rerender } = renderApp({
      onError: (error) => calls.push(error.message),
    });
    await flush();
    expect(calls).toEqual(['daemon unreachable']);

    mockConnection.error = 'session missing';
    rerender({ onError: (error) => calls.push(error.message) });
    await flush();

    expect(calls).toEqual(['daemon unreachable', 'session missing']);
  });

  it('reports a recurring error again after the connection recovers', async () => {
    mockConnection.error = 'daemon unreachable';
    const calls: string[] = [];
    const onError = (error: Error) => calls.push(error.message);
    const { rerender } = renderApp({ onError });
    await flush();
    expect(calls).toEqual(['daemon unreachable']);

    mockConnection.error = undefined;
    rerender({ onError });
    await flush();

    mockConnection.error = 'daemon unreachable';
    rerender({ onError });
    await flush();

    expect(calls).toEqual(['daemon unreachable', 'daemon unreachable']);
  });

  it('delivers a persistent error once when the host attaches onError after it appears', async () => {
    // onError is optional: a host may mount while a connection error is
    // already active and only attach its handler on a later render. The
    // pending error must still be delivered exactly once.
    mockConnection.error = 'daemon unreachable';
    const calls: string[] = [];
    const { rerender } = renderApp({});
    await flush();
    expect(calls).toEqual([]);

    rerender({ onError: (error) => calls.push(error.message) });
    await flush();

    expect(calls).toEqual(['daemon unreachable']);
  });
});

describe('brand resolution', () => {
  it('reports an empty brand once the daemon settles with none configured', async () => {
    // Reporting the empty brand only happens once the fetch settles — that is
    // what lets the standalone entry clear branding cached from an earlier
    // daemon. Before `brandSettled` existed, that cache could only be permanent.
    mockWorkspace.brand = {};
    mockWorkspace.brandSettled = true;
    const resolved: unknown[] = [];
    renderApp({
      onBrandResolved: (brand) => resolved.push(brand),
    });
    await flush();

    expect(resolved.at(-1)).toEqual({});
  });

  it('reports nothing while the brand fetch is in flight, so the tab is not reset mid-load', async () => {
    // `brandSettled` is false here, which is also the in-flight state. Reporting
    // the built-in brand at that point would make the standalone entry clear
    // its pre-paint cache on every load and flash branded → default → branded
    // in the tab. An older daemon without `GET /brand` settles via the
    // rejection path and IS reported (the case above).
    const resolved: unknown[] = [];
    renderApp({ onBrandResolved: (brand) => resolved.push(brand) });
    await flush();

    expect(resolved).toEqual([]);
  });

  it('fires when the daemon brand arrives after an unsettled mount', async () => {
    // Production never starts settled: the provider mounts in flight and
    // flips both fields once `client.brand()` resolves. If the gate ever
    // stopped being re-read per render, `onBrandResolved` would never fire
    // in standalone mode and the whole white-label feature would no-op.
    const resolved: unknown[] = [];
    const { rerender } = renderApp({
      onBrandResolved: (brand) => resolved.push(brand),
    });
    await flush();
    expect(resolved).toEqual([]);

    mockWorkspace.brand = { name: 'Daemon Brand' };
    mockWorkspace.brandSettled = true;
    rerender({ onBrandResolved: (brand) => resolved.push(brand) });
    await flush();

    expect(resolved).toEqual([{ name: 'Daemon Brand' }]);
  });

  it('reports nothing for a nullish host brand while the daemon is still answering', async () => {
    // A host whose brand comes from JSON page config passes `null` when
    // nothing is configured. The resolution expression treats null as absent,
    // so the gate must too — otherwise the in-flight state fires `{}`, which
    // resets the tab title and deletes the pre-paint cache on every load.
    const resolved: unknown[] = [];
    renderApp({
      brand: null as unknown as { name: string },
      onBrandResolved: (brand) => resolved.push(brand),
    });
    await flush();

    expect(resolved).toEqual([]);
  });

  it('lets the host prop replace a daemon brand that carries a logo', async () => {
    // The takeover is whole-object, not field-merge: with a daemon logo in
    // play, a host that passes only a name must receive exactly that name —
    // no operator artwork leaking into the host's payload (and from there
    // into the host page's favicon).
    mockWorkspace.brand = {
      name: 'Daemon Brand',
      logoDataUri: 'data:image/svg+xml,DAEMON',
    };
    mockWorkspace.brandSettled = true;
    const resolved: unknown[] = [];
    renderApp({
      brand: { name: 'Host Brand' },
      onBrandResolved: (brand) => resolved.push(brand),
    });
    await flush();

    expect(resolved.at(-1)).toEqual({ name: 'Host Brand' });
  });

  it('reports an empty brand again when the host withdraws the prop', async () => {
    // brandSettled is true even though the daemon contributed nothing, so
    // withdrawing the prop resolves to the built-in brand — a host that was
    // told to apply its own brand must learn the revocation, not keep it.
    mockWorkspace.brandSettled = true;
    const resolved: unknown[] = [];
    const { rerender } = renderApp({
      brand: { name: 'Host Brand' },
      onBrandResolved: (brand) => resolved.push(brand),
    });
    await flush();
    expect(resolved.at(-1)).toEqual({ name: 'Host Brand' });

    rerender({ onBrandResolved: (brand) => resolved.push(brand) });
    await flush();

    expect(resolved.at(-1)).toEqual({});
  });

  it('reports the daemon-resolved brand when the host passes no prop', async () => {
    mockWorkspace.brand = { name: 'Daemon Brand' };
    mockWorkspace.brandSettled = true;
    const resolved: unknown[] = [];
    renderApp({ onBrandResolved: (brand) => resolved.push(brand) });
    await flush();

    expect(resolved.at(-1)).toEqual({ name: 'Daemon Brand' });
  });

  it('passes a daemon-resolved logo URI through to the host callback', async () => {
    mockWorkspace.brand = {
      name: 'Daemon Brand',
      logoDataUri: 'data:image/svg+xml,DAEMON',
    };
    mockWorkspace.brandSettled = true;
    const resolved: unknown[] = [];
    renderApp({ onBrandResolved: (brand) => resolved.push(brand) });
    await flush();

    expect(resolved.at(-1)).toEqual({
      name: 'Daemon Brand',
      logoDataUri: 'data:image/svg+xml,DAEMON',
    });
  });

  it('lets the host prop replace the daemon-resolved brand outright', async () => {
    mockWorkspace.brand = { name: 'Daemon Brand' };
    const resolved: unknown[] = [];
    renderApp({
      brand: { name: 'Host Brand' },
      onBrandResolved: (brand) => resolved.push(brand),
    });
    await flush();

    expect(resolved.at(-1)).toEqual({ name: 'Host Brand' });
    expect(resolved).not.toContainEqual({ name: 'Daemon Brand' });
  });

  it('treats an empty host name as unset rather than reporting it to the document', async () => {
    // `""` means "use the built-in name" everywhere in-shell; a host writing
    // `document.title` from this payload must not receive an empty string it
    // would render as `" Web chat"`.
    const resolved: unknown[] = [];
    renderApp({
      brand: { name: '' },
      onBrandResolved: (brand) => resolved.push(brand),
    });
    await flush();

    expect(resolved.at(-1)).toEqual({});
  });

  it('reports the host prop without waiting for the daemon', async () => {
    const resolved: unknown[] = [];
    renderApp({
      brand: { name: 'Host Brand' },
      onBrandResolved: (brand) => resolved.push(brand),
    });
    await flush();

    expect(resolved.at(-1)).toEqual({ name: 'Host Brand' });
  });

  it('does not re-fire for a host that passes fresh but equal inline props', async () => {
    // The README shows exactly this shape. Keying the effect on object identity
    // fires it on every render, and a handler that stores the value re-renders
    // into the next call — an unbounded loop that hangs the host page. The
    // callback identity is also fresh on the last render, and `logo` (a React
    // node) is deliberately excluded from the dependency key.
    const handler = vi.fn();
    const { rerender } = renderApp({
      brand: { name: 'Host Brand', logo: <span /> },
      onBrandResolved: handler,
    });
    await flush();

    rerender({
      brand: { name: 'Host Brand', logo: <span /> },
      onBrandResolved: handler,
    });
    await flush();
    rerender({
      brand: { name: 'Host Brand', logo: <span /> },
      onBrandResolved: (b) => handler(b),
    });
    await flush();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenLastCalledWith({ name: 'Host Brand' });
  });

  it('reports a changed brand name again', async () => {
    const handler = vi.fn();
    const { rerender } = renderApp({
      brand: { name: 'First' },
      onBrandResolved: handler,
    });
    await flush();

    rerender({ brand: { name: 'Second' }, onBrandResolved: handler });
    await flush();

    expect(handler).toHaveBeenLastCalledWith({ name: 'Second' });
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe('chat width styles', () => {
  it('applies the host maximum to responsive content', async () => {
    const { container } = renderApp({ chatMaxWidth: 720 });
    await flush();

    expect(
      container
        .querySelector<HTMLElement>('[data-web-shell-root]')
        ?.style.getPropertyValue('--chat-responsive-content-width'),
    ).toBe('min(720px, clamp(440px, 85cqw, calc(100cqw - 128px)))');
  });
});

describe('settings-derived theme and language (#11955)', () => {
  function themeSetting(effective: string): DaemonSettingDescriptor {
    return {
      key: 'ui.theme',
      type: 'string',
      label: 'Theme',
      category: 'UI',
      requiresRestart: false,
      default: 'Qwen Dark',
      values: { effective, user: effective },
    };
  }

  function languageSetting(effective: string): DaemonSettingDescriptor {
    return {
      key: 'general.language',
      type: 'enum',
      label: 'Language: UI',
      category: 'General',
      requiresRestart: true,
      default: 'auto',
      values: { effective, user: effective },
    };
  }

  it('resolves ui.theme from settings and notifies the host when no theme prop is passed', async () => {
    // The standalone entry now passes "no opinion" when neither the URL nor
    // localStorage holds a value; the settings branch must both apply the
    // theme and report it so document chrome can follow (#11955).
    testState.settings = [themeSetting('Qwen Light')];
    const onThemeResolved = vi.fn();
    const { container } = renderApp({ onThemeResolved });
    await flush();

    expect(
      container
        .querySelector('[data-web-shell-root]')
        ?.classList.contains('dark'),
    ).toBe(false);
    expect(onThemeResolved).toHaveBeenCalledWith('light');
  });

  it('lets an explicit theme prop win over ui.theme and skips the resolution callback', async () => {
    // Host-override contract: an opinionated host (?theme=, stored choice,
    // embedder) must not be disturbed by settings.
    testState.settings = [themeSetting('Qwen Light')];
    const onThemeResolved = vi.fn();
    renderApp({ theme: 'dark', onThemeResolved });
    await flush();

    expect(onThemeResolved).not.toHaveBeenCalled();
  });

  it('resolves general.language from settings and normalizes it for the host', async () => {
    testState.settings = [languageSetting('zh')];
    const onLanguageResolved = vi.fn();
    const { container } = renderApp({ onLanguageResolved });
    await flush();

    expect(
      container.querySelector('[data-web-shell-root]')?.getAttribute('lang'),
    ).toBe('zh-CN');
    expect(onLanguageResolved).toHaveBeenCalledWith('zh-CN');
  });

  it('lets an explicit language prop win over general.language', async () => {
    testState.settings = [languageSetting('zh')];
    const onLanguageResolved = vi.fn();
    renderApp({ language: 'en', onLanguageResolved });
    await flush();

    expect(onLanguageResolved).not.toHaveBeenCalled();
  });

  it('keeps an explicit language authoritative during a workspace language change', async () => {
    testState.settings = [languageSetting('en')];
    const onLanguageChange = vi.fn();
    const onLanguageResolved = vi.fn();
    const { container } = renderApp({
      language: 'zh-CN',
      onLanguageChange,
      onLanguageResolved,
    });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      const button = container.querySelector<HTMLButtonElement>(
        '[data-testid="change-language-workspace"]',
      );
      expect(button).not.toBeNull();
      button?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-web-shell-root]')?.getAttribute('lang'),
    ).toBe('zh-CN');
    expect(onLanguageChange).not.toHaveBeenCalled();
    expect(onLanguageResolved).not.toHaveBeenCalled();
  });

  it('adopts the applied workspace UI language after a higher-priority override', async () => {
    testState.settings = [languageSetting('zh')];
    mockWorkspaceActions.setUiLanguage.mockResolvedValueOnce({
      language: 'zh',
      outputLanguage: null,
      refresh: { runtimes: 1, sessions: 1, failed: 0 },
    });
    const onLanguageResolved = vi.fn();
    const onLanguageChange = vi.fn();
    const { container } = renderApp({ onLanguageResolved, onLanguageChange });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      const button = container.querySelector<HTMLButtonElement>(
        '[data-testid="change-language-workspace"]',
      );
      expect(button).not.toBeNull();
      button!.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledWith(
      'en',
      'workspace',
      expect.any(String),
    );
    expect(
      container.querySelector('[data-web-shell-root]')?.getAttribute('lang'),
    ).toBe('zh-CN');
    expect(onLanguageResolved).toHaveBeenLastCalledWith('zh-CN');
    expect(onLanguageChange).not.toHaveBeenCalled();
  });

  it('persists the applied user UI language through the host callback', async () => {
    testState.settings = [languageSetting('en')];
    mockWorkspaceActions.setUiLanguage.mockResolvedValueOnce({
      language: 'zh',
      outputLanguage: null,
      refresh: { runtimes: 1, sessions: 1, failed: 0 },
    });
    const onLanguageResolved = vi.fn();
    const onLanguageChange = vi.fn();
    const { container } = renderApp({ onLanguageResolved, onLanguageChange });
    await flush();

    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('/language ui ru');
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-web-shell-root]')?.getAttribute('lang'),
    ).toBe('zh-CN');
    expect(onLanguageResolved).toHaveBeenLastCalledWith('zh-CN');
    expect(onLanguageChange).toHaveBeenCalledWith('zh-CN');
  });

  it('warns about partial UI language refresh without rolling back the saved choice', async () => {
    testState.settings = [languageSetting('zh')];
    mockWorkspaceActions.setUiLanguage.mockResolvedValueOnce({
      language: 'en',
      outputLanguage: null,
      refresh: { runtimes: 1, sessions: 0, failed: 1 },
    });
    const onToast = vi.fn();
    const onError = vi.fn();
    const { container } = renderApp({ onToast, onError });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      const button = container.querySelector<HTMLButtonElement>(
        '[data-testid="change-language-workspace"]',
      );
      expect(button).not.toBeNull();
      button!.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-web-shell-root]')?.getAttribute('lang'),
    ).toBe('en');
    expect(onToast).toHaveBeenCalledWith('warning', expect.any(String));
    expect(onError).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledOnce();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('keeps explicit host UI language authoritative over the applied route locale', async () => {
    testState.settings = [languageSetting('en')];
    mockWorkspaceActions.setUiLanguage.mockResolvedValueOnce({
      language: 'ru',
      outputLanguage: null,
      refresh: { runtimes: 1, sessions: 1, failed: 0 },
    });
    const onLanguageResolved = vi.fn();
    const onLanguageChange = vi.fn();
    const { container } = renderApp({
      language: 'zh-CN',
      onLanguageResolved,
      onLanguageChange,
    });
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      const button = container.querySelector<HTMLButtonElement>(
        '[data-testid="change-language-workspace"]',
      );
      expect(button).not.toBeNull();
      button!.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledWith(
      'en',
      'workspace',
      expect.any(String),
    );
    expect(
      container.querySelector('[data-web-shell-root]')?.getAttribute('lang'),
    ).toBe('zh-CN');
    expect(onLanguageResolved).not.toHaveBeenCalled();
    expect(onLanguageChange).not.toHaveBeenCalled();
  });

  it('never turns a rolled-back settings language pick into a host opinion', async () => {
    // With no language prop, the resolved value is settings-derived. If the
    // /language sync fails, the rollback must restore it through the
    // observe-only channel — handing it to onLanguageChange would persist it
    // as the entry's own opinion and shadow every later settings.json edit
    // (#11955).
    testState.settings = [languageSetting('zh')];
    const onLanguageChange = vi.fn();
    const onLanguageResolved = vi.fn();
    const { container } = renderApp({ onLanguageChange, onLanguageResolved });
    await flush();
    expect(onLanguageResolved).toHaveBeenLastCalledWith('zh-CN');

    mockWorkspaceActions.setUiLanguage.mockRejectedValueOnce(
      new Error('daemon refused'),
    );
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    await act(async () => {
      const button = container.querySelector<HTMLButtonElement>(
        '[data-testid="change-language-workspace"]',
      );
      expect(button).not.toBeNull();
      button?.click();
      await Promise.resolve();
    });
    await flush();

    // The optimistic pick and the rollback both steer document chrome only.
    expect(onLanguageResolved).toHaveBeenLastCalledWith('zh-CN');
    expect(onLanguageChange).not.toHaveBeenCalled();
  });

  it('does not roll back an accepted language pick when settings refresh fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    testState.settings = [languageSetting('zh')];
    const onLanguageResolved = vi.fn();
    const { container } = renderApp({ onLanguageResolved });
    await flush();
    mockSessionActions.refreshCommands.mockRejectedValueOnce(
      new Error('refresh failed'),
    );
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="change-language-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(onLanguageResolved).toHaveBeenLastCalledWith('en');
  });

  it('does not persist a composer language pick rejected by the daemon', async () => {
    testState.settings = [languageSetting('zh')];
    const onLanguageChange = vi.fn();
    const onLanguageResolved = vi.fn();
    renderApp({ onLanguageChange, onLanguageResolved });
    await flush();
    mockWorkspaceActions.setUiLanguage.mockRejectedValueOnce(
      new Error('daemon refused'),
    );

    await act(async () => {
      expect(testState.latestChatEditorProps).toBeDefined();
      testState.latestChatEditorProps?.onSubmit('/language ui en');
      await Promise.resolve();
    });
    await flush();

    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onLanguageResolved).toHaveBeenLastCalledWith('zh-CN');
    expect(onLanguageChange).not.toHaveBeenCalled();
  });

  it('keeps the resolved channel silent for a host-controlled composer language change', async () => {
    const onLanguageResolved = vi.fn();
    renderApp({ language: 'en', onLanguageResolved });
    await flush();
    mockWorkspaceActions.setUiLanguage.mockRejectedValueOnce(
      new Error('daemon refused'),
    );

    await act(async () => {
      expect(testState.latestChatEditorProps).toBeDefined();
      testState.latestChatEditorProps?.onSubmit('/language ui zh');
      await Promise.resolve();
    });
    await flush();

    expect(mockWorkspaceActions.setUiLanguage).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onLanguageResolved).not.toHaveBeenCalled();
  });
});

describe('Arabic RTL layout', () => {
  it('sets dir="rtl" and lang="ar" on the shell and portal roots', async () => {
    const { container } = renderApp({ language: 'ar' });
    await flush();

    const root = container.querySelector<HTMLElement>('[data-web-shell-root]');
    const portal = document.body.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    expect(root?.getAttribute('lang')).toBe('ar');
    expect(root?.getAttribute('dir')).toBe('rtl');
    expect(portal?.getAttribute('lang')).toBe('ar');
    expect(portal?.getAttribute('dir')).toBe('rtl');
  });

  it('opens the floating right panel drawer from the left edge in Arabic RTL mode', async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    try {
      const { container } = renderApp({ language: 'ar' });
      await flush();

      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="تبديل اللوحة الجانبية"]',
          )
          ?.click();
      });
      await flush();

      const drawerContent = document.querySelector<HTMLElement>(
        '[data-web-shell-portal-root] [data-slot="drawer-content"]',
      );
      expect(drawerContent).not.toBeNull();
      expect(drawerContent?.getAttribute('data-vaul-drawer-direction')).toBe(
        'left',
      );
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('mirrors docked right-panel pointer drag resize deltas in Arabic RTL mode', async () => {
    const originalInnerWidth = Object.getOwnPropertyDescriptor(
      window,
      'innerWidth',
    );
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 1400,
    });
    try {
      const { container } = renderApp({ language: 'ar' });
      await flush();

      act(() => {
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="تبديل اللوحة الجانبية"]',
          )
          ?.click();
      });
      await flush();

      const separator = container.querySelector<HTMLElement>(
        '[role="separator"][aria-orientation="vertical"]',
      );
      expect(separator).not.toBeNull();
      expect(separator?.getAttribute('aria-valuenow')).toBe('320');
      if (!separator!.setPointerCapture) {
        separator!.setPointerCapture = () => {};
        separator!.hasPointerCapture = () => false;
        separator!.releasePointerCapture = () => {};
      }

      act(() => {
        separator!.dispatchEvent(
          new MouseEvent('pointerdown', {
            bubbles: true,
            clientX: 300,
          }),
        );
        window.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true, clientX: 450 }),
        );
        window.dispatchEvent(
          new MouseEvent('pointerup', { bubbles: true, clientX: 450 }),
        );
      });
      expect(separator?.getAttribute('aria-valuenow')).toBe('470');

      act(() => {
        separator!.dispatchEvent(
          new MouseEvent('pointerdown', {
            bubbles: true,
            clientX: 450,
          }),
        );
        window.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true, clientX: 350 }),
        );
        window.dispatchEvent(
          new MouseEvent('pointerup', { bubbles: true, clientX: 350 }),
        );
      });
      expect(separator?.getAttribute('aria-valuenow')).toBe('370');
    } finally {
      if (originalInnerWidth) {
        Object.defineProperty(window, 'innerWidth', originalInnerWidth);
      }
    }
  });

  // The five full-page headers share one back control; four of them paint an
  // inline SVG rather than the shared icon, so each needs its own mirror.
  it('mirrors the back arrow on every full page in Arabic', async () => {
    const originalInnerWidth = Object.getOwnPropertyDescriptor(
      window,
      'innerWidth',
    );
    // Below the rail breakpoint, where the back button is the way out.
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 700,
    });
    mockConnection.supportedCommands = { workflowsEnabled: true };
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['autofix_pr_watches'],
    };
    try {
      const { container } = renderApp({
        language: 'ar',
        sidebar: { showLive: true, primaryNav: { items: ['live'] } },
      });
      await flush();

      const expectMirroredBack = (page: string) => {
        const arrow = container.querySelector(
          `[data-testid="${page}"] [class*="fullPageBack"] svg`,
        );
        expect(arrow).not.toBeNull();
        expect(arrow!.getAttribute('class') ?? '').toContain(
          'rtl:-scale-x-100',
        );
      };
      const submit = async (command: string) => {
        testState.prompt = command;
        await clickSubmit(container);
        await flush();
      };

      await submit('/schedule');
      expectMirroredBack('scheduled-tasks-page');

      await submit('/workflows');
      expectMirroredBack('workflow-runs-page');

      await submit('/goal');
      expectMirroredBack('goals-page');

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-pr-watches"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
      expectMirroredBack('pr-watches-page');

      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-live"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
      expectMirroredBack('live-settings-page');
    } finally {
      if (originalInnerWidth) {
        Object.defineProperty(window, 'innerWidth', originalInnerWidth);
      }
    }
  });

  // The in-place panel header paints its own inline chevron instead of the
  // shared icon, so the five full-page mirrors above never reach it.
  it('mirrors the in-place panel back chevron in Arabic', async () => {
    const { container } = renderApp({ language: 'ar' });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    const arrow = container.querySelector('[data-testid="panel-back"] svg');
    expect(arrow).not.toBeNull();
    expect(arrow!.getAttribute('class') ?? '').toContain('rtl:-scale-x-100');
  });
});

describe('Web Shell sidebar entry settings', () => {
  const allEntries: readonly WebShellSidebarPrimaryNavItem[] = [
    'newTask',
    'prWatches',
    'goals',
    'artifacts',
    'channels',
  ];

  const sidebarSetting = (
    key: string,
    effective: boolean,
  ): DaemonSettingDescriptor => ({
    key,
    type: 'boolean',
    label: key,
    category: 'UI',
    requiresRestart: false,
    default: true,
    values: { effective },
  });

  const sidebar = (container: HTMLElement) =>
    container.querySelector('[data-testid="sidebar"]')!;

  const navItems = (container: HTMLElement) =>
    JSON.parse(sidebar(container).getAttribute('data-primary-nav-items')!);

  const renderWithEntries = async (
    items: readonly WebShellSidebarPrimaryNavItem[],
  ) => {
    const rendered = renderApp({ sidebar: { primaryNav: { items } } });
    await flush();
    return rendered;
  };

  it('keeps every entry while the switches are unset', async () => {
    const { container } = await renderWithEntries(allEntries);
    expect(navItems(container)).toEqual(allEntries);
  });

  it.each([
    ['ui.sidebar.showPrWatches', 'prWatches'],
    ['ui.sidebar.showGoals', 'goals'],
    ['ui.sidebar.showArtifacts', 'artifacts'],
  ])('hides only the entry that %s turns off', async (key, item) => {
    testState.settings = [sidebarSetting(key, false)];
    const { container } = await renderWithEntries(allEntries);
    expect(navItems(container)).toEqual(
      allEntries.filter((entry) => entry !== item),
    );
  });

  it('keeps every entry when the switches are explicitly on', async () => {
    testState.settings = [
      sidebarSetting('ui.sidebar.showPrWatches', true),
      sidebarSetting('ui.sidebar.showGoals', true),
      sidebarSetting('ui.sidebar.showArtifacts', true),
    ];
    const { container } = await renderWithEntries(allEntries);
    expect(navItems(container)).toEqual(allEntries);
  });

  it('drops the rail when the settings hide its only entry', async () => {
    testState.settings = [sidebarSetting('ui.sidebar.showGoals', false)];
    const { container } = await renderWithEntries(['goals']);
    expect(navItems(container)).toEqual([]);
    expect(sidebar(container).getAttribute('data-sidebar-layout')).toBe(
      'single',
    );
  });

  it('keeps the rail while its only entry is shown', async () => {
    testState.settings = [sidebarSetting('ui.sidebar.showGoals', true)];
    const { container } = await renderWithEntries(['goals']);
    expect(navItems(container)).toEqual(['goals']);
    expect(sidebar(container).getAttribute('data-sidebar-layout')).toBe('rail');
  });
});

describe('Standalone writer-blocked navigation', () => {
  it('keeps writer feedback local after a pending workspace and failed standalone open', async () => {
    const onError = vi.fn();
    const { container, rerender } = renderApp({ onError });
    await flush();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="select-other-workspace"]',
        )
        ?.click(),
    );
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      mockConnection.sessionContext = { kind: 'standalone' };
      mockConnection.workspaceCwd = '';
      mockConnection.sessionId = 'standalone-session-2';
      mockConnection.status = 'error';
      mockConnection.loadingTranscript = false;
      mockConnection.error = 'writer fenced';
      mockConnection.standaloneSession = {
        errorCode: 'session_writer_conflict',
      };
      throw new DaemonHttpError(
        409,
        { code: 'session_writer_conflict' },
        'writer fenced',
      );
    });
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-standalone-session"]',
        )
        ?.click(),
    );
    rerender({ onError });
    await flush();
    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      'standalone-session-2',
      {
        workspaceCwd: undefined,
        sessionContext: { kind: 'standalone' },
      },
    );
    expect
      .soft(
        container.querySelector('[data-testid="standalone-writer-blocked"]'),
      )
      .not.toBeNull();
    expect.soft(onError).not.toHaveBeenCalled();
    expect
      .soft(testState.latestChatEditorProps)
      .toMatchObject({ disabled: true });
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      mockConnection.error = 'writer still fenced';
      throw new DaemonHttpError(
        409,
        { code: 'session_writer_conflict' },
        'writer still fenced',
      );
    });
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-standalone-session"]',
        )
        ?.click(),
    );
    rerender({ onError });
    await flush();
    expect.soft(onError).not.toHaveBeenCalled();
  });

  it.each([
    'session_writer_conflict',
    'session_writer_unavailable',
    'session_writer_lost',
    'session_transcript_changed',
  ])('blocks queued writes and shows local feedback for %s', async (code) => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.sessionId = 'fenced';
    mockConnection.status = 'error';
    mockConnection.error = 'writer fenced';
    mockConnection.loadingTranscript = false;
    mockConnection.standaloneSession = { errorCode: code };
    const onError = vi.fn();
    const { container } = renderApp({ onError });
    await flush();
    expect(
      container.querySelector('[data-testid="standalone-writer-blocked"]'),
    ).not.toBeNull();
    expect(testState.latestChatEditorProps).toMatchObject({ disabled: true });
    expect(testState.queuedPromptWriteBlocked).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps direct submit rejected by connection error status', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.status = 'error';
    mockConnection.error = 'writer fenced';
    mockConnection.standaloneSession = { errorCode: 'session_writer_conflict' };
    const { container } = renderApp();
    await flush();
    await clickSubmit(container);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
  });
});

it('runtime-stop does not leak shell drain lock', async () => {
  mockWorkspace.capabilities = {
    ...mockWorkspace.capabilities,
    features: [
      ...(mockWorkspace.capabilities?.features ?? []),
      'session_shell_command',
    ],
  } as typeof mockWorkspace.capabilities;
  const onToast = vi.fn();
  const { rerender } = renderApp({ onToast });
  await flush();
  let resolveFirst!: () => void;
  const firstDone = new Promise<void>((resolve) => {
    resolveFirst = resolve;
  });
  mockSessionActions.sendShellCommand
    .mockReturnValueOnce(firstDone)
    .mockResolvedValue(undefined);
  act(() => {
    testState.streamingState = 'responding';
    rerender({ onToast });
  });
  await act(async () => {
    testState.latestChatEditorProps?.onSubmit('!first-before-stop');
    await Promise.resolve();
  });
  act(() => {
    testState.streamingState = 'idle';
    rerender({ onToast });
  });
  await flush();
  expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
    'first-before-stop',
  );
  act(() => {
    Object.assign(mockConnection, {
      runtimeStopped: true,
      status: 'disconnected',
    });
    rerender({ onToast });
  });
  await act(async () => {
    resolveFirst();
    await Promise.resolve();
  });
  act(() => {
    Object.assign(mockConnection, {
      runtimeStopped: false,
      status: 'connected',
    });
    testState.streamingState = 'responding';
    rerender({ onToast });
  });
  await act(async () => {
    testState.latestChatEditorProps?.onSubmit('!second-after-resume');
    await Promise.resolve();
  });
  act(() => {
    testState.streamingState = 'idle';
    rerender({ onToast });
  });
  await flush();
  expect(mockSessionActions.sendShellCommand).toHaveBeenCalledWith(
    'second-after-resume',
  );
});

it('offers the Agents entry only where collaboration is enabled', async () => {
  const { container, rerender } = renderApp();
  await flush();
  const hasAgents = () =>
    container
      .querySelector('[data-testid="sidebar"]')
      ?.getAttribute('data-has-open-agents');

  expect(hasAgents()).toBe('false');

  mockWorkspace.capabilities = {
    ...mockWorkspace.capabilities,
    features: ['agent_collaboration_v1'],
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      {
        id: 'enabled',
        cwd: '/tmp/enabled',
        primary: false,
        trusted: true,
        agentCollaborationEnabled: true,
      },
    ],
  };
  rerender();
  await flush();
  // Another workspace opting in does not open it here.
  expect(hasAgents()).toBe('false');

  mockWorkspace.capabilities = {
    ...mockWorkspace.capabilities,
    workspaces: mockWorkspace.capabilities.workspaces.map((entry) =>
      entry.cwd === '/tmp/project'
        ? { ...entry, agentCollaborationEnabled: true }
        : entry,
    ),
  };
  rerender();
  await flush();
  expect(hasAgents()).toBe('true');
});
describe('App sidebar toggle shortcut (#5074 rail follow-ups)', () => {
  it('does not toggle the sidebar from an editable target inside a shadow-DOM portal', async () => {
    window.localStorage.removeItem('qwen-code-web-shell-sidebar-collapsed');
    const { container } = renderApp({ shadowDom: { portals: true } });
    await flush();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-collapsed'),
    ).toBe('false');

    // A portaled dialog input lives in the portal shadow root. keydown is
    // composed: the browser retargets it to the shadow host at the window
    // listener while composedPath() keeps the real node — model that
    // delivery, mirroring the artifact-panel focusin test above.
    const portalHost = document.querySelector<HTMLElement>(
      '[data-web-shell-shadow-host="portals"]',
    );
    expect(portalHost?.shadowRoot).not.toBeNull();
    const input = document.createElement('input');
    portalHost!.shadowRoot!.appendChild(input);
    const keydown = new KeyboardEvent('keydown', {
      key: 'b',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    Object.defineProperty(keydown, 'composedPath', {
      value: () => [
        input,
        portalHost,
        document.body,
        document.documentElement,
        document,
        window,
      ],
    });
    await act(async () => {
      portalHost!.dispatchEvent(keydown);
      await Promise.resolve();
    });

    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
    ).toBeNull();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-collapsed'),
    ).toBe('false');
    input.remove();
  });

  it('does not invert the stored collapse preference in the split-view fold band', async () => {
    window.localStorage.removeItem('qwen-code-web-shell-sidebar-collapsed');
    const observers = new Map<Element, ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.set(element, this.callback);
      }
      unobserve(element: Element) {
        observers.delete(element);
      }
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      const { container, unmount: unmountFirst } = renderApp();
      await flush();
      const layout = container.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const resize = observers.get(layout)!;
      Object.defineProperty(layout, 'clientWidth', {
        configurable: true,
        value: 1100,
      });
      await act(async () => {
        resize([], {} as ResizeObserver);
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
          ?.click();
        await Promise.resolve();
      });
      // A 1100px container auto-folds the sidebar in split view even though
      // the stored preference is expanded.
      expect(
        container
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('true');

      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'b',
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        await Promise.resolve();
      });

      // The shortcut toggles from the effective (folded) value: a no-op on
      // screen that leaves the stored preference expanded, instead of
      // inverting it invisibly.
      expect(
        window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
      ).toBe('false');
      expect(
        container
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('true');

      // A stored collapsed preference must survive the same keypress: the
      // fold, not the user, owns the rendered state here, so the toggle
      // rewrites the unchanged preference instead of flipping it open.
      // Unmount the first instance so its keydown listener cannot race this
      // arm's write.
      unmountFirst();
      window.localStorage.setItem(
        'qwen-code-web-shell-sidebar-collapsed',
        'true',
      );
      const { container: seededContainer } = renderApp();
      await flush();
      const seededLayout = seededContainer.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const seededResize = observers.get(seededLayout)!;
      Object.defineProperty(seededLayout, 'clientWidth', {
        configurable: true,
        value: 1100,
      });
      await act(async () => {
        seededResize([], {} as ResizeObserver);
      });
      await act(async () => {
        seededContainer
          .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
          ?.click();
        await Promise.resolve();
      });
      expect(
        seededContainer
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('true');
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'b',
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        await Promise.resolve();
      });
      expect(
        window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
      ).toBe('true');
      expect(
        seededContainer
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('true');

      // The rail's Collapse/Expand entrance reaches the same writer: in the
      // fold band a click that changes nothing on screen must also preserve
      // the stored preference (the clamp lives in the shared writer, not at
      // the keyboard entrance).
      window.localStorage.setItem(
        'qwen-code-web-shell-sidebar-collapsed',
        'true',
      );
      const { container: clickContainer } = renderApp();
      await flush();
      const clickLayout = clickContainer.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const clickResize = observers.get(clickLayout)!;
      Object.defineProperty(clickLayout, 'clientWidth', {
        configurable: true,
        value: 1100,
      });
      await act(async () => {
        clickResize([], {} as ResizeObserver);
      });
      await act(async () => {
        clickContainer
          .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
          ?.click();
        await Promise.resolve();
      });
      expect(
        clickContainer
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('true');
      await act(async () => {
        clickContainer
          .querySelector<HTMLButtonElement>(
            '[data-testid="toggle-sidebar-collapse"]',
          )
          ?.click();
        await Promise.resolve();
      });
      expect(
        window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
      ).toBe('true');
      expect(
        clickContainer
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('true');

      // The same fold-band tap that EXITS split view is not a no-op: one
      // Home click must also restore the column it reveals, while the
      // in-place arms above keep the preference protected.
      window.localStorage.setItem(
        'qwen-code-web-shell-sidebar-collapsed',
        'true',
      );
      const { container: homeContainer } = renderApp();
      await flush();
      const homeLayout = homeContainer.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const homeResize = observers.get(homeLayout)!;
      Object.defineProperty(homeLayout, 'clientWidth', {
        configurable: true,
        value: 1100,
      });
      await act(async () => {
        homeResize([], {} as ResizeObserver);
      });
      await act(async () => {
        homeContainer
          .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
          ?.click();
        await Promise.resolve();
      });
      expect(
        homeContainer
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('true');
      await act(async () => {
        homeContainer
          .querySelector<HTMLButtonElement>('[data-testid="open-home"]')
          ?.click();
        await Promise.resolve();
      });
      expect(
        homeContainer
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('false');
      expect(
        window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
      ).toBe('false');
      // Return the shared preference to the expanded default so later tests
      // in this describe mount the same sidebar state as before.
      window.localStorage.removeItem('qwen-code-web-shell-sidebar-collapsed');
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('restores the Channels column with one rail click when leaving split in the fold band', async () => {
    window.localStorage.removeItem('qwen-code-web-shell-sidebar-collapsed');
    const observers = new Map<Element, ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.set(element, this.callback);
      }
      unobserve(element: Element) {
        observers.delete(element);
      }
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      mockConnection.capabilities = {
        qwenCodeVersion: '1.2.3',
        features: ['session_source_metadata'],
      };
      window.localStorage.setItem(
        'qwen-code-web-shell-sidebar-collapsed',
        'true',
      );
      const { container } = renderApp({
        sidebar: { primaryNav: { items: ['channels'] } },
      });
      await flush();
      const layout = container.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const resize = observers.get(layout)!;
      Object.defineProperty(layout, 'clientWidth', {
        configurable: true,
        value: 1100,
      });
      await act(async () => {
        resize([], {} as ResizeObserver);
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
          ?.click();
        await Promise.resolve();
      });
      expect(
        container
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('true');
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-channels"]')
          ?.click();
        await Promise.resolve();
      });
      expect(
        container
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('false');
      expect(
        window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
      ).toBe('false');
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('restores the Live column with one rail click when leaving split in the fold band', async () => {
    window.localStorage.removeItem('qwen-code-web-shell-sidebar-collapsed');
    const observers = new Map<Element, ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.set(element, this.callback);
      }
      unobserve(element: Element) {
        observers.delete(element);
      }
      disconnect() {}
    } as typeof ResizeObserver;
    try {
      window.localStorage.setItem(
        'qwen-code-web-shell-sidebar-collapsed',
        'true',
      );
      const { container } = renderApp({
        sidebar: { showLive: true, primaryNav: { items: ['live'] } },
      });
      await flush();
      const layout = container.querySelector(
        '[data-sidebar-shell]',
      )!.parentElement!;
      const resize = observers.get(layout)!;
      Object.defineProperty(layout, 'clientWidth', {
        configurable: true,
        value: 1100,
      });
      await act(async () => {
        resize([], {} as ResizeObserver);
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-split-view"]')
          ?.click();
        await Promise.resolve();
      });
      expect(
        container
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('true');
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-live"]')!
          .click();
        await Promise.resolve();
      });
      expect(
        container
          .querySelector('[data-testid="sidebar"]')
          ?.getAttribute('data-collapsed'),
      ).toBe('false');
      expect(
        window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
      ).toBe('false');
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('keeps a restored environment panel docked at 1084px of chat body when the rail is present', async () => {
    let bodyWidth = 1084;
    window.localStorage.setItem(
      'qwen-code-web-shell-environment-panel-open',
      JSON.stringify({ v: 1, ['/tmp/project\0session-1']: true }),
    );
    const observers = new Map<Element, ResizeObserverCallback>();
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.set(element, this.callback);
      }
      unobserve(element: Element) {
        observers.delete(element);
      }
      disconnect() {}
    } as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function () {
        if (this.dataset['testid'] !== 'context-body') return new DOMRect();
        return new DOMRect(0, 0, bodyWidth, 600);
      },
    );
    try {
      const { container } = renderApp({
        sidebar: { showLive: true, primaryNav: { items: ['live'] } },
      });
      await flush();

      // A 1440px window minus the 356px rail sidebar leaves 1084px of chat
      // body. The dock budget excludes the rail, so the restored panel docks
      // instead of being force-closed by the breakpoint crossing on load.
      const visiblePanel = () =>
        container.querySelector(
          '[data-testid="environment-panel"]:not([hidden])',
        );
      const toggleSidebar = () =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="toggle-sidebar-collapse"]',
          )!
          .click();
      expect(visiblePanel()?.getAttribute('data-floating')).toBe('false');

      // The layout effect still sees the old width at the start of collapse.
      act(toggleSidebar);
      expect(visiblePanel()?.getAttribute('data-floating')).toBe('true');
      bodyWidth = 1384;
      const body = container.querySelector('[data-testid="context-body"]')!;
      act(() => observers.get(body)!([], {} as ResizeObserver));
      expect(visiblePanel()?.getAttribute('data-floating')).toBe('false');

      // With reduced motion, expansion can apply the narrower width immediately.
      bodyWidth = 956;
      act(toggleSidebar);
      expect(visiblePanel()).toBeNull();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });
});

describe('App view navigation shortcuts (#13175)', () => {
  // Same marker the shell-ref overview test uses: the panel container with a
  // stable aria-label (the session table viewport is virtualized and does not
  // render in jsdom).
  const OVERVIEW_PANEL =
    '[data-testid="inline-panel"][aria-label="Session Overview"]';
  const SPLIT_VIEW_PAGE = '[data-testid="split-view-page"]';
  // The hotkeys are live only while the sidebar offers their buttons, and
  // App normalizes an omitted footer to ['collapse'], so list both items the
  // way the standalone shell does.
  const VIEW_SIDEBAR: React.ComponentProps<typeof App>['sidebar'] = {
    enabled: true,
    footer: { items: ['sessionsOverview', 'splitView'] },
  };
  const OVERVIEW_CHORD: KeyboardEventInit = {
    key: 'O',
    code: 'KeyO',
    metaKey: true,
    shiftKey: true,
  };
  const SPLIT_CHORD: KeyboardEventInit = {
    key: '\\',
    code: 'Backslash',
    ctrlKey: true,
  };

  function renderViewApp(props: React.ComponentProps<typeof App> = {}) {
    return renderApp({ sidebar: VIEW_SIDEBAR, ...props });
  }

  function pressViewShortcut(
    init: KeyboardEventInit,
    target: EventTarget = window,
  ): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    target.dispatchEvent(event);
    return event;
  }

  async function press(
    init: KeyboardEventInit,
    target: EventTarget = window,
  ): Promise<KeyboardEvent> {
    let event!: KeyboardEvent;
    await act(async () => {
      event = pressViewShortcut(init, target);
      await Promise.resolve();
    });
    return event;
  }

  // Split view needs desktop-scale room: the hotkey mirrors the sidebar's
  // isLargeScreen gate, so match (or miss) the large-screen queries.
  function stubLargeScreen(large: boolean): void {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: large && query.includes('min-width'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  }

  it('opens the Session Overview panel with Cmd+Shift+O, also while it is open', async () => {
    const { container } = renderViewApp();
    await flush();
    expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
    const first = await press(OVERVIEW_CHORD);
    expect(first.defaultPrevented).toBe(true);
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
    // The open overview is an activePanel; it must not gate its own chord.
    const second = await press(OVERVIEW_CHORD);
    expect(second.defaultPrevented).toBe(true);
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
  });

  it('opens the Session Overview panel with Ctrl+Shift+O', async () => {
    const { container } = renderViewApp();
    await flush();
    const event = await press({
      key: 'O',
      code: 'KeyO',
      ctrlKey: true,
      shiftKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
  });

  it('opens the split view with Ctrl+Backslash', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    const event = await press(SPLIT_CHORD);
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();
  });

  it('matches the physical backslash key, not the produced character', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    const event = await press({ ...SPLIT_CHORD, key: ';' });
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();
  });

  it('opens the Session Overview from the split view', async () => {
    // Unlike the chat-only shortcuts, the view chords are not gated on
    // interactionBlocked: they navigate away from covering views.
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    await press(SPLIT_CHORD);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();
    const event = await press(OVERVIEW_CHORD);
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
  });

  it('opens the split view from the ISO backslash key (IntlBackslash)', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    const event = await press({ ...SPLIT_CHORD, code: 'IntlBackslash' });
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();
  });

  it('runs the sidebar button path for a host that controls the split view', async () => {
    // The sidebar button opens the split view locally even when the host
    // passes splitSessionIds; the chord must do the same, not a no-op.
    stubLargeScreen(true);
    const { container } = renderViewApp({ splitSessionIds: [] });
    await flush();
    const event = await press(SPLIT_CHORD);
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();
  });

  it('leaves the split chord to the browser on a narrow viewport', async () => {
    // The sidebar withholds its split button below the large-screen
    // breakpoint, so the chord is inert and must not consume the key —
    // while the overview chord stays live: its button carries no
    // large-screen gate, so this one screen pins the gates' width
    // asymmetry on both sides (button gate and chord must agree).
    stubLargeScreen(false);
    const { container } = renderViewApp();
    await flush();
    const sidebar = container.querySelector('[data-testid="sidebar"]');
    expect(sidebar?.getAttribute('data-can-open-sessions-overview')).toBe(
      'true',
    );
    expect(sidebar?.getAttribute('data-can-open-split-view')).toBe('false');
    const split = await press(SPLIT_CHORD);
    expect(split.defaultPrevented).toBe(false);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
    const overview = await press(OVERVIEW_CHORD);
    expect(overview.defaultPrevented).toBe(true);
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
  });

  it('leaves both chords to the browser when the sidebar does not offer the buttons', async () => {
    stubLargeScreen(true);
    for (const sidebar of [
      false,
      { enabled: false, footer: { items: ['sessionsOverview', 'splitView'] } },
      { enabled: true, footer: { items: [] } },
      { enabled: true, footer: { items: ['settings'] } },
    ] satisfies Array<React.ComponentProps<typeof App>['sidebar']>) {
      const { container, unmount } = renderApp({ sidebar });
      await flush();
      const overview = await press(OVERVIEW_CHORD);
      const split = await press(SPLIT_CHORD);
      expect(overview.defaultPrevented).toBe(false);
      expect(split.defaultPrevented).toBe(false);
      expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
      expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
      unmount();
    }
  });

  it('gates each chord on its own footer item', async () => {
    // The footer items are an independent per-item allowlist, so a host can
    // offer only one of the two buttons; each chord must follow its own
    // item, not the other's.
    stubLargeScreen(true);
    const { container, unmount } = renderApp({
      sidebar: { enabled: true, footer: { items: ['sessionsOverview'] } },
    });
    await flush();
    const overview = await press(OVERVIEW_CHORD);
    expect(overview.defaultPrevented).toBe(true);
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
    const split = await press(SPLIT_CHORD);
    expect(split.defaultPrevented).toBe(false);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
    unmount();
    const splitOnly = renderApp({
      sidebar: { enabled: true, footer: { items: ['splitView'] } },
    });
    await flush();
    const split2 = await press(SPLIT_CHORD);
    expect(split2.defaultPrevented).toBe(true);
    expect(splitOnly.container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();
    const overview2 = await press(OVERVIEW_CHORD);
    expect(overview2.defaultPrevented).toBe(false);
    expect(splitOnly.container.querySelector(OVERVIEW_PANEL)).toBeNull();
    splitOnly.unmount();
  });

  it('leaves both chords to the browser when the sidebar withholds the buttons for lack of project features', async () => {
    // The footer still lists both items; the buttons' availability gate
    // (no ordinary workspace) is what hides them.
    stubLargeScreen(true);
    mockWorkspace.capabilities = {
      workspaces: [],
    } as unknown as typeof mockWorkspace.capabilities;
    const { container } = renderViewApp();
    await flush();
    const sidebar = container.querySelector('[data-testid="sidebar"]');
    expect(sidebar?.getAttribute('data-project-features-enabled')).toBe(
      'false',
    );
    expect(sidebar?.getAttribute('data-can-open-sessions-overview')).toBe(
      'false',
    );
    expect(sidebar?.getAttribute('data-can-open-split-view')).toBe('false');
    const overview = await press(OVERVIEW_CHORD);
    const split = await press(SPLIT_CHORD);
    expect(overview.defaultPrevented).toBe(false);
    expect(split.defaultPrevented).toBe(false);
    expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
    expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
  });

  it('matches the physical key, not the produced character (RU layout)', async () => {
    const { container } = renderViewApp();
    await flush();
    // On the Russian layout the physical O key produces "л".
    await press({ ...OVERVIEW_CHORD, key: 'л' });
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
  });

  it('does not fire from the character alone (KeyL typing "o")', async () => {
    const { container } = renderViewApp();
    await flush();
    const event = await press({ ...OVERVIEW_CHORD, key: 'o', code: 'KeyL' });
    expect(event.defaultPrevented).toBe(false);
    expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
  });

  it('skips both chords while an external modal is registered', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    const blocker = container.querySelector<HTMLButtonElement>(
      '[data-testid="interaction-blocker"]',
    );
    expect(blocker).not.toBeNull();
    await act(async () => {
      blocker?.click();
      await Promise.resolve();
    });
    const overview = await press(OVERVIEW_CHORD);
    const split = await press(SPLIT_CHORD);
    expect(overview.defaultPrevented).toBe(false);
    expect(split.defaultPrevented).toBe(false);
    expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
    expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
    // Releasing the block re-arms the chord (the gate is the block itself).
    await act(async () => {
      blocker?.click();
      await Promise.resolve();
    });
    const released = await press(OVERVIEW_CHORD);
    expect(released.defaultPrevented).toBe(true);
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
  });

  it('skips both chords while a modal alert dialog is open (Esc keeps priority)', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    // The shape ui/alert-dialog renders for a component-owned confirm such
    // as the Session Overview archive/delete dialog.
    const confirm = document.createElement('div');
    confirm.setAttribute('role', 'alertdialog');
    confirm.setAttribute('data-slot', 'alert-dialog-content');
    confirm.setAttribute('data-state', 'open');
    document.body.appendChild(confirm);
    try {
      const overview = await press(OVERVIEW_CHORD);
      const split = await press(SPLIT_CHORD);
      expect(overview.defaultPrevented).toBe(false);
      expect(split.defaultPrevented).toBe(false);
      expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
      expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
    } finally {
      confirm.remove();
    }
  });

  it('skips both chords while a modal ui/dialog is open', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    // The shape ui/dialog renders for a component-owned modal such as the
    // expanded-table dialog opened from a chat message.
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-slot', 'dialog-content');
    dialog.setAttribute('data-state', 'open');
    document.body.appendChild(dialog);
    try {
      const overview = await press(OVERVIEW_CHORD);
      const split = await press(SPLIT_CHORD);
      expect(overview.defaultPrevented).toBe(false);
      expect(split.defaultPrevented).toBe(false);
      expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
      expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
    } finally {
      dialog.remove();
    }
  });

  it('skips both chords while a modal confirm is open in a shadow-DOM portal root', async () => {
    // Under shadowDom: { portals: true } the portal root lives inside a
    // shadow root that document.querySelector cannot pierce.
    stubLargeScreen(true);
    const { container } = renderViewApp({ shadowDom: { portals: true } });
    await flush();
    const portalHost = document.querySelector<HTMLElement>(
      '[data-web-shell-shadow-host="portals"]',
    );
    const shadowPortalRoot = portalHost?.shadowRoot?.querySelector(
      '[data-web-shell-portal-root]',
    );
    expect(shadowPortalRoot).toBeTruthy();
    const confirm = document.createElement('div');
    confirm.setAttribute('role', 'alertdialog');
    confirm.setAttribute('data-slot', 'alert-dialog-content');
    confirm.setAttribute('data-state', 'open');
    shadowPortalRoot!.appendChild(confirm);
    try {
      expect(
        document.querySelector('[data-slot="alert-dialog-content"]'),
      ).toBeNull();
      const overview = await press(OVERVIEW_CHORD);
      const split = await press(SPLIT_CHORD);
      expect(overview.defaultPrevented).toBe(false);
      expect(split.defaultPrevented).toBe(false);
      expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
      expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
    } finally {
      confirm.remove();
    }
  });

  it('still fires over non-modal dialog roles (details popover, approval card)', async () => {
    const { container } = renderViewApp();
    await flush();
    // Session details tooltips are popovers with role="dialog"; the inline
    // tool-approval card carries role="alertdialog". Neither is modal.
    const popover = document.createElement('div');
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('data-slot', 'popover-content');
    const approval = document.createElement('div');
    approval.setAttribute('role', 'alertdialog');
    approval.setAttribute('data-web-shell-permission-panel', '');
    document.body.append(popover, approval);
    try {
      const event = await press(OVERVIEW_CHORD);
      expect(event.defaultPrevented).toBe(true);
      expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
    } finally {
      popover.remove();
      approval.remove();
    }
  });

  it('does not open views while the floating artifact drawer is open', async () => {
    // Floating variant: below the dock breakpoint the panel opens in a
    // modal drawer whose overlay covers the chat, at drawer width and
    // fullscreen alike.
    stubLargeScreen(false);
    const { container } = renderViewApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector(
        '[data-web-shell-portal-root] [data-slot="drawer-content"]',
      )?.className,
    ).toContain('min(520px');
    const drawerWidth = await press(OVERVIEW_CHORD);
    // The overview chord is otherwise live here, so this pins the drawer
    // gate itself.
    expect(drawerWidth.defaultPrevented).toBe(false);
    expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-portal-root] aside[aria-label="Right panel"] ' +
            'button[aria-label="Fullscreen"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    const overview = await press(OVERVIEW_CHORD);
    expect(overview.defaultPrevented).toBe(false);
    expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
    // The ignored keystroke leaves the fullscreen state untouched.
    expect(
      document.querySelector(
        '[data-web-shell-portal-root] [data-slot="drawer-content"]',
      )?.className,
    ).toContain('w-full');
  });

  it('keeps the chords live beside the docked artifact panel', async () => {
    // The docked panel sits beside the chat and covers nothing, so the
    // fix for covering surfaces must not be a blanket artifact-panel gate.
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('aside[aria-label="Right panel"]'),
    ).not.toBeNull();
    expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
    const event = await press(OVERVIEW_CHORD);
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
  });

  it('does not open views while the docked artifact panel is fullscreen', async () => {
    // Docked fullscreen is the shell's own covering surface (no ui/drawer),
    // so the artifactPanelFullscreen gate is what keeps the chords inert.
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(
      document.querySelector('[class*="artifactPanelFullscreen"]'),
    ).not.toBeNull();
    expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
    const overview = await press(OVERVIEW_CHORD);
    const split = await press(SPLIT_CHORD);
    expect(overview.defaultPrevented).toBe(false);
    expect(split.defaultPrevented).toBe(false);
    expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
    expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
  });

  it('ignores alt-combos, inexact modifiers, unmodified presses, auto-repeat and IME composition', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    for (const init of [
      { ...OVERVIEW_CHORD, altKey: true },
      { ...OVERVIEW_CHORD, key: 'o', shiftKey: false },
      { key: '\\', code: 'Backslash' },
      { ...SPLIT_CHORD, shiftKey: true },
      { ...OVERVIEW_CHORD, repeat: true },
      { ...OVERVIEW_CHORD, isComposing: true },
    ]) {
      const event = await press(init);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
    expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
  });

  it('does not scan the DOM for modals on unrelated Cmd/Ctrl chords', async () => {
    renderViewApp();
    await flush();
    const querySpy = vi.spyOn(document, 'querySelector');
    try {
      await press({ key: 'c', code: 'KeyC', metaKey: true });
      await press({ key: 'Enter', code: 'Enter', metaKey: true });
      expect(
        querySpy.mock.calls.filter(([selector]) =>
          String(selector).includes('alert-dialog-content'),
        ),
      ).toEqual([]);
    } finally {
      querySpy.mockRestore();
    }
  });

  it('registers in the capture phase, ahead of handlers on the target', async () => {
    const { container } = renderViewApp();
    await flush();
    // A target that stops the keydown in its own bubble phase: a bubble-phase
    // window listener would never see it.
    const field = document.createElement('div');
    field.tabIndex = 0;
    field.addEventListener('keydown', (event) => event.stopPropagation());
    const appRoot = document.querySelector('[data-web-shell-root]');
    (appRoot ?? document.body).appendChild(field);
    try {
      const event = await press(OVERVIEW_CHORD, field);
      expect(event.defaultPrevented).toBe(true);
      expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
    } finally {
      field.remove();
    }
  });

  it('fires both chords from inside the composer editor', async () => {
    // Issue #13175: the chords produce no text, so they stay live while the
    // composer has focus (the desktop composer is a CodeMirror editor).
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    const composer = document.createElement('div');
    composer.setAttribute('data-web-shell-composer-editor', '');
    const editor = document.createElement('div');
    editor.className = 'cm-editor';
    const content = document.createElement('div');
    content.setAttribute('contenteditable', 'true');
    editor.appendChild(content);
    composer.appendChild(editor);
    const appRoot = document.querySelector('[data-web-shell-root]');
    (appRoot ?? document.body).appendChild(composer);
    try {
      const overview = await press(OVERVIEW_CHORD, content);
      expect(overview.defaultPrevented).toBe(true);
      expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
      const split = await press(SPLIT_CHORD, content);
      expect(split.defaultPrevented).toBe(true);
      expect(container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();
    } finally {
      composer.remove();
    }
  });

  it('leaves both chords to an ordinary editable target', async () => {
    // A search box, a rename field or a settings input keeps the keys while
    // the user is typing; the view must not be yanked away.
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    const search = document.createElement('input');
    search.type = 'search';
    const appRoot = document.querySelector('[data-web-shell-root]');
    (appRoot ?? document.body).appendChild(search);
    try {
      const overview = await press(OVERVIEW_CHORD, search);
      const split = await press(SPLIT_CHORD, search);
      expect(overview.defaultPrevented).toBe(false);
      expect(split.defaultPrevented).toBe(false);
      expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
      expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
    } finally {
      search.remove();
    }
  });

  it('leaves the chord to an armed shortcut recorder', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    const recorderContainer = document.createElement('div');
    document.body.appendChild(recorderContainer);
    const recorderRoot = createRoot(recorderContainer);
    const onChange = vi.fn(async (_accelerator: string) => {});
    try {
      act(() => {
        recorderRoot.render(
          <HotkeySetter
            accelerator=""
            disabled={false}
            captureLabel="Press shortcut"
            clearLabel="Clear"
            offLabel="Off"
            onChange={onChange}
          />,
        );
      });
      await act(async () => {
        recorderContainer
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Press shortcut"]',
          )
          ?.click();
        await Promise.resolve();
      });
      const input = recorderContainer.querySelector<HTMLInputElement>(
        'input[aria-label="Press shortcut"]',
      );
      expect(input).not.toBeNull();
      await press(SPLIT_CHORD, input!);
      expect(onChange).toHaveBeenCalledWith('Control+\\');
      expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
    } finally {
      act(() => recorderRoot.unmount());
      recorderContainer.remove();
    }
  });

  it('does not hijack keys targeted at the web terminal', async () => {
    const { container } = renderViewApp();
    await flush();
    // A non-editable focus target, so this pins the terminal gate rather
    // than the editable-target one.
    const terminal = document.createElement('div');
    terminal.setAttribute('data-web-terminal', '');
    const screen = document.createElement('div');
    screen.tabIndex = 0;
    terminal.appendChild(screen);
    const appRoot = document.querySelector('[data-web-shell-root]');
    (appRoot ?? document.body).appendChild(terminal);
    try {
      const event = await press(OVERVIEW_CHORD, screen);
      expect(event.defaultPrevented).toBe(false);
      expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
    } finally {
      terminal.remove();
    }
  });
});

// jsdom has no PointerEvent constructor; openRadixTrigger dispatches a
// synthetic pointer sequence, so provide one that keeps the pointer fields.
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
    this.pointerType = init.pointerType ?? 'mouse';
    this.isPrimary = init.isPrimary ?? false;
  }
}
if (typeof globalThis.PointerEvent === 'undefined') {
  globalThis.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
}

describe('App view navigation hotkeys — surface chords', () => {
  // The DOM-action chords (digits, the row checkbox, maximize, split the
  // selected rows, new task) navigate the rendered surface. Their behavior
  // is pinned by the unit suite in utils/viewNavHotkeys.test.ts; this block
  // pins the listener wiring: chord detection, the shared
  // covering-surface guards, and event consumption, with fixtures injected
  // beside the rendered app.
  const VIEW_SIDEBAR: React.ComponentProps<typeof App>['sidebar'] = {
    enabled: true,
    footer: { items: ['sessionsOverview', 'splitView'] },
  };
  const savedPathname = window.location.pathname;

  function setWidth(el: Element, width: number): void {
    Object.defineProperty(el, 'offsetWidth', {
      configurable: true,
      value: width,
    });
  }

  // A fixture host inside the shell root — the surfaces these chords act
  // on are rendered there, and the scoped lookups only reach that tree;
  // removed after each test.
  function fixture(html: string): HTMLElement {
    const host = document.createElement('div');
    host.setAttribute('data-hk-fixture', '');
    host.innerHTML = html;
    const appRoot = document.querySelector('[data-web-shell-root]');
    (appRoot ?? document.body).appendChild(host);
    return host;
  }

  async function pressChord(
    init: KeyboardEventInit,
    target: EventTarget = window,
  ): Promise<KeyboardEvent> {
    let event!: KeyboardEvent;
    await act(async () => {
      event = new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        ...init,
      });
      target.dispatchEvent(event);
      await Promise.resolve();
    });
    return event;
  }

  // A real keyup of the released modifier still carries its own flag
  // (the event of releasing Cmd has metaKey: true) — the tests send the
  // same shape the browser does.
  async function releaseKey(
    init: KeyboardEventInit,
    target: EventTarget = window,
  ): Promise<void> {
    await act(async () => {
      target.dispatchEvent(
        new KeyboardEvent('keyup', { bubbles: true, ...init }),
      );
      await Promise.resolve();
    });
  }

  async function blurWindow(): Promise<void> {
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
      await Promise.resolve();
    });
  }

  // The current number-preview badges in document order.
  function badgeValues(): string[] {
    return Array.from(
      document.querySelectorAll('[data-web-shell-nav-preview]'),
    ).map((el) => el.getAttribute('data-web-shell-nav-preview') ?? '');
  }

  function renderViewApp(): Awaited<ReturnType<typeof renderApp>> {
    return renderApp({ sidebar: VIEW_SIDEBAR });
  }

  afterEach(() => {
    window.history.replaceState({}, '', savedPathname);
    document.querySelectorAll('[data-hk-fixture]').forEach((el) => el.remove());
  });

  const APPROVAL_FIXTURE = `
    <div data-web-shell-permission-panel>
      <div role="radiogroup">
        <button type="button" role="radio" data-web-shell-permission-option>
          Reject
        </button>
        <button type="button" role="radio" data-web-shell-permission-option>
          Allow
        </button>
      </div>
    </div>`;

  // An expanded Pinned section: the header button's wrapper followed by
  // the row list (the shape WebShellSidebar renders).
  const PINNED_FIXTURE = `
    <div>
      <button type="button" data-web-shell-pinned-header
        aria-expanded="true"></button>
    </div>
    <div>
      <div role="button">one</div>
      <div role="button">two</div>
    </div>`;

  // The Overview row checkbox as production renders it: the Radix
  // Checkbox, a <button role="checkbox" aria-checked> with no `checked`
  // property. The fixture flips aria-checked on click like Radix does.
  const ROW_CHECKBOX =
    '<button type="button" role="checkbox" aria-checked="false"></button>';
  function wireRowCheckboxes(host: HTMLElement): HTMLElement[] {
    const boxes = Array.from(
      host.querySelectorAll<HTMLElement>('[role="checkbox"]'),
    );
    boxes.forEach((box) =>
      box.addEventListener('click', () =>
        box.setAttribute(
          'aria-checked',
          String(box.getAttribute('aria-checked') !== 'true'),
        ),
      ),
    );
    return boxes;
  }

  // The row list is the parent of the first row (the fixture host may carry
  // trailing nodes after it, so lastElementChild is not the list).
  function sizePinnedFixture(host: HTMLElement): void {
    setWidth(host.querySelector('[data-web-shell-pinned-header]')!, 800);
    setWidth(
      host.querySelector('[role="button"]')!.parentElement as Element,
      800,
    );
  }

  it('focuses the Nth approval option with Cmd+1', async () => {
    renderViewApp();
    await flush();
    const host = fixture(APPROVAL_FIXTURE);
    setWidth(host.querySelector('[data-web-shell-permission-panel]')!, 800);
    const event = await pressChord({ code: 'Digit1', key: '1', metaKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(
      host.querySelector('[role="radiogroup"] > button'),
    );
  });

  it('toggles the Overview row checkbox with Option+Shift+2', async () => {
    renderViewApp();
    await flush();
    const host = fixture(`
      <div data-web-shell-session-table-viewport>
        <table><tbody>
          <tr><td>${ROW_CHECKBOX}</td></tr>
          <tr><td>${ROW_CHECKBOX}</td></tr>
        </tbody></table>
      </div>`);
    const boxes = wireRowCheckboxes(host);
    setWidth(
      host.querySelector('[data-web-shell-session-table-viewport]')!,
      800,
    );
    const event = await pressChord({
      code: 'Digit2',
      key: '2',
      altKey: true,
      shiftKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(boxes[0].getAttribute('aria-checked')).toBe('false');
    expect(boxes[1].getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the checkbox chord live under a non-modal role="dialog" popover', async () => {
    // Session details tooltips are popovers with role="dialog"; only the
    // modal primitives hold the keyboard.
    renderViewApp();
    await flush();
    const host = fixture(`
      <div data-web-shell-session-table-viewport>
        <table><tbody><tr><td>${ROW_CHECKBOX}</td></tr></tbody></table>
      </div>
      <div role="dialog" data-web-shell-session-details-content></div>`);
    const [box] = wireRowCheckboxes(host);
    setWidth(
      host.querySelector('[data-web-shell-session-table-viewport]')!,
      800,
    );
    const event = await pressChord({
      code: 'Digit1',
      key: '1',
      altKey: true,
      shiftKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(box.getAttribute('aria-checked')).toBe('true');
  });

  it('leaves the checkbox chord to the browser while a modal is open', async () => {
    renderViewApp();
    await flush();
    const host = fixture(`
      <div data-web-shell-session-table-viewport>
        <table><tbody><tr><td>${ROW_CHECKBOX}</td></tr></tbody></table>
      </div>
      <div role="dialog" data-slot="dialog-content" data-state="open"></div>`);
    const [box] = wireRowCheckboxes(host);
    setWidth(
      host.querySelector('[data-web-shell-session-table-viewport]')!,
      800,
    );
    const event = await pressChord({
      code: 'Digit1',
      key: '1',
      altKey: true,
      shiftKey: true,
    });
    expect(event.defaultPrevented).toBe(false);
    expect(box.getAttribute('aria-checked')).toBe('false');
  });

  it('maximizes the focused pane with Cmd+Shift+F', async () => {
    renderViewApp();
    await flush();
    const host = fixture(`
      <div data-pane-session-id="a" tabindex="-1">
        <button type="button" data-web-shell-pane-maximize-button></button>
        <div data-web-shell-composer-editor>
          <div class="cm-content" contenteditable="true"></div>
        </div>
      </div>
      <div data-pane-session-id="b" tabindex="-1">
        <button type="button" data-web-shell-pane-maximize-button></button>
        <div data-web-shell-composer-editor>
          <div class="cm-content" contenteditable="true"></div>
        </div>
      </div>`);
    let clicked = 0;
    host.querySelectorAll('[data-pane-session-id]').forEach((pane, i) => {
      setWidth(pane, 800);
      pane.querySelector('button')!.addEventListener('click', () => {
        clicked = i + 1;
      });
    });
    host.querySelector('[data-pane-session-id="a"] .cm-content')!.focus();
    const event = await pressChord({
      code: 'KeyF',
      key: 'f',
      metaKey: true,
      shiftKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(clicked).toBe(1);
    // By physical key: the Russian layout types 'а' on KeyF.
    host.querySelector('[data-pane-session-id="b"] .cm-content')!.focus();
    const russian = await pressChord({
      code: 'KeyF',
      key: 'а',
      metaKey: true,
      shiftKey: true,
    });
    expect(russian.defaultPrevented).toBe(true);
    expect(clicked).toBe(2);
  });

  it('opens the selected rows in split view with Cmd+Shift+Backslash', async () => {
    renderViewApp();
    await flush();
    const host = fixture(`
      <div data-web-shell-session-table-viewport><table></table></div>
      <div data-web-shell-session-footer>
        <div>
          <button type="button">Archive</button>
          <button type="button">Delete</button>
          <button type="button">Open in Tab</button>
          <button type="button" data-web-shell-session-split-button>
            Open in Split
          </button>
        </div>
      </div>`);
    setWidth(
      host.querySelector('[data-web-shell-session-table-viewport]')!,
      800,
    );
    const buttons = host.querySelectorAll(
      '[data-web-shell-session-footer] button',
    );
    let splitClicked = false;
    buttons[3].addEventListener('click', () => {
      splitClicked = true;
    });
    const event = await pressChord({
      code: 'Backslash',
      key: '\\',
      metaKey: true,
      shiftKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(splitClicked).toBe(true);
  });

  it('opens the workspace picker with Cmd+T on the new-task screen', async () => {
    renderViewApp();
    await flush();
    window.history.replaceState({}, '', '/');
    const host = fixture(`
      <button type="button" data-web-shell-workspace-select-trigger></button>`);
    const trigger = host.querySelector(
      '[data-web-shell-workspace-select-trigger]',
    )!;
    setWidth(trigger, 200);
    // Radix opens on a primary pointerdown, not on a bare click.
    let opened = false;
    trigger.addEventListener('pointerdown', (event) => {
      if ((event as PointerEvent).isPrimary) opened = true;
    });
    // By physical key: the Russian layout types 'е' on KeyT.
    const chord = await pressChord({ code: 'KeyT', key: 'е', metaKey: true });
    expect(chord.defaultPrevented).toBe(true);
    expect(opened).toBe(true);
  });

  it('clicks the New task button with Cmd+T on a session screen', async () => {
    renderViewApp();
    await flush();
    window.history.replaceState({}, '', '/session/abc123');
    const host = fixture(`
      <button type="button" data-web-shell-new-task-button></button>
      <button type="button" data-web-shell-workspace-select-trigger></button>`);
    setWidth(host.querySelector('[data-web-shell-new-task-button]')!, 200);
    setWidth(
      host.querySelector('[data-web-shell-workspace-select-trigger]')!,
      200,
    );
    let taskClicked = false;
    let opened = false;
    host
      .querySelector('[data-web-shell-new-task-button]')!
      .addEventListener('click', () => {
        taskClicked = true;
      });
    host
      .querySelector('[data-web-shell-workspace-select-trigger]')!
      .addEventListener('pointerdown', (event) => {
        if ((event as PointerEvent).isPrimary) opened = true;
      });
    const event = await pressChord({ code: 'KeyT', key: 't', metaKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(taskClicked).toBe(true);
    // The picker stage is not attempted on a session screen.
    expect(opened).toBe(false);
  });

  it('leaves the digit chords to an ordinary editable target', async () => {
    renderViewApp();
    await flush();
    const host = fixture(
      APPROVAL_FIXTURE + '<input type="text" data-hk-input />',
    );
    setWidth(host.querySelector('[data-web-shell-permission-panel]')!, 800);
    const input = host.querySelector('input')!;
    input.focus();
    const event = await pressChord(
      { code: 'Digit1', key: '1', metaKey: true },
      input,
    );
    expect(event.defaultPrevented).toBe(false);
    expect(
      document.activeElement?.closest('[data-web-shell-permission-panel]'),
    ).toBeNull();
  });

  it('keeps the digit chords live inside the composer editor', async () => {
    renderViewApp();
    await flush();
    const host = fixture(
      APPROVAL_FIXTURE +
        '<div data-web-shell-composer-editor><div class="cm-editor">' +
        '<div class="cm-content" contenteditable="true"></div></div></div>',
    );
    setWidth(host.querySelector('[data-web-shell-permission-panel]')!, 800);
    const content = host.querySelector('.cm-content')!;
    content.focus();
    const event = await pressChord(
      { code: 'Digit1', key: '1', metaKey: true },
      content,
    );
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(
      host.querySelector('[role="radiogroup"] > button'),
    );
  });

  it('leaves the checkbox chord to the composer editor', async () => {
    renderViewApp();
    await flush();
    const host = fixture(
      '<div data-web-shell-session-table-viewport>' +
        `<table><tbody><tr><td>${ROW_CHECKBOX}</td></tr>` +
        '</tbody></table></div>' +
        '<div data-web-shell-composer-editor><div class="cm-editor">' +
        '<div class="cm-content" contenteditable="true"></div></div></div>',
    );
    setWidth(
      host.querySelector('[data-web-shell-session-table-viewport]')!,
      800,
    );
    const [box] = wireRowCheckboxes(host);
    const content = host.querySelector('.cm-content')!;
    content.focus();
    const event = await pressChord(
      { code: 'Digit1', key: '1', altKey: true, shiftKey: true },
      content,
    );
    // Option+Shift+digit types printable characters on macOS (US
    // layout), so the chord must not fire while the composer is focused.
    expect(event.defaultPrevented).toBe(false);
    expect(box.getAttribute('aria-checked')).toBe('false');
  });

  it('ignores auto-repeat on the surface chords', async () => {
    renderViewApp();
    await flush();
    const host = fixture(APPROVAL_FIXTURE);
    setWidth(host.querySelector('[data-web-shell-permission-panel]')!, 800);
    const event = await pressChord({
      code: 'Digit1',
      key: '1',
      metaKey: true,
      repeat: true,
    });
    expect(event.defaultPrevented).toBe(false);
    expect(
      document.activeElement?.closest('[data-web-shell-permission-panel]'),
    ).toBeNull();
  });

  it('shows the number preview on the modifier keydown, clears on its keyup', async () => {
    renderViewApp();
    await flush();
    const host = fixture(PINNED_FIXTURE);
    sizePinnedFixture(host);
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true });
    expect(badgeValues()).toEqual(['1', '2']);
    // Releasing the modifier: the keyup still carries its own flag.
    await releaseKey({
      key: 'Meta',
      code: 'Meta',
      metaKey: true,
      ctrlKey: false,
    });
    expect(badgeValues()).toEqual([]);
  });

  it('keeps the preview while a second modifier joins, clears on the last release', async () => {
    renderViewApp();
    await flush();
    const host = fixture(
      PINNED_FIXTURE.replace(
        '<div role="button">two</div>',
        '<div role="button">two</div>\n      <div role="button">three</div>',
      ),
    );
    sizePinnedFixture(host);
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true });
    expect(badgeValues()).toEqual(['1', '2', '3']);
    // Ctrl joins: the preview re-numbers and stays.
    await pressChord({
      key: 'Control',
      code: 'Control',
      metaKey: true,
      ctrlKey: true,
    });
    expect(badgeValues()).toEqual(['1', '2', '3']);
    // Ctrl releases first: Meta is still held, so the preview stays.
    await releaseKey({
      key: 'Control',
      code: 'Control',
      metaKey: true,
      ctrlKey: false,
    });
    expect(badgeValues()).toEqual(['1', '2', '3']);
    // Meta releases: cleared.
    await releaseKey({
      key: 'Meta',
      code: 'Meta',
      metaKey: true,
      ctrlKey: false,
    });
    expect(badgeValues()).toEqual([]);
  });

  it('hides the preview when Alt joins a held modifier', async () => {
    renderViewApp();
    await flush();
    const host = fixture(PINNED_FIXTURE);
    sizePinnedFixture(host);
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true });
    expect(badgeValues()).toEqual(['1', '2']);
    // An Alt keydown while Meta is held still carries metaKey.
    await pressChord({ key: 'Alt', code: 'Alt', altKey: true, metaKey: true });
    expect(badgeValues()).toEqual([]);
  });

  it('hides the preview when the window blurs', async () => {
    renderViewApp();
    await flush();
    const host = fixture(PINNED_FIXTURE);
    sizePinnedFixture(host);
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true });
    expect(badgeValues()).toEqual(['1', '2']);
    await blurWindow();
    expect(badgeValues()).toEqual([]);
  });

  it('does not show the preview over an ordinary editable target', async () => {
    renderViewApp();
    await flush();
    const host = fixture(PINNED_FIXTURE + '<input type="text" />');
    sizePinnedFixture(host);
    const input = host.querySelector('input')!;
    input.focus();
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true }, input);
    expect(badgeValues()).toEqual([]);
  });

  it('shows the preview over the composer (the digits stay live there)', async () => {
    renderViewApp();
    await flush();
    const host = fixture(
      PINNED_FIXTURE +
        '<div data-web-shell-composer-editor><div class="cm-editor">' +
        '<div class="cm-content" contenteditable="true"></div></div></div>',
    );
    sizePinnedFixture(host);
    const content = host.querySelector('.cm-content')!;
    content.focus();
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true }, content);
    // The plain-digit chord is exempt from the composer guard, so the
    // preview shows there too — it previews a chord that will fire.
    expect(badgeValues()).toEqual(['1', '2']);
  });

  it('does not number targets while a modal is open', async () => {
    renderViewApp();
    await flush();
    const host = fixture(
      PINNED_FIXTURE +
        '<div role="dialog" data-slot="dialog-content" data-state="open"></div>',
    );
    sizePinnedFixture(host);
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true });
    expect(badgeValues()).toEqual([]);
  });

  it('numbers targets under a non-modal role="dialog" popover', async () => {
    renderViewApp();
    await flush();
    const host = fixture(
      PINNED_FIXTURE +
        '<div role="dialog" data-web-shell-session-details-content></div>',
    );
    sizePinnedFixture(host);
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true });
    expect(badgeValues()).toEqual(['1', '2']);
  });

  it('re-numbers for the Shift chain while Shift joins and leaves', async () => {
    renderViewApp();
    await flush();
    // An approval card (two options) beside three split panes: the plain
    // chain numbers the options, the Shift chain the panes.
    const host = fixture(
      APPROVAL_FIXTURE +
        `<div data-pane-session-id="a" tabindex="-1"></div>
        <div data-pane-session-id="b" tabindex="-1"></div>
        <div data-pane-session-id="c" tabindex="-1"></div>`,
    );
    setWidth(host.querySelector('[data-web-shell-permission-panel]')!, 800);
    host
      .querySelectorAll('[data-pane-session-id]')
      .forEach((pane) => setWidth(pane, 800));
    const optionBadges = (): number =>
      host.querySelectorAll('[role="radio"][data-web-shell-nav-preview]')
        .length;
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true });
    expect(badgeValues()).toEqual(['1', '2']);
    expect(optionBadges()).toBe(2);
    await pressChord({
      key: 'Shift',
      code: 'ShiftLeft',
      metaKey: true,
      shiftKey: true,
    });
    expect(badgeValues()).toEqual(['1', '2', '3']);
    expect(optionBadges()).toBe(0);
    // Shift released, the modifier still held: back to the options.
    await releaseKey({
      key: 'Shift',
      code: 'ShiftLeft',
      metaKey: true,
      shiftKey: false,
    });
    expect(badgeValues()).toEqual(['1', '2']);
    expect(optionBadges()).toBe(2);
  });

  it('re-numbers a changed list when a second modifier joins', async () => {
    renderViewApp();
    await flush();
    const host = fixture(PINNED_FIXTURE);
    sizePinnedFixture(host);
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true });
    expect(badgeValues()).toEqual(['1', '2']);
    // A row joins (a re-render) while Meta is held, then Control joins:
    // a real keydown (not an auto-repeat, which the listener ignores).
    host
      .querySelectorAll('[role="button"]')[0]
      .parentElement!.insertAdjacentHTML(
        'beforeend',
        '<div role="button">three</div>',
      );
    await pressChord({
      key: 'Control',
      code: 'ControlLeft',
      metaKey: true,
      ctrlKey: true,
    });
    expect(badgeValues()).toEqual(['1', '2', '3']);
  });

  it('numbers the split panes when they are the navigation target', async () => {
    renderViewApp();
    await flush();
    const host = fixture(`
      <div data-pane-session-id="a" tabindex="-1"></div>
      <div data-pane-session-id="b" tabindex="-1"></div>`);
    host.querySelectorAll('[data-pane-session-id]').forEach((pane) => {
      setWidth(pane, 800);
    });
    await pressChord({ key: 'Meta', code: 'Meta', metaKey: true });
    expect(badgeValues()).toEqual(['1', '2']);
    await releaseKey({
      key: 'Meta',
      code: 'Meta',
      metaKey: true,
      ctrlKey: false,
    });
    expect(badgeValues()).toEqual([]);
  });
});

describe('host footer skills', () => {
  it.each([false, true])(
    'updates visible skills when hiddenSlashCommands changes (mobile welcome middle: %s)',
    async (mobileWelcomeFooterMiddle) => {
      mockConnection.sessionId = undefined;
      mockWorkspaceActions.loadSkillsStatus.mockResolvedValue({
        skills: ['Deploy', 'review'].map((name) => ({ name, status: 'ok' })),
      });
      let footerSkills: string[] = [];
      const renderFooter = ({ skills }: WebShellFooterRenderInfo) => {
        footerSkills = skills.map((skill) => skill.name);
        return null;
      };
      const props = { renderFooter, mobileWelcomeFooterMiddle };
      const { rerender } = renderApp({
        ...props,
        hiddenSlashCommands: [' /DEPLOY '],
      });
      await flush();
      expect(footerSkills).toEqual(['review']);
      rerender(props);
      await flush();
      expect(footerSkills).toEqual(['Deploy', 'review']);
    },
  );
});

describe('approval mode allowlist', () => {
  function configureModes(value: unknown) {
    approvalModesProbe.setting = value;
  }

  it('defaults to all modes and resolves settings before passing choices to the composer', () => {
    const { rerender } = renderApp();
    expect(testState.latestChatEditorProps?.availableModes).toEqual([
      'default',
      'auto-edit',
      'auto',
      'yolo',
    ]);
    configureModes(['auto', 'default', 'plan', 'bogus', 'auto']);
    rerender();
    expect(testState.latestChatEditorProps?.availableModes).toEqual([
      'default',
      'auto',
    ]);
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
  });

  it('passes the active workspace to the shared reader instead of using primary settings', () => {
    testState.settings = [
      {
        key: 'ui.allowedApprovalModes',
        type: 'array',
        label: 'Modes',
        category: 'UI',
        requiresRestart: false,
        default: [],
        values: { effective: ['default'] },
      },
    ];
    configureModes(['auto']);
    mockConnection.workspaceCwd = '/secondary';
    const { rerender } = renderApp();
    expect(approvalModesProbe.cwd).toBe('/secondary');
    expect(testState.latestChatEditorProps?.availableModes).toEqual(['auto']);
    mockConnection.sessionContext = { kind: 'standalone' };
    rerender();
    expect(approvalModesProbe.cwd).toBeUndefined();
    expect(testState.latestChatEditorProps?.availableModes).toEqual([
      'default',
      'auto-edit',
      'auto',
      'yolo',
    ]);
  });

  it('lets a host override settings and update the choices to empty', async () => {
    configureModes(['default']);
    const { rerender } = renderApp({ allowedApprovalModes: ['auto'] });
    expect(testState.latestChatEditorProps?.availableModes).toEqual(['auto']);
    rerender({ allowedApprovalModes: [] });
    expect(testState.latestChatEditorProps?.availableModes).toEqual([]);
    act(() => testState.latestChatEditorProps?.onCycleMode?.());
    await flush();
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
  });

  it('cycles the visible list from a hidden current mode and wraps', async () => {
    mockConnection.currentMode = 'yolo';
    const { rerender } = renderApp({
      allowedApprovalModes: ['default', 'auto'],
    });
    expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
    act(() => testState.latestChatEditorProps?.onCycleMode?.());
    await flush();
    expect(mockSessionActions.setApprovalMode).toHaveBeenLastCalledWith(
      'default',
      { planMode: false },
    );
    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledTimes(1);
    mockConnection.currentMode = 'auto';
    rerender();
    act(() => testState.latestChatEditorProps?.onCycleMode?.());
    await flush();
    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledTimes(2);
    expect(mockSessionActions.setApprovalMode).toHaveBeenLastCalledWith(
      'default',
      { planMode: false },
    );
  });

  it('skips a singleton current mode and rejects hidden direct selections', async () => {
    mockConnection.currentMode = 'auto';
    renderApp({ allowedApprovalModes: ['auto'] });
    act(() => {
      testState.latestChatEditorProps?.onCycleMode?.();
      testState.latestChatEditorProps?.onSelectMode?.('yolo');
    });
    await flush();
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
  });

  it('keeps the resolved list identity stable across fresh-but-equal host arrays', () => {
    const { rerender } = renderApp({
      allowedApprovalModes: ['default', 'auto'],
    });
    const first = testState.latestChatEditorProps?.availableModes;
    expect(first).toEqual(['default', 'auto']);
    rerender({ allowedApprovalModes: ['default', 'auto'] });
    expect(testState.latestChatEditorProps?.availableModes).toBe(first);
  });

  it('reports when a directly selected mode is not offered', async () => {
    const onToast = vi.fn();
    renderApp({ allowedApprovalModes: ['auto'], onToast });
    act(() => testState.latestChatEditorProps?.onSelectMode?.('yolo'));
    await flush();
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('not offered here: yolo'),
    );
  });

  it('keeps reporting plan as unsupported when an allowlist is set', async () => {
    const onToast = vi.fn();
    renderApp({ allowedApprovalModes: ['auto'], onToast });
    await act(async () => {
      testState.latestChatEditorProps?.onSelectMode?.('plan');
      await Promise.resolve();
    });
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Unsupported execution approval mode: plan'),
    );
  });

  it('keeps Plan toggling independent when no execution choices are offered', async () => {
    mockConnection.currentMode = 'yolo';
    renderApp({ allowedApprovalModes: [] });
    act(() => testState.latestChatEditorProps?.onTogglePlan?.());
    await flush();
    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledWith('yolo', {
      planMode: true,
    });
  });

  // The two CustomFooter sites sit in different layout branches, so each is
  // rendered and observed separately: the mobile-bottom branch needs the
  // empty-state welcome layout, the other is the default chat footer.
  for (const mobileWelcomeFooterMiddle of [false, true]) {
    it(`passes the restricted list to a host footer's mode choices (mobile welcome middle: ${mobileWelcomeFooterMiddle})`, async () => {
      if (mobileWelcomeFooterMiddle) mockConnection.sessionId = undefined;
      let footerModes: readonly string[] | undefined;
      const renderFooter = (props: { availableModes: readonly string[] }) => {
        footerModes = props.availableModes;
        return null;
      };
      const { rerender } = renderApp({
        allowedApprovalModes: ['default', 'auto'],
        mobileWelcomeFooterMiddle,
        renderFooter,
      });
      await flush();
      expect(footerModes).toEqual(['default', 'auto']);
      rerender({
        allowedApprovalModes: [],
        mobileWelcomeFooterMiddle,
        renderFooter,
      });
      await flush();
      expect(footerModes).toEqual([]);
    });
  }
});

describe('Managed home integration', () => {
  it('keeps the offline banner when Managed home hides an open floating artifact', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    const { availability } = offlineDaemon();
    try {
      const { container } = renderApp(
        { managedAgentProvider: managedProvider(), language: 'en' },
        undefined,
        false,
        false,
        availability,
      );
      await flush();
      await act(async () =>
        testState.latestChatEditorProps?.onAttachmentPreview?.({
          name: 'kept.txt',
          text: 'Keep open',
        }),
      );
      await flush();
      expect(document.body.textContent).toContain('kept.txt');
      await act(async () => availability.check(true));
      await chooseBackend(container, 'Managed');
      const managedHome = container.querySelector(
        '[data-testid="managed-home"]',
      );
      expect(managedHome).not.toBeNull();
      expect(managedHome?.getAttribute('aria-hidden')).not.toBe('true');
      expect(
        container.querySelector('[data-testid="daemon-connection-banner"]'),
      ).not.toBeNull();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      availability.dispose();
    }
  });

  it.each([undefined, 'managed-target'])(
    'passes the Managed Extensions target through Plugins (Session: %s)',
    async (sessionId) => {
      window.history.replaceState(
        null,
        '',
        '/?managed=1' + (sessionId ? `&managedSession=${sessionId}` : ''),
      );
      const provider = managedProvider();
      const { container } = renderApp({
        managedAgentProvider: provider,
        language: 'en',
      });
      await flush();
      if (sessionId) {
        const resolve = [
          ...container.querySelectorAll<HTMLButtonElement>('button'),
        ].find((button) => button.textContent === 'Resolve Managed workspace');
        await act(async () => resolve!.click());
        await flush();
      }
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')!
          .click(),
      );
      await flush();
      const page = container.querySelector(
        '[data-testid="inline-panel"] [data-testid="extensions-manager-page"]',
      );
      expect(page?.getAttribute('data-managed-provider')).toBe(
        provider.storageKey,
      );
      expect(page?.getAttribute('data-managed-session')).toBe(
        sessionId ?? null,
      );
      expect(page?.getAttribute('data-managed-workspace')).toBe(
        sessionId ? 'resolved-workspace' : null,
      );
    },
  );

  it('opens the Managed MCP manager from Plugins without falling back to daemon management', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-plugins"]')!
        .click(),
    );
    await flush();
    const panel = container.querySelector('[data-testid="inline-panel"]')!;
    const tab = [
      ...panel.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((entry) => entry.textContent === 'MCP');
    expect(tab).toBeDefined();
    await act(async () => {
      tab!.focus();
      tab!.click();
    });
    await flush();
    expect(panel.querySelector('[data-managed-mcp-manager]')).not.toBeNull();
    expect(panel.textContent).toContain('Select a Managed Session');
    expect(
      panel.querySelector('[data-testid="mcp-server-actions"]'),
    ).toBeNull();
  });

  it.each([
    ['primary', '/workspace'],
    ['other', '/other-project'],
  ])(
    'selects the %s daemon workspace as a new task and retains the Managed draft',
    async (_id, cwd) => {
      window.history.replaceState(null, '', '/?managed=1');
      mockConnection.sessionId = 'old-local-session';
      mockConnection.workspaceCwd = '/workspace';
      mockWorkspace.capabilities = {
        workspaces: [
          {
            id: 'primary',
            displayName: 'qwen-code',
            cwd: '/workspace',
            primary: true,
            trusted: true,
          },
          {
            id: 'other',
            displayName: 'Other',
            cwd: '/other-project',
            primary: false,
            trusted: true,
          },
        ],
      } as typeof mockWorkspace.capabilities;
      mockSessionActions.clearSession.mockImplementationOnce(async () => {
        mockConnection.sessionId = undefined;
      });
      const { container } = renderApp({
        managedAgentProvider: managedProvider(),
        language: 'en',
      });
      await flush();
      const draft = container.querySelector<HTMLInputElement>(
        '[aria-label="Managed draft"]',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(draft, 'Unsent Managed draft');
        draft.dispatchEvent(new Event('input', { bubbles: true }));
        draft.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const label = cwd === '/workspace' ? 'qwen-code' : 'Other';
      await act(async () =>
        [...container.querySelectorAll<HTMLButtonElement>('button')]
          .find(
            (item) => item.textContent === `Choose daemon ${label} · Local`,
          )!
          .click(),
      );
      await flush();
      expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
      expect(testState.latestChatEditorProps?.selectedWorkspaceCwd).toBe(cwd);
      expect(
        container
          .querySelector('[data-testid="managed-conversation"]')!
          .getAttribute('data-interactive'),
      ).toBe('false');
      await chooseBackend(container, 'Managed');
      expect(draft.value).toBe('Unsent Managed draft');
      expect(mockSessionActions.createSession).not.toHaveBeenCalled();
      expect(mockWorkspaceActions.addWorkspace).not.toHaveBeenCalled();
    },
  );

  it('offers the shared Managed catalog from a Local draft, respects availability and scopes it to its provider', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    mockConnection.sessionId = undefined;
    const provider = managedProvider();
    const { container, rerender } = renderApp({
      managedAgentProvider: provider,
      language: 'en',
    });
    await flush();
    testState.prompt = 'Unsent Local draft';
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((item) => item.textContent === 'Discover Managed workspaces')!
        .click(),
    );
    await flush();
    await act(async () =>
      container
        .querySelector<HTMLElement>('button[aria-label="Workspace"]')!
        .dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        ),
    );
    const options = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    const blocked = options.find(
      (item) => item.textContent === 'Blocked Project · Managed',
    )!;
    expect(blocked.getAttribute('data-disabled')).not.toBeNull();
    await act(async () => blocked.click());
    expect(
      container
        .querySelector('[data-testid="managed-conversation"]')!
        .getAttribute('data-interactive'),
    ).toBe('false');
    await act(async () =>
      options
        .find((item) => item.textContent === 'Managed Project · Managed')!
        .click(),
    );
    await flush();
    const managed = container.querySelector(
      '[data-testid="managed-conversation"]',
    )!;
    expect(managed.getAttribute('data-workspace')).toBe('managed-target');
    expect(managed.getAttribute('data-session')).toBe('new');
    expect(managed.getAttribute('data-interactive')).toBe('true');
    expect(testState.prompt).toBe('Unsent Local draft');
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(mockWorkspaceActions.addWorkspace).not.toHaveBeenCalled();
    rerender({
      managedAgentProvider: { ...provider, storageKey: 'different-provider' },
      language: 'en',
    });
    await flush();
    expect(testState.latestChatEditorProps?.workspaceMenuItems).toBe(false);
  });

  function providerWithWorkspaceCreation(): ManagedAgentProvider {
    return {
      ...managedProvider(),
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn(),
        get: vi.fn(),
        createEmpty: vi.fn(),
        createWorkspace: vi.fn(),
      },
    };
  }

  it('switches Local workspace creation to Managed without changing the current conversation until success', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    const { container } = renderApp({
      managedAgentProvider: providerWithWorkspaceCreation(),
      language: 'en',
    });
    await flush();
    const sidebar = container.querySelector('[data-testid="sidebar"]')!;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-add-workspace"]')!
        .click(),
    );
    expect(testState.latestAddWorkspaceDialogProps?.executionMode).toBe(
      'daemon',
    );
    await act(async () =>
      testState.latestAddWorkspaceDialogProps?.onExecutionModeChange?.(
        'managed',
      ),
    );
    await flush();
    const managed = container.querySelector(
      '[data-testid="managed-conversation"]',
    )!;
    expect(managed.getAttribute('data-workspace-creation-open')).toBe('true');
    expect(sidebar.getAttribute('data-current-session-active')).toBe('true');
    expect(
      container.querySelector('[data-testid="add-workspace-dialog"]'),
    ).toBeNull();
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find(
          (node) => node.textContent === 'Complete Managed workspace creation',
        )!
        .click(),
    );
    await flush();
    expect(sidebar.getAttribute('data-current-session-active')).toBe('false');
    expect(managed.getAttribute('data-workspace')).toBe('created-workspace');
    expect(managed.getAttribute('data-session')).toBe('new');
    expect(mockWorkspaceActions.addWorkspace).not.toHaveBeenCalled();
  });

  it('defaults creation to Managed and preserves its history session when canceled or switched to Local', async () => {
    window.history.replaceState(null, '', '/?managed=1&managedSession=history');
    mockWorkspace.capabilities = {
      features: ['dynamic_workspace_registration'],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp({
      managedAgentProvider: providerWithWorkspaceCreation(),
      language: 'en',
    });
    await flush();
    const managed = container.querySelector(
      '[data-testid="managed-conversation"]',
    )!;
    const open = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-add-workspace"]',
    )!;
    await act(async () => open.click());
    await flush();
    expect(managed.getAttribute('data-workspace-creation-open')).toBe('true');
    expect(managed.getAttribute('data-session')).toBe('history');
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((node) => node.textContent === 'Close workspace creation')!
        .click(),
    );
    await flush();
    expect(managed.getAttribute('data-session')).toBe('history');
    await act(async () => open.click());
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((node) => node.textContent === 'Select Local workspace creation')!
        .click(),
    );
    await flush();
    expect(testState.latestAddWorkspaceDialogProps?.executionMode).toBe(
      'daemon',
    );
    expect(managed.getAttribute('data-session')).toBe('history');
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
  });

  it('labels the sidebar entry only when Managed can create workspaces', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    const labeled = (c: HTMLElement) =>
      c
        .querySelector('[data-testid="open-add-workspace"]')
        ?.getAttribute('data-new-workspace-labeled');
    const publishTrue = () =>
      act(() =>
        testState.onSidebarSnapshotChange?.({
          workspaces: [],
          canCreateWorkspace: true,
        }),
      );
    const first = renderApp({
      managedAgentProvider: providerWithWorkspaceCreation(),
    });
    await flush();
    publishTrue();
    expect(labeled(first.container)).toBe('true');
    first.unmount();
    const noFn = providerWithWorkspaceCreation();
    noFn.workspaceBinding!.createWorkspace = undefined;
    const second = renderApp({ managedAgentProvider: noFn });
    await flush();
    publishTrue();
    expect(labeled(second.container)).toBe('false');
    second.unmount();
  });

  it('does not activate a late workspace completion after its dialog has been dismissed', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    const { container } = renderApp({
      managedAgentProvider: providerWithWorkspaceCreation(),
      language: 'en',
    });
    await flush();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-add-workspace"]')!
        .click(),
    );
    await act(async () =>
      testState.latestAddWorkspaceDialogProps?.onExecutionModeChange?.(
        'managed',
      ),
    );
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((node) => node.textContent === 'Close workspace creation')!
        .click(),
    );
    await flush();
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find(
          (node) => node.textContent === 'Complete Managed workspace creation',
        )!
        .click(),
    );
    await flush();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')!
        .getAttribute('data-current-session-active'),
    ).toBe('true');
  });
  it('waits for a different history session workspace and retains a confirmed workspace on same-session history replay', async () => {
    window.history.replaceState(null, '', '/?managed=1&managedSession=first');
    const { container } = renderApp(
      {
        managedAgentProvider: {
          ...managedProvider(),
          workspaceBinding: {
            agentId: 'agent',
            list: vi.fn(),
            get: vi.fn(),
            createEmpty: vi.fn(),
          },
        },
        language: 'en',
      },
      undefined,
      false,
      true,
    );
    await flush();
    const managed = container.querySelector(
      '[data-testid="managed-conversation"]',
    )!;
    const newTask = container.querySelector<HTMLButtonElement>(
      '[data-testid="new-session"]',
    )!;
    const resolveWorkspace = [...container.querySelectorAll('button')].find(
      (node) => node.textContent === 'Resolve Managed workspace',
    )!;
    await act(async () => resolveWorkspace.click());
    await flush();
    expect(managed.getAttribute('data-workspace')).toBe('resolved-workspace');

    window.history.pushState(
      null,
      '',
      '/?managed=1&managedSession=second-in-another-workspace',
    );
    await act(async () => window.dispatchEvent(new PopStateEvent('popstate')));
    await flush();
    await act(async () => newTask.click());
    await flush();
    expect(managed.getAttribute('data-session')).toBe(
      'second-in-another-workspace',
    );
    expect(managed.getAttribute('data-workspace')).toBeNull();

    await act(async () => resolveWorkspace.click());
    await flush();
    window.history.pushState(
      null,
      '',
      '/?managed=1&managedSession=second-in-another-workspace',
    );
    await act(async () => window.dispatchEvent(new PopStateEvent('popstate')));
    await flush();
    await act(async () => newTask.click());
    await flush();
    expect(managed.getAttribute('data-session')).toBe('new');
    expect(managed.getAttribute('data-workspace')).toBe('resolved-workspace');
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
  });

  it('allows New task after resolving and reopening an unbound session and completing another prompt', async () => {
    window.history.replaceState(null, '', '/?managed=1&managedSession=legacy');
    const { container } = renderApp({
      managedAgentProvider: {
        ...managedProvider(),
        workspaceBinding: {
          agentId: 'agent',
          list: vi.fn(),
          get: vi.fn(),
          createEmpty: vi.fn(),
        },
      },
      language: 'en',
    });
    await flush();
    for (const label of [
      'Resolve unbound Managed workspace',
      'Reopen selected Managed session',
      'Complete Managed submission',
    ]) {
      await act(async () =>
        [...container.querySelectorAll('button')]
          .find((node) => node.textContent === label)!
          .click(),
      );
      await flush();
    }
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')!
        .click(),
    );
    await flush();
    const managed = container.querySelector(
      '[data-testid="managed-conversation"]',
    )!;
    expect(managed.getAttribute('data-session')).toBe('new');
    expect(managed.getAttribute('data-workspace')).toBeNull();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
  });

  function autoApprovableLocalPermission() {
    return makePendingPermissionBlock({
      options: [
        {
          optionId: 'proceed_once',
          label: 'Allow once',
          raw: { kind: 'allow_once' },
        },
        { optionId: 'cancel', label: 'Reject', raw: { kind: 'reject_once' } },
      ],
    });
  }

  function managedProvider(): ManagedAgentProvider {
    return {
      storageKey: 'managed-test',
      canCancel: true,
      listSessions: vi.fn(),
      getSession: vi.fn(),
      getTranscript: vi.fn(),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      async *subscribeEvents() {
        yield* [];
      },
    };
  }

  async function chooseBackend(container: HTMLElement, label: string) {
    const target =
      label === 'Local'
        ? container.querySelector<HTMLButtonElement>(
            '[data-testid="select-current-session"]',
          )
        : [...container.querySelectorAll<HTMLButtonElement>('button')].find(
            (node) => node.textContent === 'Managed history',
          );
    expect(target).toBeTruthy();
    await act(async () => target!.click());
    await flush();
  }

  it('keeps Managed workspace navigation available beside Local sessions without execution tabs', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    const sidebar = container.querySelector('[data-testid="sidebar"]')!;
    expect(sidebar.querySelector('[role="tablist"]')).toBeNull();
    expect(
      sidebar.querySelector('nav[aria-label="Managed sessions"]'),
    ).not.toBeNull();
    expect(
      sidebar.querySelector('[data-testid="load-session"]'),
    ).not.toBeNull();
    expect(sidebar.getAttribute('data-current-session-active')).toBe('true');

    await chooseBackend(container, 'Managed');
    expect(sidebar.getAttribute('data-current-session-active')).toBe('false');
    expect(
      sidebar.querySelector('[data-testid="load-session"]'),
    ).not.toBeNull();
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();

    await chooseBackend(container, 'Local');
    expect(sidebar.getAttribute('data-current-session-active')).toBe('true');
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
  });

  it('inherits the selected Managed history workspace for New task', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    await chooseBackend(container, 'Managed');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')!
        .click(),
    );
    await flush();
    const managed = container.querySelector(
      '[data-testid="managed-conversation"]',
    )!;
    expect(managed.getAttribute('data-session')).toBe('new');
    expect(managed.getAttribute('data-workspace')).toBe('managed-workspace');
    expect(managed.getAttribute('data-interactive')).toBe('true');
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
  });

  it('waits for a deep-linked Managed session workspace before opening a new task', async () => {
    window.history.replaceState(
      null,
      '',
      '/?managed=1&managedSession=deep-link',
    );
    const { container } = renderApp({
      managedAgentProvider: {
        ...managedProvider(),
        workspaceBinding: {
          agentId: 'agent',
          list: vi.fn(),
          get: vi.fn(),
          createEmpty: vi.fn(),
        },
      },
      language: 'en',
    });
    await flush();
    const newTask = container.querySelector<HTMLButtonElement>(
      '[data-testid="new-session"]',
    )!;
    const managed = container.querySelector(
      '[data-testid="managed-conversation"]',
    )!;
    await act(async () => newTask.click());
    await flush();
    expect(managed.getAttribute('data-session')).toBe('deep-link');
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((node) => node.textContent === 'Resolve Managed workspace')!
        .click(),
    );
    await act(async () => newTask.click());
    await flush();
    expect(managed.getAttribute('data-session')).toBe('new');
    expect(managed.getAttribute('data-workspace')).toBe('resolved-workspace');
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
  });

  it('records a background Managed creation without leaving the selected Local conversation', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="complete-managed-creation"]',
        )!
        .click(),
    );
    await flush();
    expect(
      container
        .querySelector('[data-testid="managed-home"]')
        ?.getAttribute('aria-hidden'),
    ).toBe('true');
    expect(
      container
        .querySelector('[data-testid="managed-conversation"]')
        ?.getAttribute('data-session'),
    ).toBe('managed-created');
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
  });

  it('opens a Managed workspace draft from Local and a Local workspace draft from Managed', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((node) => node.textContent === 'New Managed workspace task')!
        .click(),
    );
    await flush();
    expect(
      container
        .querySelector('[data-testid="managed-conversation"]')
        ?.getAttribute('data-workspace'),
    ).toBe('managed-workspace');
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-primary-workspace"]',
        )!
        .click(),
    );
    await flush();
    expect(
      container
        .querySelector('[data-testid="managed-home"]')
        ?.getAttribute('aria-hidden'),
    ).toBe('true');
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(new URLSearchParams(window.location.search).get('managed')).toBe(
      '0',
    );
  });

  it('keeps the Local approval-mode dialog usable in Local', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    testState.prompt = '/approval-mode';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="select-local-approval-yolo"]'),
    ).not.toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="select-local-approval-yolo"]',
        )!
        .click(),
    );
    await flush();
    expect(mockSessionActions.setApprovalMode).toHaveBeenCalledWith('yolo', {
      planMode: false,
    });
    expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
  });

  it('does not restore a Local approval-mode dialog after visiting Managed', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    testState.prompt = '/approval-mode';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="select-local-approval-yolo"]'),
    ).not.toBeNull();
    expect(testState.latestChatEditorProps?.dialogOpen).toBe(true);

    await chooseBackend(container, 'Managed');
    expect(
      container.querySelector('[data-testid="select-local-approval-yolo"]'),
    ).toBeNull();
    await chooseBackend(container, 'Local');
    expect(
      container.querySelector('[data-testid="select-local-approval-yolo"]'),
    ).toBeNull();
    expect(testState.latestChatEditorProps?.dialogOpen).toBe(false);
    expect(testState.blocks).toEqual([]);
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
  });

  it('ignores a stale Local approval-mode callback while Managed is active', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    const { container, rerender } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    const staleModeSelect = testState.latestChatEditorProps?.onSelectMode;
    expect(staleModeSelect).toBeTypeOf('function');
    await chooseBackend(container, 'Managed');
    const permission = autoApprovableLocalPermission();
    await act(async () => {
      testState.blocks = [permission];
      rerender();
    });
    await act(async () => staleModeSelect?.('yolo'));
    await flush();
    expect({
      modeCalls: mockSessionActions.setApprovalMode.mock.calls,
      permissionCalls: mockSessionActions.submitPermission.mock.calls,
    }).toEqual({ modeCalls: [], permissionCalls: [] });

    await chooseBackend(container, 'Local');
    expect(testState.blocks).toEqual([permission]);
    expect(
      container.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(testState.latestToolApprovalKeyboardActive).toBe(true);
    expect(testState.latestToolApprovalOnConfirm).toBeTypeOf('function');
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
  });

  it('isolates a Local approval-mode dialog across a programmatic backend switch', async () => {
    window.history.replaceState(null, '', '/?managed=0');
    const { container, rerender } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    testState.prompt = '/approval-mode';
    await clickSubmit(container);
    await flush();
    expect(
      container.querySelector('[data-testid="select-local-approval-yolo"]'),
    ).not.toBeNull();
    await chooseBackend(container, 'Managed');
    const permission = autoApprovableLocalPermission();
    await act(async () => {
      testState.blocks = [permission];
      rerender();
    });
    const select = container.querySelector<HTMLButtonElement>(
      '[data-testid="select-local-approval-yolo"]',
    );
    await act(async () => select?.click());
    await flush();
    expect({
      dialogRetained: select !== null,
      modeCalls: mockSessionActions.setApprovalMode.mock.calls,
      permissionCalls: mockSessionActions.submitPermission.mock.calls,
    }).toEqual({ dialogRetained: false, modeCalls: [], permissionCalls: [] });

    await chooseBackend(container, 'Local');
    expect(testState.blocks).toEqual([permission]);
    expect(
      container.querySelector('[data-testid="approval-overlay"]'),
    ).not.toBeNull();
    expect(testState.latestToolApprovalKeyboardActive).toBe(true);
    expect(testState.latestToolApprovalOnConfirm).toBeTypeOf('function');
    expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
  });

  it.each(['Local', 'Managed'])(
    'keeps a Local approval-mode response scoped to the active %s backend',
    async (backend) => {
      window.history.replaceState(null, '', '/?managed=0');
      const pendingMode = deferred<{ mode: string }>();
      mockSessionActions.setApprovalMode.mockReturnValueOnce(
        pendingMode.promise,
      );
      const { container, rerender } = renderApp({
        managedAgentProvider: managedProvider(),
        language: 'en',
      });
      await flush();
      act(() => testState.latestChatEditorProps?.onSelectMode?.('yolo'));
      expect(mockSessionActions.setApprovalMode).toHaveBeenCalledOnce();
      if (backend === 'Managed') await chooseBackend(container, 'Managed');
      const permission = autoApprovableLocalPermission();
      await act(async () => {
        testState.blocks = [permission];
        rerender();
      });
      await act(async () => {
        pendingMode.resolve({ mode: 'yolo' });
        await pendingMode.promise;
      });
      await flush();
      expect({
        modeCalls: mockSessionActions.setApprovalMode.mock.calls,
        permissionCalls: mockSessionActions.submitPermission.mock.calls,
      }).toEqual({
        modeCalls: [['yolo', { planMode: false }]],
        permissionCalls: backend === 'Local' ? [['req-1', 'proceed_once']] : [],
      });
      expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');

      if (backend === 'Managed') {
        await chooseBackend(container, 'Local');
        expect(testState.latestChatEditorProps?.currentMode).toBe('yolo');
        expect(testState.blocks).toEqual([permission]);
        expect(
          container.querySelector('[data-testid="approval-overlay"]'),
        ).not.toBeNull();
        expect(testState.latestToolApprovalKeyboardActive).toBe(true);
        expect(testState.latestToolApprovalOnConfirm).toBeTypeOf('function');
        expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
      }
    },
  );

  it.each([undefined, 'run_shell_command', 'ask_user_question'])(
    'keeps Managed Settings open while Local approval is %s',
    async (toolName) => {
      window.history.replaceState(null, '', '/?managed=0');
      testState.blocks = toolName
        ? [makePendingPermissionBlock({ toolName })]
        : [];
      const { container } = renderApp({
        managedAgentProvider: managedProvider(),
        language: 'en',
      });
      await flush();
      const keyboardActive = () =>
        toolName === 'ask_user_question'
          ? testState.latestAskUserQuestionKeyboardActive
          : testState.latestToolApprovalKeyboardActive;
      if (toolName) expect(keyboardActive()).toBe(true);

      await chooseBackend(container, 'Managed');
      expect(
        container
          .querySelector('[data-testid="managed-home"]')
          ?.getAttribute('aria-hidden'),
      ).toBeNull();
      const hiddenApprovalKeyboardActive = keyboardActive();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="open-sidebar-settings"]',
          )!
          .click(),
      );
      await flush();
      expect(
        container
          .querySelector('[data-testid="inline-panel"]')
          ?.getAttribute('aria-label'),
      ).toBe('Settings');
      expect(
        container
          .querySelector('[data-testid="managed-conversation"]')
          ?.getAttribute('data-interactive'),
      ).toBe('false');
      if (toolName) expect(hiddenApprovalKeyboardActive).toBe(false);

      await chooseBackend(container, 'Local');
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).toBeNull();
      if (toolName) {
        expect(keyboardActive()).toBe(true);
      }
      expect(mockSessionActions.submitPermission).not.toHaveBeenCalled();
      expect(mockSessionActions.respondToPermission).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(mockSessionActions.cancel).not.toHaveBeenCalled();
    },
  );

  it('preserves the Local new-task workspace header while hiding it in Managed', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    mockConnection.sessionId = undefined;
    testState.messages = [];
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'project', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      header: { items: ['rightPanel'] },
      rightPanel: { items: ['files'] },
      language: 'en',
    });
    await flush();
    const workspacePanelToggle = () =>
      container.querySelector(
        '[data-testid="chat-context-header"] button[aria-label="Toggle right panel"]',
      );
    expect(workspacePanelToggle()).toBeNull();
    await chooseBackend(container, 'Local');
    expect(workspacePanelToggle()).not.toBeNull();
    await chooseBackend(container, 'Managed');
    expect(workspacePanelToggle()).toBeNull();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
  });

  it('puts Managed history in the shell and routes New task without clearing or creating a daemon session', async () => {
    window.history.replaceState(null, '', '/?managedProvider=java');
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    expect(
      container
        .querySelector('[data-testid="managed-home"]')
        ?.getAttribute('aria-hidden'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-testid="sidebar"] nav[aria-label="Managed sessions"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="sidebar"] [role="tablist"]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-testid="chat-pane-container"] [role="tablist"]',
      ),
    ).toBeNull();
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((node) => node.textContent === 'Managed history')!
        .click(),
    );
    await flush();
    expect(
      container
        .querySelector('[data-testid="managed-conversation"]')
        ?.getAttribute('data-session'),
    ).toBe('managed-history');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sidebar-settings"]',
        )!
        .click(),
    );
    await flush();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="managed-conversation"]')
        ?.getAttribute('data-interactive'),
    ).toBe('false');
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((node) => node.textContent === 'Managed history')!
        .click(),
    );
    await flush();
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')!
        .click(),
    );
    await flush();
    expect(
      container
        .querySelector('[data-testid="managed-conversation"]')
        ?.getAttribute('data-session'),
    ).toBe('new');
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
  });

  it('preserves a Managed draft and selected history while Local uses its own session actions', async () => {
    window.history.replaceState(
      null,
      '',
      '/?managed=1&managedSession=managed-history',
    );
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    const input = container.querySelector<HTMLInputElement>(
      '[aria-label="Managed draft"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Keep managed draft');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await chooseBackend(container, 'Local');
    expect(
      container
        .querySelector('[data-testid="managed-home"]')
        ?.getAttribute('aria-hidden'),
    ).toBe('true');
    expect(new URLSearchParams(window.location.search).get('managed')).toBe(
      '0',
    );
    expect(
      container
        .querySelector('[data-testid="managed-conversation"]')
        ?.getAttribute('data-interactive'),
    ).toBe('false');
    expect(
      container.querySelector('[data-testid="sidebar"] nav'),
    ).not.toBeNull();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')!
        .click(),
    );
    await flush();
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    await chooseBackend(container, 'Managed');
    expect(container.querySelector('[aria-label="Managed draft"]')).toBe(input);
    expect(input.value).toBe('Keep managed draft');
    expect(
      container
        .querySelector('[data-testid="managed-conversation"]')
        ?.getAttribute('data-interactive'),
    ).toBe('true');
    expect(
      container
        .querySelector('[data-testid="managed-conversation"]')
        ?.getAttribute('data-session'),
    ).toBe('managed-history');
    expect(new URLSearchParams(window.location.search).get('managed')).toBe(
      '1',
    );
  });

  it('keeps Managed keyboard input from mutating or cancelling the hidden Local session', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    testState.streamingState = 'responding';
    const { container } = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    const input = container.querySelector<HTMLInputElement>(
      '[aria-label="Managed draft"]',
    )!;
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
        }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'l',
          ctrlKey: true,
          bubbles: true,
        }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'y',
          ctrlKey: true,
          bubbles: true,
        }),
      );
    });
    expect(mockSessionActions.cancel).not.toHaveBeenCalled();
    expect(mockSessionActions.setApprovalMode).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
  });

  it('keeps an explicit Local choice on remount and does not change ordinary URLs without a provider', async () => {
    window.history.replaceState(
      null,
      '',
      '/?managed=0&managedSession=managed-history',
    );
    const view = renderApp({
      managedAgentProvider: managedProvider(),
      language: 'en',
    });
    await flush();
    expect(
      view.container
        .querySelector('[data-testid="managed-home"]')
        ?.getAttribute('aria-hidden'),
    ).toBe('true');
    view.unmount();
    window.history.replaceState(null, '', '/?host=ordinary');
    const ordinary = renderApp();
    await flush();
    expect(
      ordinary.container.querySelector('[data-testid="managed-home"]'),
    ).toBeNull();
    expect(window.location.search).toBe('?host=ordinary');
  });

  it.each([undefined, ''])(
    'waits for a Skills source workspace (%s)',
    async (cwd) => {
      window.history.replaceState(null, '', '/?managed=1');
      mockWorkspace.workspaceCwd = cwd;
      mockWorkspace.capabilities = undefined;
      const props = {
        managedAgentProvider: managedProvider(),
        language: 'en' as const,
      };
      const { container, rerender } = renderApp(props);
      await flush();
      const sourceCwd = () =>
        container
          .querySelector('[data-testid="managed-conversation"]')
          ?.getAttribute('data-skills-workspace');
      expect(sourceCwd()).toBeNull();
      mockWorkspace.workspaceCwd = '/work/ready';
      rerender(props);
      await flush();
      expect(sourceCwd()).toBe('/work/ready');
    },
  );

  it.each([false, true])(
    'keeps plugin entry tabs and focus independent (shadow DOM: %s)',
    async (shadowDom) => {
      window.history.replaceState(null, '', '/?managed=1');
      const { container } = renderApp({
        managedAgentProvider: managedProvider(),
        language: 'en',
        shadowDom: { plugins: shadowDom, portals: false },
      });
      await flush();

      const tabRoot = () => {
        const panel = container.querySelector('[data-testid="inline-panel"]');
        expect(panel).not.toBeNull();
        const shadowRoot = panel!.querySelector(
          '[data-web-shell-shadow-host="plugins"]',
        )?.shadowRoot;
        expect(Boolean(shadowRoot)).toBe(shadowDom);
        return shadowRoot ?? panel!;
      };
      const expectSelectedTab = (label: string) => {
        const content = tabRoot();
        const selected = content.querySelector(
          '[role="tab"][aria-selected="true"]',
        );
        expect(selected?.textContent).toBe(label);
        expect(
          content instanceof ShadowRoot
            ? content.activeElement
            : document.activeElement,
        ).toBe(selected);
      };
      const click = async (button: HTMLButtonElement | null) => {
        expect(button).not.toBeNull();
        await act(async () => {
          button!.focus();
          button!.click();
        });
        await flush();
      };

      await click(container.querySelector('[data-testid="open-plugins"]'));
      expectSelectedTab('Extensions');
      await click(
        Array.from(
          tabRoot().querySelectorAll<HTMLButtonElement>('[role="tab"]'),
        ).find((tab) => tab.textContent === 'Skills') ?? null,
      );
      expectSelectedTab('Skills');
      await click(
        Array.from(
          tabRoot().querySelectorAll<HTMLButtonElement>('[role="tab"]'),
        ).find((tab) => tab.textContent === 'Extensions') ?? null,
      );
      expectSelectedTab('Extensions');

      await act(async () => {
        container.querySelector('[data-testid="inline-panel"]')!.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Escape',
          }),
        );
      });
      await flush();
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).toBeNull();

      await click(container.querySelector('[data-testid="open-plugins"]'));
      expectSelectedTab('Extensions');
    },
  );

  it('passes a null navigation target for sidebar:false hosts without flipping it to undefined', async () => {
    // The null/undefined distinction is the documented contract: null keeps the
    // home layout while the host owns the navigation surface; undefined would
    // mount the page's inline navigation back inside the chat pane.
    window.history.replaceState(null, '', '/?managed=1');
    renderApp({
      managedAgentProvider: managedProvider(),
      sidebar: false,
      language: 'en',
    });
    await flush();
    const managed = document.querySelector<HTMLElement>(
      '[data-testid="managed-conversation"]',
    );
    expect(managed).not.toBeNull();
    // The page keys its home layout off `navigationTarget !== undefined`, so
    // the fixture must observe the value itself, not only its truthiness:
    // `undefined` would flip the page back to its inline navigation.
    expect(managed?.dataset.navigationTarget).toBe('null');
    // With no sidebar the page must not portal its inline navigation anywhere.
    expect(
      document.querySelector('nav[aria-label="Managed sessions"]'),
    ).toBeNull();
  });
});

describe('upstream embedded transport reproduction', () => {
  it('does not automatically recap when the transport omits session_recap', async () => {
    mockConnection.capabilities = { qwenCodeVersion: 'test', features: [] };
    mockSessionActions.recapSession.mockResolvedValue({
      sessionId: 'session-1',
      recap: null,
    });
    testState.blocks = [{}, {}, {}, {}];
    let hidden = true;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    renderApp();
    await flush();
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    now += 3 * 60 * 1000;
    hidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(mockSessionActions.recapSession).not.toHaveBeenCalled();
  });

  it('starts the current local clock before the authoritative user echo', async () => {
    const pending = deferred<void>();
    const now = Date.now();
    testState.messages = [
      {
        id: 'previous-user',
        role: 'user',
        content: 'previous question',
        timestamp: now - 3_600_000,
      },
    ];
    mockSessionActions.sendPrompt.mockImplementationOnce(() => {
      Object.assign(mockConnection, {
        localPrompt: {
          sessionId: mockConnection.sessionId,
          startedAt: Date.now(),
        },
      });
      return pending.promise;
    });
    const { rerender } = renderApp();
    await flush();
    try {
      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('new question');
        await Promise.resolve();
      });
      await vi.waitFor(() =>
        expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
          'new question',
          expect.anything(),
        ),
      );
      act(() => {
        testState.streamingState = 'waiting';
        rerender();
      });
      expect(
        testState.latestMessageListProps?.activeTurnStartedAt,
      ).toBeGreaterThanOrEqual(now);
    } finally {
      await act(async () => {
        pending.resolve();
        await pending.promise;
      });
      Reflect.deleteProperty(mockConnection, 'localPrompt');
    }
  });

  it('preserves the original remote turn anchor when no local send exists', async () => {
    testState.messages = [
      {
        id: 'remote-user',
        role: 'user',
        content: 'remote question',
        timestamp: 1000,
      },
    ];
    testState.streamingState = 'waiting';
    renderApp();
    await flush();
    expect(testState.latestMessageListProps?.activeTurnStartedAt).toBe(1000);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });
});

describe('overload pause guards in App', () => {
  const armOverload = () => {
    overloadPauseStub.paused = true;
    overloadPauseStub.pollOverloaded = true;
    overloadPauseStub.loadAdmission = {
      enabled: true,
      overloaded: true,
      reason: 'cpu_load',
      loadRatio: 2.5,
      eventLoopLagP99Ms: 20,
      sampledAtMs: 1_000,
    };
  };

  it('refuses !ls from an empty draft with one warning toast and no sendShellCommand', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [
        ...(mockWorkspace.capabilities?.features ?? []),
        'session_shell_command',
      ],
    } as typeof mockWorkspace.capabilities;
    armOverload();
    mockConnection.sessionId = null;
    const toasts: Array<[string, string]> = [];
    renderApp({ onToast: (tone, msg) => toasts.push([tone, msg]) });
    await flush();
    toasts.length = 0;

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('!ls');
      await Promise.resolve();
    });
    await flush();

    expect(accepted).toBe(false);
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
    expect(toasts[0]?.[1]).toContain('Host load ratio 2.50');
  });

  it('refuses a paused shell command before a session-less busy draft can queue it', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [
        ...(mockWorkspace.capabilities?.features ?? []),
        'session_shell_command',
      ],
    } as typeof mockWorkspace.capabilities;
    armOverload();
    mockConnection.sessionId = null;
    testState.streamingState = 'waiting';
    const toasts: Array<[string, string]> = [];
    renderApp({ onToast: (tone, msg) => toasts.push([tone, msg]) });
    await flush();
    toasts.length = 0;

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('!ls');
      await Promise.resolve();
    });
    await flush();

    expect(accepted).toBe(false);
    expect(mockSessionActions.sendShellCommand).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
    expect(toasts[0]?.[1]).toContain('Host load ratio 2.50');
  });

  it('refuses /branch before allocating a restored branch while paused', async () => {
    armOverload();
    mockConnection.sessionId = 'source-session';
    const toasts: Array<[string, string]> = [];
    renderApp({ onToast: (tone, msg) => toasts.push([tone, msg]) });
    await flush();
    toasts.length = 0;

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('/branch feature-x');
      await Promise.resolve();
    });
    await flush();

    expect(accepted).toBe(false);
    expect(mockSessionActions.branchSession).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
    expect(toasts[0]?.[1]).toContain('Host load ratio 2.50');
  });

  it('refuses checkpoint activation while paused instead of guessing runtime reuse', async () => {
    armOverload();
    mockConnection.sessionId = 'source-session';
    Object.assign(mockWorkspace.capabilities, {
      features: ['session_branch_worktree'],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    });
    const workspaceGit = vi.fn().mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      worktreeSupported: true,
    });
    mockWorkspace.client.workspaceByCwd.mockImplementation(() => ({
      workspaceGit,
      workspaceSkills: mockWorkspaceActions.loadSkillsStatus,
    }));
    const toasts: Array<[string, string]> = [];
    const { container } = renderApp({
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    toasts.length = 0;
    workspaceGit.mockClear();

    await act(async () => {
      await testState.latestMessageListProps?.onBranchSession?.('checkpoint-1');
      await Promise.resolve();
    });
    await flush();

    expect(workspaceGit).not.toHaveBeenCalled();
    expect(mockSessionActions.branchSession).not.toHaveBeenCalled();
    expect(container.querySelector('[role="radio"]')).toBeNull();
    expect(toasts).toEqual([
      ['warning', expect.stringContaining('Host load ratio 2.50')],
    ]);
  });

  it('keeps the draft when overload begins during async preflight', async () => {
    mockConnection.sessionId = undefined;
    const beforeSubmit = deferred<void>();
    const onSubmitBefore = vi.fn(() => beforeSubmit.promise);
    const toasts: Array<[string, string]> = [];
    const { rerender } = renderApp({
      onSubmitBefore,
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    testState.prompt = 'preserve this preflight draft';
    let submitted: void | boolean | Promise<boolean | void>;
    act(() => {
      submitted = testState.latestChatEditorProps?.onSubmit(
        'preserve this preflight draft',
      );
    });
    await vi.waitFor(() => {
      expect(onSubmitBefore).toHaveBeenCalledOnce();
    });

    await act(async () => {
      armOverload();
      rerender();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      beforeSubmit.resolve();
      await submitted;
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('preserve this preflight draft');
    expect(toasts).toEqual([
      ['warning', expect.stringContaining('Host load ratio 2.50')],
    ]);
  });

  it('refuses an ordinary first prompt while paused and preserves the draft', async () => {
    armOverload();
    mockConnection.sessionId = undefined;
    const toasts: Array<[string, string]> = [];
    const onSubmitBefore = vi.fn();
    const { container } = renderApp({
      onSubmitBefore,
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    testState.prompt = 'first prompt under overload';
    toasts.length = 0;

    await clickSubmit(container);
    await flush();

    expect(onSubmitBefore).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('first prompt under overload');
    expect(toasts).toEqual([
      ['warning', expect.stringContaining('Host load ratio 2.50')],
    ]);
  });

  it('returns false for an ordinary first prompt while paused', async () => {
    armOverload();
    mockConnection.sessionId = undefined;
    const onSubmitBefore = vi.fn();
    const toasts: Array<[string, string]> = [];
    renderApp({
      onSubmitBefore,
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    testState.prompt = 'ordinary first prompt';

    let accepted: boolean | void;
    await act(async () => {
      accepted = await testState.latestChatEditorProps?.onSubmit(
        'ordinary first prompt',
      );
      await Promise.resolve();
    });
    await flush();

    expect(accepted).toBe(false);
    expect(onSubmitBefore).not.toHaveBeenCalled();
    expect(testState.prompt).toBe('ordinary first prompt');
    expect(toasts).toEqual([
      ['warning', expect.stringContaining('Host load ratio 2.50')],
    ]);
  });

  it('keeps /fork on the existing ACP runtime while paused', async () => {
    armOverload();
    mockConnection.sessionId = 'source-session';
    mockSessionActions.forkSession.mockResolvedValue({
      launched: true,
      description: 'write tests',
    });
    const toasts: Array<[string, string]> = [];
    renderApp({ onToast: (tone, msg) => toasts.push([tone, msg]) });
    await flush();
    toasts.length = 0;

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit('/fork write tests');
      await Promise.resolve();
    });
    await flush();

    expect(accepted).toBe(true);
    expect(mockSessionActions.forkSession).toHaveBeenCalledWith('write tests');
    expect(toasts.every(([tone]) => tone !== 'warning')).toBe(true);
  });

  it('refuses /goal set from an empty draft with one warning toast and no noSession error', async () => {
    armOverload();
    mockConnection.sessionId = null;
    const toasts: Array<[string, string]> = [];
    renderApp({ onToast: (tone, msg) => toasts.push([tone, msg]) });
    await flush();
    toasts.length = 0;

    let accepted: boolean | void;
    await act(async () => {
      accepted = testState.latestChatEditorProps?.onSubmit(
        '/goal set keep tests green',
      );
      await Promise.resolve();
    });
    await flush();

    expect(accepted).toBe(false);
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
    expect(toasts[0]?.[1]).toContain('Host load ratio 2.50');
  });

  it('rejects a paused unbound manual run with an already-dispatched overload error and one warning toast', async () => {
    armOverload();
    mockConnection.sessionId = null;
    mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
    const toasts: Array<[string, string]> = [];
    const { container } = renderApp({
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    const props = testState.latestScheduledTasksProps;
    const handler = props?.onRunPrompt;
    if (!handler || !props) throw new Error('ScheduledTasksProps not captured');
    expect(
      props.shouldRefuseManualRun?.({
        recurring: false,
        sessionId: null,
        sessionMode: 'persistent',
      }),
    ).toBe(true);
    toasts.length = 0;

    let caught: unknown;
    try {
      await handler('check status', null);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      'System overloaded — new tasks paused',
    );
    expect(
      (caught as Error & { _alreadyDispatched?: boolean })._alreadyDispatched,
    ).toBe(true);
    // Forward the caught error to ScheduledTasksDialog's onError (reportError)
    // as handleRunNow's catch does: _alreadyDispatched must suppress a second
    // error-toned toast.
    props.onError(caught, 'Failed to run task');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
  });

  it('pauses on a structured cold scheduled-task overload without an error toast', async () => {
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    const toasts: Array<[string, string]> = [];
    const { container } = renderApp({
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();
    const onError = testState.latestScheduledTasksProps?.onError;
    expect(onError).toBeTypeOf('function');

    await act(async () => {
      onError!(
        new DaemonHttpError(
          503,
          {
            error: 'System overloaded (cpu_load)',
            code: 'system_overloaded',
          },
          'POST /scheduled-tasks/task-1/run: System overloaded (cpu_load)',
        ),
        'Failed to run task',
      );
      await Promise.resolve();
    });

    expect(toasts).toEqual([
      [
        'warning',
        'POST /scheduled-tasks/task-1/run: System overloaded (cpu_load)',
      ],
    ]);
    const newSession = container.querySelector<HTMLButtonElement>(
      '[data-testid="new-session"]',
    );
    expect(newSession).not.toBeNull();
    toasts.length = 0;
    await act(async () => {
      newSession!.click();
      await Promise.resolve();
    });
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(toasts).toEqual([
      [
        'warning',
        'POST /scheduled-tasks/task-1/run: System overloaded (cpu_load)',
      ],
    ]);
  });

  it('refuses createNewSession at the App root with a warning toast while paused', async () => {
    armOverload();
    const toasts: Array<[string, string]> = [];
    const { container } = renderApp({
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    toasts.length = 0;

    const btn = container.querySelector<HTMLButtonElement>(
      '[data-testid="new-session"]',
    );
    expect(btn).not.toBeNull();
    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
    expect(toasts[0]?.[1]).toContain('Host load ratio 2.50');
  });

  it('refuses an explicit ordinary workspace creation while paused', async () => {
    armOverload();
    const toasts: Array<[string, string]> = [];
    const { container } = renderApp({
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    toasts.length = 0;

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="new-session-primary-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(toasts).toEqual([
      ['warning', expect.stringContaining('Host load ratio 2.50')],
    ]);
  });

  it('does not let an inherited recovery retry bypass overload pause', async () => {
    armOverload();
    mockConnection.sessionId = 'session-1';
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.standaloneSession = {
      creationRecovery: { state: 'absent', sessionId: 'session-1' },
    };
    const { DaemonHttpError } = await import('@qwen-code/sdk/daemon');
    mockWorkspace.client.getStandaloneSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        {
          error: 'Standalone session not found',
          code: 'standalone_session_not_found',
        },
        'Standalone session not found',
      ),
    );
    const { container } = renderApp();
    await flush();

    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Check status')
        ?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('button'),
        ).some(
          (button) =>
            button.textContent?.trim() === 'Start a fresh conversation',
        ),
      ).toBe(true);
    });

    const retry = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find(
      (button) => button.textContent?.trim() === 'Start a fresh conversation',
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry?.click();
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
  });

  it('pauses creation reactively when a system_overloaded create_session notice arrives', async () => {
    testState.notices = [
      {
        id: 'overload-1',
        severity: 'error',
        category: 'user_action',
        operation: 'create_session',
        code: 'system_overloaded',
        message: 'System overloaded (cpu_load: load ratio 3.00)',
        createdAt: Date.now(),
      },
    ];
    const toasts: Array<[string, string]> = [];
    const { container } = renderApp({
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    toasts.length = 0;

    const btn = container.querySelector<HTMLButtonElement>(
      '[data-testid="new-session"]',
    );
    expect(btn).not.toBeNull();
    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
    expect(toasts[0]?.[1]).toBe(
      'System overloaded (cpu_load: load ratio 3.00)',
    );

    // #19110 D2: a refusal must reach the dialog as the 'refusal' source, not
    // the poll source. Asserted at the App level, which owns that wiring.
    const inspect = container.querySelector<HTMLButtonElement>(
      '[data-testid="inspect-overload"]',
    );
    expect(inspect).not.toBeNull();
    await act(async () => {
      inspect!.click();
      await Promise.resolve();
    });
    await flush();
    const dialog = container.querySelector(
      '[data-testid="daemon-status-dialog"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('data-overload-hint-source')).toBe('refusal');
    expect(dialog!.getAttribute('data-overload-hint')).toBe(
      'System overloaded (cpu_load: load ratio 3.00)',
    );
  });

  it.each([
    'branch_session',
    'fork_session',
    'load_session',
    'resume_session',
  ] as const)(
    'reactively pauses creation on a %s overload notice',
    async (operation) => {
      const message = `System overloaded (cpu_load: ${operation})`;
      testState.notices = [
        {
          id: `overload-${operation}`,
          severity: 'error',
          category: 'user_action',
          operation,
          code: 'system_overloaded',
          message,
          createdAt: Date.now(),
        },
      ];
      const toasts: Array<[string, string]> = [];
      const { container } = renderApp({
        onToast: (tone, msg) => toasts.push([tone, msg]),
      });
      await flush();
      toasts.length = 0;

      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="new-session"]',
      );
      // Native disabled styling is owned by WebShellSidebar and its
      // dedicated UI tests; this lightweight sidebar mock drives App handlers.
      expect(btn).not.toBeNull();
      await act(async () => {
        btn!.click();
        await Promise.resolve();
      });
      await flush();

      expect(mockSessionActions.createSession).not.toHaveBeenCalled();
      expect(toasts).toEqual([['warning', message]]);
    },
  );

  it('refuses @-mention from a session-less draft with one warning toast and no noSession error', async () => {
    armOverload();
    mentionApiSpy.mockClear();
    mockConnection.sessionId = undefined;
    mockConnection.displayName = undefined;
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['agent_collaboration_v1'],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes('/agent/agents')
        ? {
            agents: [
              {
                id: 'a1',
                name: 'helper',
                enabled: true,
                status: 'idle',
                waiting: 0,
              },
            ],
          }
        : url.includes('/agent/squads')
          ? { squads: [] }
          : {};
      return { ok: true, json: async () => body } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    const toasts: Array<[string, string]> = [];
    try {
      renderApp({ onToast: (tone, msg) => toasts.push([tone, msg]) });
      await flush();
      toasts.length = 0;

      await act(async () => {
        testState.latestChatEditorProps?.onSubmit('@helper please review');
        await Promise.resolve();
      });
      await flush();

      expect(mockSessionActions.createSession).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(mentionApiSpy).not.toHaveBeenCalled();
      expect(toasts).toHaveLength(1);
      expect(toasts[0]?.[0]).toBe('warning');
      expect(toasts[0]?.[1]).toContain('Host load ratio 2.50');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses New side task while paused with one warning toast and no createSideTaskSession call', async () => {
    armOverload();
    mockConnection.sessionId = 'parent-session-1';
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_side_task', 'scheduled_task_session_reuse'],
    } as typeof mockConnection.capabilities;
    mockWorkspace.client.createSideTaskSession.mockClear();
    const toasts: Array<[string, string]> = [];
    const { container } = renderApp({
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    toasts.length = 0;

    const panelProps = testState.latestArtifactPanelProps;
    expect(panelProps).not.toBeNull();
    expect(panelProps?.overloadPaused).toBe(true);

    await act(async () => {
      panelProps?.onCreateSideTask?.();
      await Promise.resolve();
    });
    await flush();

    expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
    expect(
      testState.latestArtifactPanelProps?.tabs.some(
        (tab) => tab.kind === 'side_task',
      ),
    ).toBe(false);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
    expect(toasts[0]?.[1]).toContain('Host load ratio 2.50');
  });

  it('guards the low-level side-task creation retry and preserves the boolean API', async () => {
    armOverload();
    mockConnection.sessionId = 'parent-session-1';
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.capabilities = {
      ...mockConnection.capabilities,
      features: ['session_side_task'],
    } as typeof mockConnection.capabilities;
    mockWorkspace.client.createSideTaskSession.mockClear();
    const toasts: Array<[string, string]> = [];
    const shellRef = createRef<WebShellApi>();
    const { container } = renderApp({
      shellRef,
      onToast: (tone, msg) => toasts.push([tone, msg]),
    });
    await flush();
    toasts.length = 0;

    let created: boolean | undefined;
    act(() => {
      created = shellRef.current?.createSideTask();
    });
    expect(created).toBe(false);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
    toasts.length = 0;

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    const createSession =
      testState.latestArtifactPanelProps?.onCreateSideTaskSession;
    expect(createSession).toBeTypeOf('function');
    await act(async () => {
      let caught: unknown;
      try {
        await createSession?.('retry-tab', 'parent-session-1', 'Retry task');
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ _alreadyDispatched: true });
      testState.latestArtifactPanelProps?.onError?.(
        caught,
        'sideTask.createFailed',
      );
    });

    expect(mockWorkspace.client.createSideTaskSession).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.[0]).toBe('warning');
  });

  it('pins live-session reuse and per-run refusal in the one-shot predicate', async () => {
    armOverload();
    mockConnection.sessionId = 'live-session';
    mockConnection.workspaceCwd = '/workspace';
    mockConnection.goalState = { v: 2, activity: 'idle', goal: null };
    const { container } = renderApp();
    await flush();
    testState.prompt = '/schedule';
    await clickSubmit(container);
    await flush();

    const predicate =
      testState.latestScheduledTasksProps?.shouldRefuseManualRun;
    expect(predicate).toBeTypeOf('function');
    const unbound = {
      recurring: false,
      sessionId: null,
      sessionMode: 'persistent' as const,
    };
    expect(predicate?.(unbound)).toBe(false);
    expect(predicate?.({ ...unbound, sessionId: 'live-session' })).toBe(false);
    expect(predicate?.({ ...unbound, sessionId: 'another-live-session' })).toBe(
      true,
    );
    mockConnection.status = 'disconnected';
    expect(predicate?.({ ...unbound, sessionId: 'live-session' })).toBe(true);
    mockConnection.status = 'connected';
    mockConnection.loadingTranscript = true;
    expect(predicate?.({ ...unbound, sessionId: 'live-session' })).toBe(true);
    mockConnection.loadingTranscript = false;
    expect(predicate?.({ ...unbound, sessionMode: 'per_run' })).toBe(true);

    mockConnection.sessionId = null;
    expect(predicate?.(unbound)).toBe(true);
  });
  it('opens DaemonStatusDialog on the metrics tab with overloadHint and keeps the portaled live region always-mounted across onset and fullscreen (R1-8/R2-16/R3-7)', async () => {
    // R3-7: capture the live region while IDLE — it must already exist in the
    // portal root with empty text (outside container & .mobileDrawer) so AT
    // announces mutations on the SAME DOM node when overload later activates.
    const { container } = renderApp();
    await flush();

    const idleLiveRegion = document.querySelector(
      '[data-web-shell-overload-status]',
    );
    expect(idleLiveRegion).not.toBeNull();
    // R6-1: an always-mounted region must NOT claim the status role, or every
    // page-wide `getByRole('status')` (e.g. the model-settings e2e notice) gets a
    // second match and Playwright throws a strict-mode violation.
    expect(idleLiveRegion!.getAttribute('role')).toBeNull();
    expect(idleLiveRegion!.getAttribute('aria-live')).toBe('polite');
    expect(idleLiveRegion!.getAttribute('aria-atomic')).toBe('true');
    expect(idleLiveRegion!.textContent).toBe('');
    expect(idleLiveRegion!.closest('[data-sidebar-shell]')).toBeNull();
    // Portaled outside `container` so pre-existing global `container.querySelector('[role="status"]')`
    // and `aria-hidden` modal locks on `container` are unaffected.
    expect(container.contains(idleLiveRegion)).toBe(false);

    // Flip to poll-overloaded and re-render: the EXACT SAME node receives the sentence.
    armOverload();
    const inspectButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="inspect-overload"]',
    );
    expect(inspectButton).not.toBeNull();
    act(() => {
      inspectButton!.click();
    });
    await flush();

    const dialog = container.querySelector(
      '[data-testid="daemon-status-dialog"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('data-initial-tab')).toBe('metrics');
    expect(dialog!.getAttribute('data-overload-hint')).toContain(
      'Host load ratio 2.50',
    );
    expect(dialog!.getAttribute('data-overload-hint-source')).toBe('poll');

    const activeLiveRegion = document.querySelector(
      '[data-web-shell-overload-status]',
    );
    expect(activeLiveRegion).toBe(idleLiveRegion);
    expect(activeLiveRegion!.textContent).toBe(
      'System overloaded — new tasks paused',
    );
    expect(activeLiveRegion!.closest('[aria-hidden="true"]')).toBeNull();

    // Update BOTH volatile poll numbers and reason mid-pause: live region text stays identical.
    overloadPauseStub.loadAdmission = {
      enabled: true,
      overloaded: true,
      reason: 'event_loop_lag',
      loadRatio: 3.17,
      eventLoopLagP99Ms: 1412,
      sampledAtMs: 6_000,
    };
    const keyAfterInspect = Number(
      dialog!.getAttribute('data-tab-request-key'),
    );
    expect(keyAfterInspect).toBeGreaterThan(0);

    // Opening Daemon Status through the ordinary menu resets to overview.
    const statusButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-daemon-status"]',
    );
    act(() => {
      statusButton!.click();
    });
    await flush();

    expect(activeLiveRegion!.textContent).toBe(
      'System overloaded — new tasks paused',
    );
    expect(dialog!.getAttribute('data-initial-tab')).toBe('overview');
    expect(Number(dialog!.getAttribute('data-tab-request-key'))).toBe(
      keyAfterInspect + 1,
    );

    // R3-7b: refusal-only pause (`pollOverloaded=false`, `paused=true`, refusalMessage set)
    // clears the live region text (keeping the node mounted) since pushToast already announces.
    overloadPauseStub.pollOverloaded = false;
    overloadPauseStub.loadAdmission = {
      enabled: true,
      overloaded: false,
      reason: null,
      loadRatio: 0.4,
      eventLoopLagP99Ms: 18,
      sampledAtMs: 12_000,
    };
    overloadPauseStub.paused = true;
    overloadPauseStub.refusalMessage = 'System overloaded (cpu_load)';
    act(() => {
      statusButton!.click();
    });
    await flush();
    expect(document.querySelector('[data-web-shell-overload-status]')).toBe(
      idleLiveRegion,
    );
    expect(idleLiveRegion!.textContent).toBe('');
  });

  it('shows mobile hamburger alert dot for disk/overload alerts when drawer is closed, opens overview diagnostics on disk inspect, and announces disk onset', async () => {
    const GIB = 1024 ** 3;
    overloadPauseStub.diskSpace = {
      enabled: true,
      level: 'warning',
      sampledAtMs: 1_700_000_000_000,
      mounts: [
        {
          deviceKey: 'dev:1',
          probePath: '/home/dev',
          paths: ['/home/dev/.qwen'],
          roles: ['qwen_home'],
          level: 'warning',
          reason: 'bytes',
          freeBytes: 2 * GIB,
          totalBytes: 100 * GIB,
          freeRatio: 0.02,
          freeInodes: null,
          totalInodes: null,
          freeInodeRatio: null,
          warnEnterBytes: 5 * GIB,
          warnExitBytes: 6 * GIB,
          critEnterBytes: 1 * GIB,
          critExitBytes: 1.5 * GIB,
          warnEnterInodes: null,
          warnExitInodes: null,
          critEnterInodes: null,
          critExitInodes: null,
        },
      ],
    };

    const { container, rerender } = renderApp();
    await flush();

    // Live region announces warning onset without volatile byte figures.
    const liveRegion = document.querySelector(
      '[data-web-shell-overload-status]',
    );
    expect(liveRegion?.textContent).toBe('Daemon disk space is running low.');

    // Mobile hamburger button shows warning badge when drawer is closed.
    const badge = () =>
      container.querySelector('[data-web-shell-mobile-alert-badge]');
    expect(badge()?.getAttribute('data-web-shell-mobile-alert-badge')).toBe(
      'warning',
    );
    const hamburger = badge()!.closest('button')!;
    expect(hamburger.getAttribute('aria-label')).toContain('Low disk space');

    // Escalating to critical flips badge to error and updates live announcement.
    overloadPauseStub.diskSpace = {
      ...overloadPauseStub.diskSpace,
      level: 'critical',
    };
    rerender();
    await flush();
    expect(badge()?.getAttribute('data-web-shell-mobile-alert-badge')).toBe(
      'error',
    );
    expect(liveRegion?.textContent).toBe(
      'Daemon disk space is critically low.',
    );

    // Opening mobile drawer hides the corner badge because the sidebar strip is visible.
    act(() => {
      hamburger.click();
    });
    await flush();
    expect(badge()).toBeNull();

    // Clicking inspect-disk-space opens DaemonStatusDialog on overview.
    const inspectDisk = container.querySelector<HTMLButtonElement>(
      '[data-testid="inspect-disk-space"]',
    );
    expect(inspectDisk?.getAttribute('data-disk-level')).toBe('critical');
    act(() => {
      inspectDisk!.click();
    });
    await flush();
    const dialog = container.querySelector(
      '[data-testid="daemon-status-dialog"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('data-initial-tab')).toBe('overview');
  });
});

describe('App workspace artifact library wiring (R2-1 & R2-4)', () => {
  it('gates the sidebar Artifacts entry on workspace_artifact_library, mounts the full page, and reconciles /artifacts when capability is absent (R2-4)', async () => {
    const { container, rerender, unmount } = renderApp();
    await flush();
    const openBtn = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="open-artifacts-library"]',
      )!;
    expect(openBtn().dataset.hasArtifactsLibrary).toBe('false');
    expect(
      container.querySelector('[data-testid="artifacts-library-page"]'),
    ).toBeNull();

    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['workspace_artifact_library'],
    };
    rerender();
    await flush();
    expect(openBtn().dataset.hasArtifactsLibrary).toBe('true');

    await act(async () => {
      openBtn().click();
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="artifacts-library-page"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-active-page'),
    ).toBe('artifacts');

    // Dropping the capability returns the shell to chat
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [],
    };
    rerender();
    await flush();
    expect(
      container.querySelector('[data-testid="artifacts-library-page"]'),
    ).toBeNull();
    unmount();

    // URL navigation: initial /artifacts without capability reconciles back to chat
    window.history.replaceState(null, '', '/artifacts');
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: [],
    };
    const navOff = renderApp({}, undefined, false, true);
    await flush();
    expect(
      navOff.container.querySelector('[data-testid="artifacts-library-page"]'),
    ).toBeNull();
    expect(window.location.pathname).not.toBe('/artifacts');
    navOff.unmount();

    // URL navigation: initial /artifacts WITH capability mounts the page and preserves /artifacts
    window.history.replaceState(null, '', '/artifacts');
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['workspace_artifact_library'],
    };
    const navOn = renderApp({}, undefined, false, true);
    await flush();
    expect(
      navOn.container.querySelector('[data-testid="artifacts-library-page"]'),
    ).not.toBeNull();
    expect(window.location.pathname).toBe('/artifacts');
    navOn.unmount();
    window.history.replaceState(null, '', '/');
  });

  it('opens the jumped artifact tab after archived unarchive and right-panel restore settle, and cancels if user switches sessions mid-load (R2-1)', async () => {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['session_artifacts', 'workspace_artifact_library'],
    };
    let resolveUnarchive!: () => void;
    mockWorkspaceActions.unarchiveSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveUnarchive = resolve;
        }),
    );
    const targetArtifact = {
      id: 'art-snap-1',
      title: 'Archived Snapshot',
      kind: 'web_page' as const,
      storage: 'published' as const,
      managedId: 'preview-1',
      metadata: { artifactType: 'web_preview_snapshot' },
      status: 'available' as const,
      source: 'tool' as const,
      retention: 'restorable' as const,
      clientRetained: false,
      createdAt: '2026-11-21T08:00:00.000Z',
      updatedAt: '2026-11-21T09:00:00.000Z',
    };
    mockSessionActions.loadArtifacts.mockResolvedValue({
      artifacts: [targetArtifact],
    });
    mockSessionActions.loadSession.mockImplementationOnce(async () => {
      mockConnection.sessionId = 'sess-arch-target';
      mockConnection.status = 'connected';
      mockConnection.loadingTranscript = false;
    });

    const onToast = vi.fn();
    const { container, rerender } = renderApp({ onToast });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-artifacts-library"]',
        )!
        .click();
      await Promise.resolve();
    });
    await flush();

    // Trigger jump to archived session's snapshot artifact
    await act(async () => {
      testState.latestArtifactLibraryProps?.onJumpToSessionArtifact?.(
        'sess-arch-target',
        'art-snap-1',
        'archived',
      );
      await Promise.resolve();
    });
    expect(mockWorkspaceActions.unarchiveSession).toHaveBeenCalledWith(
      'sess-arch-target',
    );
    // Unarchive resolves -> loadSession switches to sess-arch-target -> panel restore commits -> artifact tab opens
    await act(async () => {
      resolveUnarchive();
      await Promise.resolve();
    });
    rerender();
    await flush();
    rerender();
    await flush();

    expect(
      testState.latestArtifactPanelProps?.tabs.some(
        (tab) => tab.artifactId === 'art-snap-1',
      ),
    ).toBe(true);

    // Cancel arm: start a second archived jump, switch sessions mid-unarchive -> never loads or opens its tab
    let resolveUnarchive2!: () => void;
    mockWorkspaceActions.unarchiveSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveUnarchive2 = resolve;
        }),
    );
    mockSessionActions.loadSession.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-artifacts-library"]',
        )!
        .click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      testState.latestArtifactLibraryProps?.onJumpToSessionArtifact?.(
        'sess-arch-canceled',
        'art-snap-canceled',
        'archived',
      );
      await Promise.resolve();
    });
    // User loads another session ('session-2') while unarchive is still in flight
    await act(async () => {
      mockSessionActions.loadSession.mockResolvedValueOnce(undefined);
      container
        .querySelector<HTMLButtonElement>('[data-testid="load-session"]')!
        .click();
      await Promise.resolve();
    });
    await act(async () => {
      resolveUnarchive2();
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.loadSession).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.loadSession).toHaveBeenCalledWith(
      'session-2',
      expect.any(Object),
    );
    expect(
      testState.latestArtifactPanelProps?.tabs.some(
        (tab) => tab.artifactId === 'art-snap-canceled',
      ),
    ).toBe(false);

    // R1-1: clicking New chat while unarchive is in flight also cancels the
    // archived-session jump (createNewSession bumps artifactLibraryJumpGenRef).
    let resolveUnarchiveNewChat!: () => void;
    mockWorkspaceActions.unarchiveSession.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveUnarchiveNewChat = resolve;
        }),
    );
    mockSessionActions.loadSession.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-artifacts-library"]',
        )!
        .click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      testState.latestArtifactLibraryProps?.onJumpToSessionArtifact?.(
        'sess-arch-newchat',
        'art-snap-newchat',
        'archived',
      );
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="new-session"]')!
        .click();
      await Promise.resolve();
    });
    await act(async () => {
      resolveUnarchiveNewChat();
      await Promise.resolve();
    });
    await flush();
    expect(mockSessionActions.loadSession).not.toHaveBeenCalledWith(
      'sess-arch-newchat',
      expect.anything(),
    );
    expect(
      testState.latestArtifactPanelProps?.tabs.some(
        (tab) => tab.artifactId === 'art-snap-newchat',
      ),
    ).toBe(false);

    // R1-2 (App-level): when the jump's own loadSession rejects, the dispatch
    // suppression keeps isCurrent() true so the error alert is surfaced rather
    // than silently swallowed.
    mockSessionActions.loadSession.mockRejectedValueOnce(
      new Error('session deleted mid-jump'),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-artifacts-library"]',
        )!
        .click();
      await Promise.resolve();
    });
    await flush();
    await act(async () => {
      testState.latestArtifactLibraryProps?.onJumpToSessionArtifact?.(
        'sess-load-reject',
        'art-snap-reject',
        'active',
      );
      await Promise.resolve();
    });
    await flush();
    expect(onToast).toHaveBeenCalledWith('error', 'session deleted mid-jump');
  });
});

describe('App main chat ChatSurface convergence (slice 2f.3)', () => {
  it('renders main chat through ChatSurface, routes AskUserQuestion submit and dismiss, and preserves single-report permission diagnostics', async () => {
    const onToast = vi.fn();
    testState.blocks = [
      makePendingPermissionBlock({
        requestId: 'ask-main-1',
        toolName: 'ask_user_question',
        rawInput: {
          questions: [{ question: 'Choose', options: [{ label: 'Alpha' }] }],
        },
        options: [
          {
            optionId: 'allow-once',
            label: 'Submit',
            raw: { kind: 'allow_once' },
          },
          {
            optionId: 'reject-once',
            label: 'Ignore',
            raw: { kind: 'reject_once' },
          },
        ],
      }),
    ];
    mockSessionActions.submitPermission.mockResolvedValue(true);
    const { container, rerender } = renderApp({ onToast });
    await flush();

    // Main chat renders through ChatSurface with the display:contents class.
    const surface = container.querySelector('[data-testid="chat-surface"]');
    expect(surface).not.toBeNull();
    expect(surface?.className).toContain('chatSurface');

    // AskUserQuestion submit routes through ChatSurface -> controller.respondQuestion.
    await act(async () => {
      const accepted = await testState.latestAskUserQuestionOnConfirm?.(
        'ask-main-1',
        'allow-once',
        { '0': 'Alpha' },
      );
      expect(accepted).toBe(true);
    });
    expect(mockSessionActions.submitPermission).toHaveBeenCalledWith(
      'ask-main-1',
      'allow-once',
      { '0': 'Alpha' },
    );

    // AskUserQuestion dismiss routes through controller.respondApproval.
    testState.blocks = [
      makePendingPermissionBlock({
        requestId: 'ask-main-2',
        toolName: 'ask_user_question',
        rawInput: {
          questions: [{ question: 'Choose', options: [{ label: 'Beta' }] }],
        },
        options: [
          {
            optionId: 'allow-once',
            label: 'Submit',
            raw: { kind: 'allow_once' },
          },
          {
            optionId: 'reject-once',
            label: 'Ignore',
            raw: { kind: 'reject_once' },
          },
        ],
      }),
    ];
    rerender();
    await flush();
    await act(async () => {
      const accepted = await testState.latestAskUserQuestionOnConfirm?.(
        'ask-main-2',
        'reject-once',
      );
      expect(accepted).toBe(true);
    });
    expect(mockSessionActions.submitPermission).toHaveBeenCalledWith(
      'ask-main-2',
      'reject-once',
    );

    // Failed ToolApproval preserves the original daemon error in a single toast
    // and re-arms via rejection; mode-lock surfaces localized mode.changePending.
    onToast.mockClear();
    mockConnection.currentMode = 'plan';
    mockConnection.planExecutionMode = 'yolo';
    testState.blocks = [makePlanPermissionBlock()];
    rerender();
    await flush();
    const transportErr = new Error('daemon says: plan conflict');
    mockSessionActions.respondToPermission.mockRejectedValueOnce(transportErr);
    await act(async () => {
      await expect(
        testState.latestToolApprovalOnConfirm?.('req-1', 'restore_previous'),
      ).rejects.toThrow('Approval was not accepted');
    });
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith('error', 'daemon says: plan conflict');

    onToast.mockClear();
    const modeDeferred = deferred<{
      mode: string;
      planExecutionMode: string;
    }>();
    mockSessionActions.setApprovalMode.mockReturnValueOnce(
      modeDeferred.promise,
    );
    await act(async () => {
      testState.latestChatEditorProps?.onSelectMode?.('yolo');
      await expect(
        testState.latestToolApprovalOnConfirm?.('req-1', 'restore_previous'),
      ).rejects.toThrow('Approval was not accepted');
    });
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'A mode change or plan confirmation is pending. Try again when it finishes.',
    );
    await act(async () => {
      modeDeferred.resolve({ mode: 'plan', planExecutionMode: 'yolo' });
    });
  });
});

describe('App mobile composer collapse', () => {
  function enableTouchComposer() {
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches: query === TOUCH_COMPOSER_QUERY || matchMedia(query).matches,
    }));
  }

  const seedMessage = {
    role: 'user' as const,
    content: 'seeded message',
  };

  function seedPopulatedMessages() {
    testState.messages = [seedMessage];
  }

  function composerWrapper(container: HTMLElement): HTMLElement {
    const composer = container.querySelector('[data-web-shell-composer]');
    expect(composer).not.toBeNull();
    return composer!.parentElement!;
  }

  it('omits onCollapseComposer on desktop, empty mobile sessions (with or without sessionId), and simple composerVariant', async () => {
    // Desktop (non-touch) populated session -> no collapse callback or FAB.
    seedPopulatedMessages();
    const desktop = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.onCollapseComposer).toBeUndefined();
    expect(
      desktop.container.querySelector(
        '[data-web-shell-collapsed-composer-fab]',
      ),
    ).toBeNull();
    desktop.unmount();

    // Touch empty session without sessionId -> no collapse callback.
    enableTouchComposer();
    testState.messages = [];
    mockConnection.sessionId = undefined;
    const emptyMobile = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.onCollapseComposer).toBeUndefined();
    emptyMobile.unmount();

    // Touch session WITH a sessionId but zero messages (F1) -> no collapse callback.
    mockConnection.sessionId = 'session-empty-with-id';
    testState.messages = [];
    const emptyWithIdMobile = renderApp();
    await flush();
    expect(testState.latestChatEditorProps?.onCollapseComposer).toBeUndefined();
    expect(
      emptyWithIdMobile.container.querySelector(
        '[data-web-shell-collapsed-composer-fab]',
      ),
    ).toBeNull();
    emptyWithIdMobile.unmount();

    // Touch populated session with composerVariant="simple" -> no collapse callback.
    mockConnection.sessionId = 'session-1';
    seedPopulatedMessages();
    const simpleMobile = renderApp({ composerVariant: 'simple' });
    await flush();
    expect(testState.latestChatEditorProps?.onCollapseComposer).toBeUndefined();
    simpleMobile.unmount();
  });

  it('collapses composer without unmounting, updates draft dot and bottom inset, and expands without focusing', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    const { container, rerender } = renderApp();
    await flush();

    const firstCollapseCallback =
      testState.latestChatEditorProps?.onCollapseComposer;
    expect(firstCollapseCallback).toBeDefined();
    rerender();
    await flush();
    expect(testState.latestChatEditorProps?.onCollapseComposer).toBe(
      firstCollapseCallback,
    );
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();

    // Collapse idle composer.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(composerWrapper(container).className).toContain('composerHidden');
    const expandButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-collapsed-composer-expand]',
    );
    expect(expandButton).not.toBeNull();
    expect(expandButton!.getAttribute('aria-label')).toBe('Show input');
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-draft-dot]'),
    ).toBeNull();
    const footer = expandButton!.closest('div[style]') as HTMLElement | null;
    expect(footer).not.toBeNull();
    expect(
      footer!.style.getPropertyValue('--web-shell-collapsed-composer-inset'),
    ).toBe('56px');
    expect(
      footer!.style.getPropertyValue('--web-shell-bottom-panel-inset'),
    ).toBe('56px');

    // Unsent draft text toggles the draft indicator dot and accessible label.
    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.('unsent prompt');
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-draft-dot]'),
    ).not.toBeNull();
    expect(expandButton!.getAttribute('aria-label')).toBe(
      'Show input (unsent draft)',
    );

    // Clearing whitespace-only text clears the dot; attachments re-enable it.
    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.('   ');
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-draft-dot]'),
    ).toBeNull();
    act(() => {
      testState.latestChatEditorProps?.onAttachmentsChange?.(true);
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-draft-dot]'),
    ).not.toBeNull();

    // Expanding restores the composer without pulling focus (no soft keyboard).
    editorFocus.mockClear();
    act(() => {
      expandButton!.click();
    });
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();
    expect(editorFocus).not.toHaveBeenCalled();
  });

  it('omits a Stop button while collapsed, shows a non-destructive running indicator on the expand FAB, and suspends during approvals', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    const { container, rerender } = renderApp();
    await flush();

    // Idle collapsed composer renders only the expand button without a stop
    // control or running indicator.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    const expandButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-collapsed-composer-expand]',
    );
    expect(expandButton).not.toBeNull();
    expect(expandButton!.getAttribute('aria-label')).toBe('Show input');
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-stop]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-collapsed-composer-running-indicator]',
      ),
    ).toBeNull();

    // sessionHasActivePrompt alone (with streamingState === 'idle') still
    // omits Stop and surfaces the running ring + accessible label on Expand.
    testState.sessionHasActivePrompt = true;
    rerender();
    await flush();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-stop]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-collapsed-composer-running-indicator]',
      ),
    ).not.toBeNull();
    expect(expandButton!.getAttribute('aria-label')).toBe(
      'Show input (response in progress)',
    );

    // Streaming ('responding') with an unsent draft shows both the running
    // ring and the draft dot, never renders Stop, and tapping Expand restores
    // the composer without cancelling the turn.
    testState.sessionHasActivePrompt = false;
    testState.streamingState = 'responding';
    rerender();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.('draft while busy');
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-stop]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-collapsed-composer-running-indicator]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-draft-dot]'),
    ).not.toBeNull();
    expect(expandButton!.getAttribute('aria-label')).toBe(
      'Show input (response in progress, unsent draft)',
    );

    mockSessionActions.cancel.mockClear();
    editorFocus.mockClear();
    act(() => {
      expandButton!.click();
    });
    expect(mockSessionActions.cancel).not.toHaveBeenCalled();
    expect(editorFocus).not.toHaveBeenCalled();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
    // Once expanded, cancelling via the in-composer control still works.
    act(() => {
      testState.latestChatEditorProps?.onCancel?.();
    });
    expect(mockSessionActions.cancel).toHaveBeenCalledOnce();

    // Re-collapse while running: pending approval temporarily hides the
    // floating trigger without erasing the collapsed preference; once the
    // approval clears, collapsed mode resumes with the running ring intact.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    testState.blocks = [
      {
        id: 'perm-1',
        kind: 'permission',
        requestId: 'req-collapse-1',
        status: 'pending',
        title: 'Run shell command',
        toolName: 'run_shell_command',
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    ];
    rerender();
    await flush();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();

    testState.blocks = [];
    rerender();
    await flush();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-stop]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-web-shell-collapsed-composer-running-indicator]',
      ),
    ).not.toBeNull();
    expect(composerWrapper(container).className).toContain('composerHidden');
  });

  it('auto-expands on session switch, clearing to zero messages, and rising-edge blocking alerts while still allowing re-collapse', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    const { container, rerender } = renderApp();
    await flush();

    // Collapse, then clear all messages on the same sessionId -> auto-expands
    // and removes Hide input while empty.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).not.toBeNull();
    testState.messages = [];
    rerender();
    await flush();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
    expect(testState.latestChatEditorProps?.onCollapseComposer).toBeUndefined();

    // Restore messages so the session is populated again -> stays expanded,
    // Hide input returns, and switching sessions auto-expands after collapsing.
    seedPopulatedMessages();
    rerender();
    await flush();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).not.toBeNull();

    mockConnection.sessionId = 'session-2';
    rerender();
    await flush();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );

    // Collapse again, then trigger runtimeStopped rising edge -> auto-expands.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).not.toBeNull();

    mockConnection.runtimeStopped = true;
    rerender();
    await flush();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );

    // User can still collapse again to read history while runtimeStopped stays true.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).not.toBeNull();
    expect(composerWrapper(container).className).toContain('composerHidden');

    // Queued prompts show the draft dot; editing a non-existent id stays
    // collapsed, while editing an existing queued prompt auto-expands.
    mockConnection.runtimeStopped = false;
    testState.queuedPrompts = [{ id: 1, text: 'queued follow-up' }];
    rerender();
    await flush();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-draft-dot]'),
    ).not.toBeNull();
    act(() => {
      const onEdit = testState.latestQueuedPromptDisplayProps?.onEdit as
        | ((id: number) => Promise<void>)
        | undefined;
      void onEdit?.(999);
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).not.toBeNull();
    act(() => {
      const onEdit = testState.latestQueuedPromptDisplayProps?.onEdit as
        | ((id: number) => Promise<void>)
        | undefined;
      void onEdit?.(1);
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
  });

  it('keeps expanded typing zero-rerender, syncs draft dot on collapse, and auto-expands on follow-up accept, skill use, and actionable recovery', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    const ComposerFooter = vi.fn(() => <div data-testid="custom-footer" />);
    const { container, rerender } = renderApp({
      renderFooter: ComposerFooter,
    });
    await flush();

    // Typing while expanded must not rerender App / footer.
    const rendersBeforeTyping = ComposerFooter.mock.calls.length;
    act(() => {
      testState.latestChatEditorProps?.onInputTextChange?.('typed while open');
    });
    await flush();
    expect(ComposerFooter).toHaveBeenCalledTimes(rendersBeforeTyping);

    // Collapsing immediately reads composerTextRef and shows the draft dot.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-draft-dot]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-web-shell-collapsed-composer-expand]')
        ?.getAttribute('aria-label'),
    ).toBe('Show input (unsent draft)');

    // Accepting a follow-up suggestion auto-expands the collapsed composer.
    expect(mockFollowup.latestOnAccept).toBeDefined();
    act(() => {
      mockFollowup.latestOnAccept?.('suggested follow-up');
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );

    // Opening Skills while collapsed and clicking Use skill closes the panel
    // and auto-expands the composer.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).not.toBeNull();
    act(() => {
      testState.latestChatEditorProps?.onSubmit('/skills');
    });
    await flush();
    const useSkillButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-use-skill"]',
    );
    expect(useSkillButton).not.toBeNull();
    act(() => {
      useSkillButton!.click();
    });
    await flush();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );

    // Rising edge of actionable session recovery auto-expands.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).not.toBeNull();
    mockConnection.context = {
      sessionId: 'session-1',
      state: {},
      recovery: {
        kind: 'degraded_history',
        canContinue: true,
      },
    } as typeof mockConnection.context;
    rerender();
    await flush();
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
  });

  it('auto-expands on cancelled-turn take-back, artifact file reference, agent mention, task-chip return, and pop queued prompt', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    testState.blocks = [
      { id: 'u0', kind: 'user', text: 'first' },
      { id: 'a0', kind: 'assistant', text: 'answer' },
    ];
    let settleSend: (result: { stopReason: string }) => void = () => {};
    mockSessionActions.sendPrompt.mockImplementation(
      (
        text: string,
        options?: {
          onAdmissionStarted?: () => void;
          onAdmitted?: (info: { promptId: string }) => void;
        },
      ) => {
        testState.blocks = [
          ...testState.blocks,
          { id: 'u1', kind: 'user', text, promptId: 'http-prompt-collapse' },
        ];
        options?.onAdmissionStarted?.();
        options?.onAdmitted?.({ promptId: 'http-prompt-collapse' });
        return new Promise((resolve) => {
          settleSend = resolve;
        });
      },
    );
    mockSessionActions.cancel.mockImplementation(async () => {
      settleSend({ stopReason: 'cancelled' });
      await Promise.resolve();
      testState.blocks = [
        ...testState.blocks,
        { id: 'c1', kind: 'prompt_cancelled' },
      ];
    });
    mockSessionActions.getRewindSnapshots.mockResolvedValue({ snapshots: [] });
    mockWorkspace.client.sessionTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      tasks: [
        {
          id: 'shell-1',
          kind: 'local_shell',
          label: 'npm run build',
          status: 'running',
          command: 'npm run build',
        },
      ],
    });

    const { container, rerender } = renderApp();
    await flush();

    // 1. Cancelling an empty turn while collapsed (e.g. via external/keyboard
    // cancel) expands the composer when takeBackCancelledPrompt restores text.
    testState.prompt = '';
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit('restore me');
      await Promise.resolve();
    });
    testState.streamingState = 'responding';
    rerender();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(composerWrapper(container).className).toContain('composerHidden');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await Promise.resolve();
    });
    testState.streamingState = 'idle';
    rerender();
    await act(async () => {
      for (const listener of testState.promptSettledListeners) {
        listener({
          sessionId: 'session-1',
          promptId: 'http-prompt-collapse',
          outcome: 'cancelled',
          originatorClientId: mockConnection.clientId,
        });
      }
    });
    await flush();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
    expect(testState.prompt).toBe('restore me');

    // 2. Referencing a file from ArtifactPanel while collapsed auto-expands.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(composerWrapper(container).className).toContain('composerHidden');
    expect(testState.latestArtifactPanelProps?.onReferenceFile).toBeDefined();
    act(() => {
      testState.latestArtifactPanelProps?.onReferenceFile?.('src/example.ts');
    });
    await flush();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
    expect(editorAddTags).toHaveBeenCalled();

    // 3. Mentioning an agent from AgentsManagerPage while collapsed auto-expands.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(composerWrapper(container).className).toContain('composerHidden');
    act(() => {
      testState.latestChatEditorProps?.onSubmit('/agents');
    });
    await flush();
    const mentionBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="mock-mention-agent"]',
    );
    expect(mentionBtn).not.toBeNull();
    act(() => {
      mentionBtn!.click();
    });
    await flush();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );

    // 4. Returning to input from ComposerTaskChips while collapsed auto-expands.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(composerWrapper(container).className).toContain('composerHidden');
    expect(testState.latestTaskChipsOnReturnToInput).not.toBeNull();
    act(() => {
      testState.latestTaskChipsOnReturnToInput?.('follow up on shell');
    });
    await flush();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );

    // 5. Popping the last queued prompt (ArrowUp / onPopQueuedMessages) stays
    // collapsed when nothing is popped, and auto-expands when an entry is popped.
    testState.queuedPrompts = [{ id: 7, text: 'queued tail' }];
    rerender();
    await flush();
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(composerWrapper(container).className).toContain('composerHidden');
    editLastQueuedPrompt.mockReturnValueOnce(false);
    act(() => {
      testState.latestChatEditorProps?.onPopQueuedMessages?.();
    });
    await flush();
    expect(composerWrapper(container).className).toContain('composerHidden');
    editLastQueuedPrompt.mockReturnValueOnce(true);
    act(() => {
      testState.latestChatEditorProps?.onPopQueuedMessages?.();
    });
    await flush();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
  });

  it('hides ComposerUsageStats while collapsed and avoids double 56px inset when a /btw card is active', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    mockWorkspace.client.sessionStats.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      sessionStartTimeMs: 1000,
      durationMs: 42000,
      promptCount: 2,
      models: {
        qwen: {
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 2000 },
          tokens: {
            prompt: 800,
            candidates: 400,
            total: 1200,
            cached: 400,
            thoughts: 0,
            tool: 0,
          },
        },
      },
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      sources: [],
    });
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-btw',
      label: 'npm run build',
      description: 'npm run build',
      status: 'running',
      startTime: 2,
      runtimeMs: 20,
      command: 'npm run build',
      cwd: '/tmp/project',
    };
    mockWorkspace.client.sessionTasks.mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      tasks: [shell],
    });

    const { container } = renderApp({
      header: { items: ['title', 'tokenUsage'] },
    });
    await flush();
    await vi.waitFor(() =>
      expect(
        container.querySelector('[data-web-shell-composer-usage]'),
      ).not.toBeNull(),
    );

    // Collapsing hides ComposerUsageStats and sets bottom inset to 56px.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    expect(
      container.querySelector('[data-web-shell-composer-usage]'),
    ).toBeNull();
    const footer = container
      .querySelector('[data-web-shell-collapsed-composer-expand]')!
      .closest('div[style]') as HTMLElement;
    expect(
      footer.style.getPropertyValue('--web-shell-collapsed-composer-inset'),
    ).toBe('56px');
    expect(
      footer.style.getPropertyValue('--web-shell-bottom-panel-inset'),
    ).toBe('56px');

    // Opening a /btw card while collapsed keeps the 56px collapsed inset on
    // .btwPanel and drops MessageList's bottom-panel-inset to 0px so the gap
    // is never applied twice.
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    expect(container.querySelector('[class*="btwPanel"]')).not.toBeNull();
    expect(
      footer.style.getPropertyValue('--web-shell-collapsed-composer-inset'),
    ).toBe('56px');
    expect(
      footer.style.getPropertyValue('--web-shell-bottom-panel-inset'),
    ).toBe('0px');

    // Expanding restores ComposerUsageStats.
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-collapsed-composer-expand]',
        )!
        .click();
    });
    await flush();
    await vi.waitFor(() =>
      expect(
        container.querySelector('[data-web-shell-composer-usage]'),
      ).not.toBeNull(),
    );
  });

  it('activates the multi-slot collapsed capsule, stacks /btw clearance, and auto-expands without focusing on collapsed dictation insert', async () => {
    enableTouchComposer();
    seedPopulatedMessages();
    const { container } = renderApp();
    await flush();

    // Collapse idle composer with neither voice nor live available -> single FAB.
    act(() => {
      testState.latestChatEditorProps?.onCollapseComposer?.();
    });
    await flush();
    const bar = container.querySelector(
      '[data-web-shell-collapsed-composer-fab]',
    )!;
    expect(bar.getAttribute('data-collapsed-multi-slot')).toBeNull();
    const liveSlot = container.querySelector(
      '[data-web-shell-collapsed-live-slot]',
    );
    const voiceSlot = container.querySelector(
      '[data-web-shell-collapsed-voice-slot]',
    );
    expect(liveSlot).not.toBeNull();
    expect(voiceSlot).not.toBeNull();
    expect(testState.latestChatEditorProps?.liveVoicePortalContainer).toBe(
      liveSlot,
    );
    expect(
      testState.latestChatEditorProps?.collapsedVoice?.livePortalVariant,
    ).toBe('collapsed');
    expect(
      testState.latestChatEditorProps?.collapsedVoice?.voicePortalContainer,
    ).toBe(voiceSlot);

    // Open a /btw card while solo Expand FAB is active -> no stacked multi-slot class yet.
    const shell: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'shell-stack-test',
      label: 'npm test',
      description: 'npm test',
      status: 'running',
      startTime: 1,
      runtimeMs: 10,
      command: 'npm test',
      cwd: '/tmp/project',
    };
    await act(async () => {
      testState.latestTaskChipsOnExplainTask?.(shell);
      await Promise.resolve();
    });
    await flush();
    const btwBefore = container.querySelector('[class*="btwPanel"]')!;
    expect(btwBefore.className).not.toContain('btwPanelCollapsedStacked');

    // Enabling voice + live switches the bar into multi-slot capsule mode and
    // marks /btw with the stacked narrow-viewport clearance class.
    act(() => {
      testState.latestChatEditorProps?.collapsedVoice?.onStateChange?.({
        voiceAvailable: true,
        voiceActive: true,
        liveAvailable: true,
        liveActive: true,
      });
    });
    await flush();
    expect(bar.getAttribute('data-collapsed-multi-slot')).toBe('true');
    expect(bar.getAttribute('data-collapsed-voice-active')).toBe('true');
    expect(bar.getAttribute('data-collapsed-live-active')).toBe('true');
    expect(bar.className).toContain('collapsedComposerBarCapsule');
    expect(bar.className).toContain('collapsedComposerBarVoiceActive');
    expect(bar.className).toContain('collapsedComposerBarLiveActive');
    const btwAfter = container.querySelector('[class*="btwPanel"]')!;
    expect(btwAfter.className).toContain('btwPanelCollapsedStacked');

    // Collapsed dictation completion expands the composer without pulling focus.
    editorFocus.mockClear();
    act(() => {
      testState.latestChatEditorProps?.collapsedVoice?.onTranscriptInserted?.();
    });
    await flush();
    expect(composerWrapper(container).className).not.toContain(
      'composerHidden',
    );
    expect(
      container.querySelector('[data-web-shell-collapsed-composer-fab]'),
    ).toBeNull();
    expect(
      testState.latestChatEditorProps?.liveVoicePortalContainer,
    ).toBeNull();
    expect(
      testState.latestChatEditorProps?.collapsedVoice?.voicePortalContainer,
    ).toBeNull();
    expect(
      testState.latestChatEditorProps?.collapsedVoice?.livePortalVariant,
    ).toBe('sidebar');
    expect(editorFocus).not.toHaveBeenCalled();
  });
});
