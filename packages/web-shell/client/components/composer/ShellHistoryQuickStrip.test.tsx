// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getTranslator } from '../../i18n';
import { selectShellHistoryQuickCommands } from '../../utils/shellHistoryQuick';
import { ZH } from '../../i18n-zh-cn';
import { ZH_TW } from '../../i18n-zh-tw';
import { RU_PART4 } from '../../i18n-ru-part4';
import { AR_INTERACTIVE_MESSAGES } from '../../i18n/ar-interactive';
import { ShellHistoryQuickStrip } from './ShellHistoryQuickStrip';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = getTranslator('en');
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function render(node: React.ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

describe('selectShellHistoryQuickCommands', () => {
  it('returns deduplicated commands newest-first and caps the list', () => {
    const items = [
      { text: 'ls' },
      { text: 'git status' },
      { text: 'ls' },
      { text: ' npm test ' },
      { text: 'cat a' },
      { text: 'cat b' },
      { text: 'cat c' },
    ];
    expect(selectShellHistoryQuickCommands(items)).toEqual([
      'cat c',
      'cat b',
      'cat a',
      'npm test',
      'ls',
    ]);
  });

  it('deduplicates entries that fall inside the five-item window', () => {
    expect(
      selectShellHistoryQuickCommands([
        { text: 'a' },
        { text: 'dup' },
        { text: 'b' },
        { text: 'dup' },
        { text: 'c' },
        { text: 'd' },
      ]),
    ).toEqual(['d', 'c', 'dup', 'b', 'a']);
  });

  it('ignores blank entries and respects a custom limit', () => {
    expect(
      selectShellHistoryQuickCommands(
        [{ text: 'one' }, { text: '   ' }, { text: 'two' }, { text: 'three' }],
        2,
      ),
    ).toEqual(['three', 'two']);
  });
});

describe('ShellHistoryQuickStrip', () => {
  it('renders nothing for an empty command list', () => {
    const container = render(
      <ShellHistoryQuickStrip commands={[]} onSelect={vi.fn()} t={t} />,
    );
    expect(container.textContent).toBe('');
  });

  it('renders recent commands and fills the clicked command', () => {
    const onSelect = vi.fn();
    const container = render(
      <ShellHistoryQuickStrip
        commands={['git status', 'npm test']}
        onSelect={onSelect}
        t={t}
      />,
    );

    const buttons = container.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-shell-history-quick-command]',
    );
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.textContent).toBe('!git status');
    expect(buttons[1]?.textContent).toBe('!npm test');
    expect(buttons[0]?.getAttribute('title')).toBe(
      'Click to fill into the input for editing',
    );
    expect(container.firstElementChild?.getAttribute('aria-label')).toBe(
      'Recent shell commands',
    );

    act(() => buttons[1]?.click());
    expect(onSelect).toHaveBeenCalledWith('npm test');
  });

  it('ships the new user-visible strings in every locale catalog', () => {
    const keys = [
      'queue.shellEdit',
      'queue.shellEditTip',
      'queue.shellDelete',
      'queue.shellDeleteTip',
      'shellHistory.quickLabel',
      'shellHistory.quickHint',
    ] as const;
    for (const key of keys) {
      expect(t(key)).not.toBe(key);
      expect(typeof ZH[key]).toBe('string');
      expect(typeof ZH_TW[key]).toBe('string');
      expect(typeof RU_PART4[key]).toBe('string');
      expect(typeof AR_INTERACTIVE_MESSAGES[key]).toBe('string');
    }
  });
});
