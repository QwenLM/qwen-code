/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildHarnessTerminalUrl,
  harnessMissingInputs,
} from './harness-terminal-url';

describe('buildHarnessTerminalUrl', () => {
  it('resolves a bare origin and a trailing-slash origin to the same route', () => {
    const bare = buildHarnessTerminalUrl('http://h:1', 't1', '/ws');
    const slashed = buildHarnessTerminalUrl('http://h:1/', 't1', '/ws');
    expect(bare).toBe('ws://h:1/terminal?terminalId=t1&replay=1&cwd=%2Fws');
    expect(slashed).toBe(bare);
    expect(new URL(bare).pathname).toBe('/terminal');
  });

  it('upgrades https origins to wss', () => {
    expect(buildHarnessTerminalUrl('https://h:1/', 't1', '/ws')).toBe(
      'wss://h:1/terminal?terminalId=t1&replay=1&cwd=%2Fws',
    );
  });

  it('sends cwd verbatim as the workspace selector', () => {
    const url = new URL(buildHarnessTerminalUrl('http://h:1', 't1', '/a b'));
    expect(url.searchParams.get('cwd')).toBe('/a b');
    expect(url.searchParams.get('terminalId')).toBe('t1');
    expect(url.searchParams.get('replay')).toBe('1');
  });
});

describe('harnessMissingInputs', () => {
  it('reports each absent launch input', () => {
    expect(harnessMissingInputs('', '', '')).toEqual([
      'daemon',
      'ticket',
      'cwd',
    ]);
    expect(harnessMissingInputs('http://h:1', 'tok', '/ws')).toEqual([]);
    expect(harnessMissingInputs('http://h:1', '', '/ws')).toEqual(['ticket']);
  });
});
