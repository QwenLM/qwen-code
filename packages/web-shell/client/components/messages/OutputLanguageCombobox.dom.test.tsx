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
              [outputLanguageSetting('French')],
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

// The target stays explicit. Radix listens on document in the capture phase, so
// an Escape dispatched on the input reaches the popover layer as well, before
// the input's own handler. Dispatching on document isolates the layer: the
// input's React handler never runs.
function pressKey(
  target: HTMLElement | Document,
  key: string,
  init: { isComposing?: boolean; keyCode?: number } = {},
) {
  act(() => {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      isComposing: init.isComposing ?? false,
    });
    if (init.keyCode !== undefined) {
      Object.defineProperty(event, 'keyCode', { get: () => init.keyCode });
    }
    target.dispatchEvent(event);
  });
}

describe('OutputLanguageCombobox IME, Escape index, and shared option list', () => {
  it('ignores composing Enter/Escape so a half-composed CJK draft is neither committed nor discarded', () => {
    const onCommit = vi.fn();
    const { portalRoot, input } = mountCombo(onCommit);
    try {
      typeDraft(input, 'Chi');

      // IME candidate-confirm Enter arrives as key=Enter with isComposing.
      pressKey(input, 'Enter', { isComposing: true });
      expect(onCommit).not.toHaveBeenCalled();
      expect(input.value).toBe('Chi');
      expect(portalRoot.querySelector('[role="listbox"]')).toBeTruthy();

      // keyCode 229 is the legacy IME signal on engines that leave isComposing false.
      pressKey(input, 'Enter', { keyCode: 229 });
      expect(onCommit).not.toHaveBeenCalled();
      expect(input.value).toBe('Chi');

      // Composing Escape cancels the IME candidate, not the typed draft.
      pressKey(input, 'Escape', { isComposing: true });
      expect(input.value).toBe('Chi');
      expect(portalRoot.querySelector('[role="listbox"]')).toBeTruthy();

      // Positive control: a non-composing Enter still resolves the draft, and
      // resolves it to the canonical value — a call count alone would stay green
      // if the unique-prefix branch committed the raw fragment instead.
      pressKey(input, 'Enter');
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenLastCalledWith('Chinese');
    } finally {
      portalRoot.remove();
    }
  });

  it('resets the highlight on Escape so the next ArrowDown starts from the first row', () => {
    const onCommit = vi.fn();
    const { portalRoot, input } = mountCombo(onCommit);
    try {
      act(() => input.focus());
      // Walk down to a later row, then Escape (which does not blur the input).
      pressKey(input, 'ArrowDown');
      pressKey(input, 'ArrowDown');
      pressKey(input, 'ArrowDown');
      pressKey(input, 'Escape');
      expect(portalRoot.querySelector('[role="listbox"]')).toBeNull();

      // Reopen: with the index reset this lands on row 1 (English), not the
      // stale row 4 (Japanese) an unreset index would select.
      pressKey(input, 'ArrowDown');
      pressKey(input, 'Enter');
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith('English');
    } finally {
      portalRoot.remove();
    }
  });

  it('resets the highlight when Escape arrives through the popover layer, not the input', () => {
    // Escape pressed while focus sits inside the popover never reaches the input
    // handler, so only Radix's onEscapeKeyDown runs. Pin that path separately or a
    // reset in just one of the two branches would satisfy the input-only case.
    const onCommit = vi.fn();
    const { portalRoot, input } = mountCombo(onCommit);
    try {
      act(() => input.focus());
      pressKey(input, 'ArrowDown');
      pressKey(input, 'ArrowDown');
      pressKey(input, 'ArrowDown');
      pressKey(document, 'Escape');
      expect(portalRoot.querySelector('[role="listbox"]')).toBeNull();

      pressKey(input, 'ArrowDown');
      pressKey(input, 'Enter');
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith('English');
    } finally {
      portalRoot.remove();
    }
  });

  it('ignores a legacy keyCode-229 Escape on the popover layer while composing', () => {
    // Some engines report an IME keystroke as keyCode 229 with isComposing false.
    // The input handler already has a 229 arm; this pins the popover layer's own
    // arm, which is reached without ever passing through the input handler.
    // The draft deliberately differs from the saved value so a missing guard is
    // observable twice: the list would close and the draft would be discarded.
    const onCommit = vi.fn();
    const { portalRoot, input } = mountCombo(onCommit);
    try {
      typeDraft(input, 'Chi');
      expect(portalRoot.querySelector('[role="listbox"]')).toBeTruthy();

      pressKey(document, 'Escape', { isComposing: false, keyCode: 229 });

      expect(portalRoot.querySelector('[role="listbox"]')).toBeTruthy();
      expect(input.value).toBe('Chi');
      expect(onCommit).not.toHaveBeenCalled();

      // Positive control: an ordinary Escape on the same route still closes and
      // restores, so the guard is not simply disabling the layer handler.
      pressKey(document, 'Escape');
      expect(portalRoot.querySelector('[role="listbox"]')).toBeNull();
      expect(input.value).toBe('French');
    } finally {
      portalRoot.remove();
    }
  });

  it('resolves Enter through the same shared option list the listbox renders', () => {
    const onCommit = vi.fn();
    const { portalRoot, input } = mountCombo(onCommit);
    try {
      // A label-only draft must resolve to its canonical value: the resolver and
      // the listbox share one option list, so the labels they match on cannot
      // drift. The match predicates themselves stay separate and deliberately
      // different — the listbox filters with includes(), the resolver resolves
      // with === and startsWith().
      typeDraft(input, '日本語 (Japanese)');
      const rendered = Array.from(
        portalRoot.querySelectorAll<HTMLElement>('[role="option"]'),
      ).map((node) => node.textContent);
      expect(rendered).toContain('日本語 (Japanese)');
      pressKey(input, 'Enter');
      expect(onCommit).toHaveBeenCalledWith('Japanese');

      // A lowercased full value: the only draft that reaches the exact branch
      // through normalization, via its value comparison (the option's label is
      // 中文 (Chinese), which no casing of this draft equals). No single-guard
      // mutant depends on it — the unique-prefix fallback resolves it too, so
      // deleting this arm loses no single-guard kill; the pinned
      // prefix-normalization mutants are red by the IME case above and `engl`
      // below. It is the only witness of the across-both-branches value-only
      // scope probe, so deleting it costs that probe its kill; kept both as
      // input-shape coverage and as that probe's witness.
      typeDraft(input, 'chinese');
      pressKey(input, 'Enter');
      expect(onCommit).toHaveBeenLastCalledWith('Chinese');

      // A label prefix matches no value and no whole label, so it can only
      // resolve through the unique-prefix branch's label comparison.
      typeDraft(input, '日本');
      pressKey(input, 'Enter');
      expect(onCommit).toHaveBeenLastCalledWith('Japanese');

      // For this draft alone, a casing-differing prefix is a pair-only witness
      // for the unique-prefix branch's normalization: dropping toLowerCase()
      // from both comparisons reds it, while either single side leaves this
      // draft matching because the English option's value and label are the
      // same text. Within the single-operand family the suite is not pair-only:
      // the IME case's `Chi` draft independently pins the value side there (a
      // value-only drop reds that case), and dropping both reds two cases; the
      // symmetric family is pair-only (either side alone survives). The target
      // differs from every earlier commit so dedup cannot answer for it.
      typeDraft(input, 'engl');
      pressKey(input, 'Enter');
      expect(onCommit).toHaveBeenLastCalledWith('English');
    } finally {
      portalRoot.remove();
    }
  });
});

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
