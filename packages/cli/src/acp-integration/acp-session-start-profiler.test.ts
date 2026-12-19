/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAcpSessionRestoreProfiler } from './acp-session-start-profiler.js';

describe('acp-session-start-profiler summaryLabel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function finishSlowRestore(
    summaryLabel: string | undefined,
    onSlowSummary: (summary: string, totalMs: number) => void,
    span?: {
      setAttribute: (name: string, value: string | number | boolean) => void;
    },
  ): void {
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const profiler = createAcpSessionRestoreProfiler(span, {
      slowThresholdMs: 500,
      summaryLabel,
      onSlowSummary,
    });
    profiler.timeSync('settings_load', () => {
      now += 600;
    });
    profiler.finish();
  }

  it('composes the action tag directly into the slow-summary prefix', () => {
    const onSlowSummary = vi.fn();
    finishSlowRestore('load', onSlowSummary);
    expect(onSlowSummary).toHaveBeenCalledTimes(1);
    const [summary, totalMs] = onSlowSummary.mock.calls[0]!;
    expect(summary).toContain('[ACP] Slow session_restore[load] (');
    expect(summary).toContain('status=ok');
    expect(summary).toContain('settings_load=600.0ms');
    expect(summary).not.toContain('\n');
    expect(totalMs).toBe(600);
  });

  it('keeps the bare prefix when no summaryLabel is supplied', () => {
    const onSlowSummary = vi.fn();
    finishSlowRestore(undefined, onSlowSummary);
    const [summary] = onSlowSummary.mock.calls[0]!;
    expect(summary).toContain('[ACP] Slow session_restore (');
    expect(summary).not.toContain('session_restore[');
  });

  it('keeps telemetry attribute keys on the bare attributePrefix', () => {
    const attributes = new Map<string, string | number | boolean>();
    finishSlowRestore('resume', vi.fn(), {
      setAttribute: (name, value) => attributes.set(name, value),
    });
    expect(attributes.get('qwen-code.daemon.session_restore.total_ms')).toBe(
      600,
    );
    expect(
      attributes.get('qwen-code.daemon.session_restore.settings_load_ms'),
    ).toBe(600);
    for (const key of attributes.keys()) {
      expect(key).not.toContain('[');
    }
  });
});
