/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ToolCallStatus, type HistoryItem } from '../types.js';
import { projectHistoryToStreamEvents } from './item-projection.js';
import {
  foldLiveEvent,
  snapshotCanonicalHistory,
  type LiveHistoryItem,
} from './live-session-model.js';
import { OpenTuiTranscriptView } from './transcript-view.js';

async function jsxRuntime() {
  return (await import('../../test-utils/opentui-catalog.js')).catalogRuntime();
}
vi.mock('@opentui/react/jsx-runtime', jsxRuntime);
vi.mock('@opentui/react/jsx-dev-runtime', jsxRuntime);
vi.mock(
  '@opentui/core',
  async () =>
    (await import('../../test-utils/opentui-catalog.js')).catalogNativeCore,
);
vi.mock('@opentui/react', () => {
  const renderer = { on: vi.fn(), off: vi.fn(), requestRender: vi.fn() };
  return { useRenderer: () => renderer };
});

it('fits read names to the current viewport without changing history', () => {
  const tools = ['a', 'b'].map((callId) => ({
    callId,
    name: 'ReadFile',
    description: `src/${callId}.ts`,
    args: { file_path: `src/${callId}.ts` },
    status: ToolCallStatus.Success,
    resultDisplay: '',
    confirmationDetails: undefined,
  }));
  const history: HistoryItem[] = [{ id: 48000, type: 'tool_group', tools }];
  const before = structuredClone(history);
  const items = projectHistoryToStreamEvents(history, {}).reduce<
    readonly LiveHistoryItem[]
  >(foldLiveEvent, []);
  const summary = 'Read 2 files · src/{a.ts, b.ts}';
  const transcript = (width: number) => (
    <OpenTuiTranscriptView items={items} availableWidth={width} />
  );
  const view = render(transcript(summary.length + 2));
  try {
    expect(view.container.textContent).toContain(summary);
    expect(snapshotCanonicalHistory(items)).toEqual(before);
    view.rerender(transcript(summary.length + 1));
    expect(view.container.textContent).toContain('Read 2 files');
    expect(view.container.textContent).not.toContain('a.ts');
    expect(snapshotCanonicalHistory(items)).toEqual(before);
    view.rerender(<OpenTuiTranscriptView items={items} thoughtsExpanded />);
    expect(view.container.textContent).toContain('src/a.ts');
    expect(view.container.textContent).toContain('src/b.ts');
    expect(snapshotCanonicalHistory(items)).toEqual(before);
  } finally {
    view.unmount();
  }
});
