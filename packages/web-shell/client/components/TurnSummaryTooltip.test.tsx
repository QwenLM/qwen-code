// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import * as realModule from './TurnSummaryTooltip';
import * as stubModule from './TurnSummaryTooltip.transcript-stub';

const CONFIG_PATH = resolve(import.meta.dirname, '../../vite.lib.config.ts');
const MODULE = './client/components/TurnSummaryTooltip.tsx';
const STUB = './client/components/TurnSummaryTooltip.transcript-stub.tsx';

function transcriptStubPairs(): string[][] {
  const source = readFileSync(CONFIG_PATH, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const body = source.slice(start, end);
  const pairs: string[][] = [];
  for (const match of body.matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

const roots: Root[] = [];

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
});

describe('TurnSummaryTooltip transcript stub contract', () => {
  it('mirrors every export of TurnSummaryTooltip and registers the TRANSCRIPT_STUBS alias', () => {
    expect(Object.keys(stubModule).sort()).toEqual(
      Object.keys(realModule).sort(),
    );
    const pairs = transcriptStubPairs();
    expect(pairs.filter(([from]) => from === MODULE)).toEqual([[MODULE, STUB]]);
  });

  it('disables rich tooltips and passes children straight through in the transcript stub', () => {
    let enabled: boolean | undefined;
    function Probe() {
      enabled = stubModule.useTurnTooltipEnabled();
      return (
        <stubModule.TurnSummaryTooltip
          executionDetailText="1 file read"
          metricsDetailText="3s · ↑1.0k ↓100"
          forceOpen
        >
          <span data-testid="stub-child">summary</span>
        </stubModule.TurnSummaryTooltip>
      );
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(
        <stubModule.TurnTooltipProvider>
          <Probe />
        </stubModule.TurnTooltipProvider>,
      );
    });

    expect(enabled).toBe(false);
    expect(host.querySelector('[data-testid="stub-child"]')?.textContent).toBe(
      'summary',
    );
    expect(document.querySelector('[data-turn-summary-tooltip]')).toBeNull();
  });
});
