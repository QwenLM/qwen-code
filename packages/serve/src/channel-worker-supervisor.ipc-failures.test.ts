/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  createChannelWorkerSupervisor,
  type ChannelWorkerChild,
} from './channel-worker-supervisor.js';

class IpcFailureTestChild extends EventEmitter implements ChannelWorkerChild {
  pid: number | undefined = 12345;
  killed = false;
  kill = vi.fn(() => {
    this.killed = true;
    return true;
  });
  send = vi.fn(
    (_message: unknown, _callback?: (err: Error | null) => void) => true,
  );
}

describe('createChannelWorkerSupervisor IPC failures', () => {
  it('handles IPC failures until the worker exits without killing it twice', async () => {
    const child = new IpcFailureTestChild();
    const onLog = vi.fn();
    const supervisor = createChannelWorkerSupervisor({
      cliEntryPath: '/repo/dist/index.js',
      daemonUrl: 'http://127.0.0.1:4170',
      daemonToken: 'secret-token',
      workspace: '/workspace',
      selection: { mode: 'all' },
      spawnWorker: () => child,
      onLog,
    });
    const started = supervisor.start();
    child.emit('message', { type: 'ready', channels: ['telegram'] });
    await started;
    const unregister = { type: 'channel_loop_mcp_unregister', sessionId: 's' };
    child.emit('message', { ...unregister, id: 'a' });
    child.emit('message', { ...unregister, id: 'b' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.send).toHaveBeenCalledTimes(2);
    child.send.mock.calls[0]![1]!(new Error('write EPIPE secret-token'));
    child.send.mock.calls[1]![1]!(new Error('write EPIPE secret-token'));
    expect(onLog).toHaveBeenCalledTimes(1);
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stderr',
      line: 'Channel worker IPC send failed: write EPIPE <redacted>',
    });
    Object.assign(child, { connected: false });
    child.emit('message', { ...unregister, id: 'c' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.send).toHaveBeenCalledTimes(2);
    expect(child.kill).not.toHaveBeenCalled();
    child.emit('error', new Error('write EPIPE'));
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit('error', new Error('write EPIPE'));
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit('exit', null, 'SIGTERM');
    await supervisor.stop();
  });
});
