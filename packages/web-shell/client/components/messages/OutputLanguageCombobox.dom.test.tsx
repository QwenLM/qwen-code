// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SettingsMessage } from './SettingsMessage';
import {
  cleanupMounted,
  makeState,
  mounted,
  outputLanguageSetting,
} from '../../test/settingsMessageHarness';

// The Daemon category renders LocalControlSettingsCard, which reads the
// workspace connection from context; stub it so the category can be rendered
// without a DaemonWorkspaceProvider.
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:8080/',
      token: 'test-token',
    }),
  };
});

vi.mock('../../browser-turn-notifications', () => ({
  useBrowserNotificationSettings: () => undefined,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanupMounted());

describe('OutputLanguageCombobox portal, touch, and rejection semantics', () => {
  it('portals OutputLanguageCombobox into WebShellPortalRoot, handles deferred touch blur/click release, and rolls back rejected commits', async () => {
    const portalRoot = document.createElement('div');
    portalRoot.setAttribute('data-testid', 'portal-root');
    document.body.appendChild(portalRoot);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const onOutputLanguageChange = vi.fn();

    try {
      const renderCombo = (commitFn: (next: string) => unknown) =>
        act(() => {
          root.render(
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <I18nProvider language="en">
                <SettingsMessage
                  settingsState={makeState(
                    [outputLanguageSetting('French')],
                    vi.fn(),
                  )}
                  onLanguageChange={vi.fn()}
                  onOutputLanguageChange={commitFn}
                  onSubDialog={vi.fn()}
                  onThemeChange={vi.fn()}
                  chatWidthMode="1000"
                  onChatWidthModeChange={vi.fn()}
                  initialScope="user"
                />
              </I18nProvider>
            </WebShellPortalRootContext.Provider>,
          );
        });

      renderCombo(onOutputLanguageChange);

      const input = container.querySelector<HTMLInputElement>(
        'input[name="general.outputLanguage"]',
      );
      expect(input).toBeTruthy();

      act(() => {
        input!.focus();
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, 'Chi');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });

      const listbox = portalRoot.querySelector<HTMLElement>('[role="listbox"]');
      expect(listbox).toBeTruthy();
      expect(container.querySelector('[role="listbox"]')).toBeNull();

      const chineseOption = Array.from(
        listbox!.querySelectorAll<HTMLElement>('[role="option"]'),
      ).find((node) => node.textContent === '中文 (Chinese)');
      expect(chineseOption).toBeTruthy();

      // Gap test: pointerdown -> pointerup -> late focusout BEFORE click in the
      // same tick. Deferred setTimeout(0) release must still suppress the blur
      // so a synchronous reset mutant fails here.
      await act(async () => {
        listbox!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        window.dispatchEvent(new Event('pointerup'));
        input!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await Promise.resolve();
      });
      expect(portalRoot.querySelector('[role="listbox"]')).toBeTruthy();
      expect(onOutputLanguageChange).not.toHaveBeenCalled();

      await act(async () => {
        chineseOption!.click();
        await Promise.resolve();
      });

      expect(onOutputLanguageChange).toHaveBeenCalledTimes(1);
      expect(onOutputLanguageChange).toHaveBeenCalledWith('Chinese');
      expect(input?.value).toBe('Chinese');

      // Rejection rollback: returning false restores the saved value ("French").
      const rejectingCommit = vi.fn().mockResolvedValue(false);
      renderCombo(rejectingCommit);
      act(() => {
        input!.focus();
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, 'German');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const lbAfter =
        portalRoot.querySelector<HTMLElement>('[role="listbox"]')!;
      // Post-macrotask blur test: pointerdown -> pointerup -> wait macrotask
      // -> focusout commits the draft (kills a deleted setTimeout body mutant).
      await act(async () => {
        lbAfter.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        window.dispatchEvent(new Event('pointerup'));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      await act(async () => {
        input!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(rejectingCommit).toHaveBeenCalledWith('German');
      expect(input?.value).toBe('French');
    } finally {
      portalRoot.remove();
    }
  });
});
