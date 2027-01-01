// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import {
  TranscriptDocumentExpandedProvider,
  TranscriptRenderModeProvider,
} from '../../transcriptRenderMode';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { ToolGroup } = await import('./ToolGroup');
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const grep: ACPToolCall = {
  callId: 'grep',
  toolName: 'grep',
  status: 'completed',
  rawOutput: 'Found 1 match',
};
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllEnvs();
});

function render(
  tool: ACPToolCall,
  mode: 'interactive' | 'document' = 'interactive',
) {
  const host = document.createElement('div');
  root = createRoot(host);
  act(() =>
    root.render(
      <I18nProvider language="en">
        <TranscriptRenderModeProvider value={mode}>
          <TranscriptDocumentExpandedProvider value={false}>
            <ToolGroup tools={[tool]} />
          </TranscriptDocumentExpandedProvider>
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    ),
  );
  return host;
}

it('shows matches only while collapsed', () => {
  const button = render(grep).querySelector<HTMLButtonElement>(
    'button[aria-expanded]',
  )!;
  expect(button.textContent).toContain('· 1 match');
  act(() => button.click());
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(button.textContent).not.toContain('· 1 match');
});

it('keeps the elided machine path isolated and the range unique', () => {
  const path = `src/.../${'module/'.repeat(9)}file.ts`;
  const button = render({
    callId: 'read',
    toolName: 'read_file',
    status: 'completed',
    title: `ReadFile: ${path} (lines 11-14)`,
    args: {
      file_path: `src/${'module/'.repeat(13)}file.ts`,
      offset: 10,
      limit: 4,
    },
    rawOutput: 'sample',
  }).querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  for (const expanded of ['false', 'true']) {
    if (expanded === 'true') act(() => button.click());
    expect(button.getAttribute('aria-expanded')).toBe(expanded);
    expect(button.querySelector('bdi[dir="ltr"]')?.textContent).toBe(path);
    expect(button.textContent?.match(/L11–14/g)).toHaveLength(1);
    expect(button.textContent).not.toContain('(lines');
  }
});

it('omits result chips in documents', () => {
  expect(render(grep, 'document').textContent).not.toContain('· 1 match');
});

it('omits result chips in transcript builds', () => {
  vi.stubEnv('MODE', 'transcript');
  expect(render(grep).textContent).not.toContain('· 1 match');
});
