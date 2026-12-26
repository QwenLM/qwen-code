// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AutofixPrWatchesState } from '../../hooks/useAutofixPrWatches';
import { useAutofixPrWorkspaceGate } from './use-autofix-pr-workspace-gate';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Watches = Pick<
  AutofixPrWatchesState,
  'loaded' | 'lists' | 'failedWorkspaceKeys' | 'workspaceErrors'
>;
type Gate = ReturnType<typeof useAutofixPrWorkspaceGate>;

const resolveKey = (cwd?: string) =>
  cwd === '/main' ? '' : cwd === '/other' ? 'other' : undefined;

const list = { available: true, watches: [] };

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

function renderGate(watches: Watches): Gate {
  let latest: Gate | null = null;
  function Harness({ value }: { value: Watches }) {
    latest = useAutofixPrWorkspaceGate(value, resolveKey);
    return null;
  }
  container ??= document.createElement('div');
  if (!root) {
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root!.render(<Harness value={watches} />);
  });
  return latest!;
}

describe('useAutofixPrWorkspaceGate', () => {
  it('requires a loaded list for the resolved workspace key', () => {
    const gate = renderGate({
      loaded: true,
      lists: new Map([['', list]]),
      failedWorkspaceKeys: new Set(),
      workspaceErrors: new Map(),
    });
    expect(gate.isReady('/main')).toBe(true);
    expect(gate.isReady('/other')).toBe(false);
    expect(gate.isReady('/unknown')).toBe(false);

    const unloaded = renderGate({
      loaded: false,
      lists: new Map([['', list]]),
      failedWorkspaceKeys: new Set(),
      workspaceErrors: new Map(),
    });
    expect(unloaded.isReady('/main')).toBe(false);
  });

  it('fails closed for a failed workspace while keeping healthy workspaces ready', () => {
    const gate = renderGate({
      loaded: true,
      lists: new Map([
        ['', list],
        ['other', list],
      ]),
      failedWorkspaceKeys: new Set(['']),
      workspaceErrors: new Map([['', 'reload failed']]),
    });
    expect(gate.isReady('/main')).toBe(false);
    expect(gate.errorForWorkspace('/main')).toBe('reload failed');
    expect(gate.isReady('/other')).toBe(true);
    expect(gate.errorForWorkspace('/other')).toBeNull();
    expect(gate.errorForWorkspace('/unknown')).toBeNull();

    const recovered = renderGate({
      loaded: true,
      lists: new Map([
        ['', list],
        ['other', list],
      ]),
      failedWorkspaceKeys: new Set(),
      workspaceErrors: new Map(),
    });
    expect(recovered.isReady('/main')).toBe(true);
    expect(recovered.errorForWorkspace('/main')).toBeNull();
  });
});
