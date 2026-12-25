/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { cleanup } from 'ink-testing-library';
import { renderWithProviders, withProviders } from '../../test-utils/render.js';
import { themeManager } from '../themes/theme-manager.js';
import { loadLowlight } from './lowlightLoader.js';
import { MarkdownDisplay } from './MarkdownDisplay.js';
import * as detection from '../themes/detect-terminal-theme.js';
import { QwenDark } from '../themes/qwen-dark.js';
import { QwenLight } from '../themes/qwen-light.js';
import { DiffRenderer } from '../components/messages/DiffRenderer.js';
import { PrepareLabel } from '../components/PrepareLabel.js';
import { getHeatmapColors } from '../components/stats-helpers.js';
import {
  ThinkMessage,
  UserMessage,
} from '../components/messages/ConversationMessages.js';

const codeBranch = vi.hoisted(() => ({ isolate: false }));
vi.mock('./pending-rendered-height.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./pending-rendered-height.js')>();
  return {
    ...actual,
    fitPendingSlice: (...args: Parameters<typeof actual.fitPendingSlice>) =>
      codeBranch.isolate
        ? { keptLines: args[0].length, renderedHeight: 0 }
        : actual.fitPendingSlice(...args),
  };
});

const originalTheme = themeManager.getActiveTheme().name;
// pnpm gives Ink its own Chalk instance; its color level controls painted boxes.
const requireFromInk = createRequire(
  createRequire(import.meta.url).resolve('ink'),
);
const chalk: { level: number } = (
  await import(pathToFileURL(requireFromInk.resolve('chalk')).href)
).default;
const originalLevel = chalk.level;

async function useTerminal(
  name: string,
  background: 'dark' | 'light' | undefined,
) {
  chalk.level = 3;
  themeManager.setActiveTheme(name);
  vi.spyOn(detection, 'detectTerminalThemeAsync').mockResolvedValue(background);
  await themeManager.initializeTerminalTheme(name);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  themeManager.setActiveTheme(originalTheme);
  chalk.level = originalLevel;
  codeBranch.isolate = false;
});

it.each([1, 3])(
  'PR17541 R1-11 paints the actual pending code branch at %i rows and after commit',
  async (height) => {
    await useTerminal('Qwen Dark', 'dark');
    // Isolate the code block's own budget from Markdown's earlier pre-slice.
    codeBranch.isolate = true;
    const tree = (isPending: boolean) => (
      <MarkdownDisplay
        text={
          '```text\nBRANCH_LINE_1\nBRANCH_LINE_2\nBRANCH_LINE_3\nBRANCH_LAST'
        }
        isPending={isPending}
        contentWidth={60}
        availableTerminalHeight={height}
      />
    );
    const view = renderWithProviders(tree(true));
    expect(view.lastFrame()).toContain('\x1b[48;2;28;28;28m');
    expect(view.lastFrame()).not.toContain('BRANCH_LAST');
    expect(view.lastFrame()).toContain(
      height === 1 ? 'code is being written' : 'BRANCH_LINE_1',
    );
    view.rerender(withProviders(tree(false)));
    expect(view.lastFrame()).toContain('\x1b[48;2;28;28;28m');
    expect(view.lastFrame()).toContain('BRANCH_LAST');
    view.unmount();
  },
);

it('paints the real public pending pre-slice and then the complete committed block', async () => {
  await useTerminal('Qwen Dark', 'dark');
  const text =
    '```text\n' +
    Array.from({ length: 30 }, (_, index) => `PUBLIC_LINE_${index}`).join('\n');
  const tree = (isPending: boolean) => (
    <MarkdownDisplay
      text={text}
      isPending={isPending}
      contentWidth={60}
      availableTerminalHeight={8}
    />
  );
  const view = renderWithProviders(tree(true));
  expect(view.lastFrame()).toContain('PUBLIC_LINE_0');
  expect(view.lastFrame()).not.toContain('PUBLIC_LINE_29');
  expect(view.lastFrame()).toContain('\x1b[48;2;28;28;28m');
  view.rerender(withProviders(tree(false)));
  expect(view.lastFrame()).toContain('PUBLIC_LINE_29');
  expect(view.lastFrame()).toContain('\x1b[48;2;28;28;28m');
  view.unmount();
});

