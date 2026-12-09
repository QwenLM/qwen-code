/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({ spawn: spawnMock }));
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => ({ debug: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));

import { runNodeHelper } from './native-clipboard.js';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  kill = vi.fn();
}

describe('runNodeHelper stdin failures', () => {
  it('kills the helper and resolves null when writing its stdin fails', async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);

    const result = runNodeHelper('script', 'input', '/fake/addon');

    child.stdin.emit('error', new Error('EPIPE'));

    await expect(result).resolves.toMatchObject({ code: null });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
