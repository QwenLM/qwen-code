/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import {
  onMcpEventAttendance,
  recordMcpEventAttendance,
} from './attendance.js';

function mockConfig() {
  const getSessionId = vi.fn().mockReturnValue('session-1');
  return { getSessionId, mcpEvents: true } as unknown as Config;
}

describe('MCP event attendance', () => {
  it('counts an accepted event once and resumes for any new event in a batch', () => {
    const config = mockConfig();
    const attended = vi.fn();
    onMcpEventAttendance(config, attended);

    recordMcpEventAttendance(config, ['first']);
    recordMcpEventAttendance(config, ['first']);
    expect(attended).toHaveBeenCalledTimes(1);

    recordMcpEventAttendance(config, ['first', 'second']);
    recordMcpEventAttendance(config, ['second', 'first']);
    expect(attended).toHaveBeenCalledTimes(2);

    recordMcpEventAttendance(config);
    expect(attended).toHaveBeenCalledTimes(3);
  });

  it('remembers input accepted before subscription and starts fresh for a new session', () => {
    const config = mockConfig();
    const attended = vi.fn();
    recordMcpEventAttendance(config, ['message']);
    onMcpEventAttendance(config, attended);

    recordMcpEventAttendance(config, ['message']);
    expect(attended).not.toHaveBeenCalled();

    const other = mockConfig();
    onMcpEventAttendance(other, attended);
    recordMcpEventAttendance(other, ['message']);
    expect(attended).toHaveBeenCalledTimes(1);

    vi.mocked(config.getSessionId).mockReturnValue('session-2');
    recordMcpEventAttendance(config, ['message']);
    expect(attended).toHaveBeenCalledTimes(2);
  });
});
