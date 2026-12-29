/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ModStatus } from './mod-session.js';

const mocks = vi.hoisted(() => ({ session: vi.fn() }));
vi.mock('./interactive-mod-session.js', () => ({
  getInteractiveModSession: mocks.session,
}));

import { extensionModRows } from './extension-mod-rows.js';

const rows = (status?: ModStatus) => {
  mocks.session.mockReturnValue({ status: () => status });
  return extensionModRows({} as Config, 'example');
};

describe('extensionModRows', () => {
  it('has none for an extension without a loaded Mod', () => {
    expect(rows()).toEqual([]);
    mocks.session.mockReturnValue(undefined);
    expect(extensionModRows({} as Config, 'example')).toEqual([]);
    expect(extensionModRows(undefined, 'example')).toEqual([]);
  });

  it('is one row for a Mod that runs without trouble', () => {
    expect(rows({ skipped: [], hookFailures: 0 })).toEqual([
      { label: 'Mod:', text: 'running' },
    ]);
  });

  it('names the skipped events and the last failure, in one line each', () => {
    expect(
      rows({
        skipped: ['ui.key (unknown name)', 'ui.scroll'],
        hookFailures: 3,
        lastHookFailure: 'tool.call hook skipped:\n\u001b[31mError: boom',
      }),
    ).toEqual([
      { label: 'Mod:', text: 'running' },
      {
        label: 'Skipped:',
        text: 'hooks for ui.key (unknown name), ui.scroll',
      },
      {
        label: 'Failures:',
        text: '3 in this session, last: tool.call hook skipped: Error: boom',
        isProblem: true,
      },
    ]);
  });

  it('says only why a Mod does not run', () => {
    expect(
      rows({ problem: 'Error: BROKEN', skipped: ['ui.key'], hookFailures: 1 }),
    ).toEqual([
      { label: 'Mod:', text: 'not running: Error: BROKEN', isProblem: true },
    ]);
  });
});
