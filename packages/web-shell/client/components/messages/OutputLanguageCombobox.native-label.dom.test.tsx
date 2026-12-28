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

// The six-test resolver fixture has no draft that needs label case-folding, so
// the label-operand fold survives there. This fixture adds a shipped-style
// native-name label (Deutsch (German), as the production table carries) so a
// casing-differing label prefix pins that fold: de-folding the unique-prefix
// branch's label operand alone reds this case, while the value operand stays
// folded and cannot answer for it.
const NATIVE_LABEL_OPTIONS = [
  { value: 'German', label: 'Deutsch (German)' },
  { value: 'English', label: 'English' },
  { value: 'Chinese', label: '中文 (Chinese)' },
  { value: 'Japanese', label: '日本語 (Japanese)' },
];

function mountCombo(onCommit: (next: string) => unknown) {
  const portalRoot = document.createElement('div');
  document.body.appendChild(portalRoot);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">
          <SettingsMessage
            settingsState={makeState(
              [
                {
                  ...outputLanguageSetting('French'),
                  options: NATIVE_LABEL_OPTIONS,
                },
              ],
              vi.fn(),
            )}
            onLanguageChange={vi.fn()}
            onOutputLanguageChange={onCommit}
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
  const input = container.querySelector<HTMLInputElement>(
    'input[name="general.outputLanguage"]',
  )!;
  return { portalRoot, input };
}

function typeDraft(input: HTMLInputElement, value: string) {
  act(() => {
    input.focus();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function pressKey(target: HTMLElement | Document, key: string) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}

describe('OutputLanguageCombobox native-name label fold', () => {
  it('resolves a casing-differing native-label prefix through the label operand', () => {
    const onCommit = vi.fn();
    const { portalRoot, input } = mountCombo(onCommit);
    try {
      typeDraft(input, 'deu');
      const rendered = Array.from(
        portalRoot.querySelectorAll<HTMLElement>('[role="option"]'),
      ).map((node) => node.textContent);
      expect(rendered).toContain('Deutsch (German)');
      pressKey(input, 'Enter');
      expect(onCommit).toHaveBeenLastCalledWith('German');
    } finally {
      portalRoot.remove();
    }
  });
});
