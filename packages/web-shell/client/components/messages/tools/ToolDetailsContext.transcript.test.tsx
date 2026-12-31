/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

vi.stubEnv('MODE', 'transcript');
const { ToolDetailsActionContext, useCollapsedTurnRef } = await import(
  './ToolDetailsContext'
);
vi.unstubAllEnvs();

it('omits collapse focus registration even with a drawer scope in transcript mode', () => {
  const root = createRoot(document.createElement('div'));
  try {
    const collapsedTurns = new Map<string, HTMLElement>();
    function Row() {
      return <div ref={useCollapsedTurnRef('turn')} />;
    }
    act(() =>
      root.render(
        <ToolDetailsActionContext.Provider
          value={{ owner: 'session', collapsedTurns, Action: () => null }}
        >
          <Row />
        </ToolDetailsActionContext.Provider>,
      ),
    );
    expect(collapsedTurns.size).toBe(0);
  } finally {
    act(() => root.unmount());
  }
});