it('PR17541 R1-11 paints the configured user-message surface', async () => {
  await useTerminal('Qwen Dark', 'dark');
  const view = renderWithProviders(<UserMessage text="SURFACE_USER_WITNESS" />);
  expect(view.lastFrame()).toContain('\x1b[48;2;36;36;36m');
  view.unmount();
});

it.each([
  ['/quit', 'dark'],
  ['Hello', undefined],
] as const)(
  'uses native colors for %s with Qwen Light and terminal background %s',
  async (text, background) => {
    await useTerminal('Qwen Light', background);
    const view = renderWithProviders(<UserMessage text={text} />);
    expect(view.lastFrame()).toContain(text);
    expect(view.lastFrame()).not.toContain('\x1b[48;2;236;236;240m');
    expect(view.lastFrame()).not.toContain('\x1b[38;2;52;52;60m');
    view.unmount();
  },
);

it.each([
  ['Qwen Light', 'dark', '52;52;60'],
  ['Qwen Dark', 'light', '225;225;225'],
  ['Qwen Light', undefined, '52;52;60'],
] as const)(
  'keeps pending and committed code readable with %s on %s',
  async (name, background, wrongFg) => {
    await useTerminal(name, background);
    const tree = (isPending: boolean) => (
      <MarkdownDisplay
        text={'```text\nPROMPT_LINE\n```'}
        isPending={isPending}
        contentWidth={60}
      />
    );
    const view = renderWithProviders(tree(true));
    for (const pending of [true, false]) {
      if (!pending) view.rerender(withProviders(tree(false)));
      expect(view.lastFrame()).toContain('PROMPT_LINE');
      expect(view.lastFrame()).not.toContain('\x1b[48;');
      expect(view.lastFrame()).not.toContain('\x1b[38;2;' + wrongFg + 'm');
    }
  },
);

it('uses the effective palette for thought labels, matches, stats and diff rows', async () => {
  await useTerminal('Qwen Light', 'dark');
  const view = renderWithProviders(
    <>
      <ThinkMessage
        text="hidden"
        durationMs={50}
        isPending={false}
        contentWidth={60}
      />
      <PrepareLabel
        label="match"
        userInput="match"
        textColor=""
        matchedIndex={0}
      />
      <DiffRenderer diffContent={'@@ -1 +1 @@\n-old\n+new'} contentWidth={60} />
    </>,
  );
  const { text, background, status } = QwenDark.semanticColors;
  const ansi = (layer: 38 | 48, hex: string) =>
    '\x1b[' + layer + ';2;' + Buffer.from(hex.slice(1), 'hex').join(';') + 'm';
  const frame = view.lastFrame();
  expect(frame).toContain(ansi(38, text.secondary) + '∴');
  expect(frame).toContain(
    ansi(48, text.accent) + ansi(38, background.primary) + 'match',
  );
  expect(frame).toContain(ansi(48, background.diff.added));
  expect(frame).toContain(ansi(48, background.diff.removed));
  expect(getHeatmapColors()[4]).toBe(status.success);
  await useTerminal('Qwen Dark', 'light');
  expect(getHeatmapColors()[4]).toBe(QwenLight.semanticColors.status.success);
});

it('does not reapply the base text color to shell variables after a timeout', async () => {
  await useTerminal('Qwen Light', undefined);
  await loadLowlight();
  const view = renderWithProviders(
    <MarkdownDisplay
      text={'```bash\necho $HOME\n```'}
      isPending={false}
      contentWidth={60}
    />,
  );
  expect(view.lastFrame()).toContain('echo\x1b[39m $HOME');
  expect(view.lastFrame()).not.toContain('\x1b[38;2;52;52;60m');
});
