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
    await new Promise((resolve) => setImmediate(resolve));
    const controlResultCallback = child.send.mock.calls[0]![1]!;
    controlResultCallback(new Error('write EPIPE'));
    controlResultCallback(new Error('write EPIPE'));
    expect(onLog).toHaveBeenCalledTimes(1);
    expect(onLog).toHaveBeenCalledWith({
      stream: 'stderr',
      line: 'Channel worker IPC send failed: write EPIPE',
    });
    child.emit('message', { ...unregister, id: 'b' });
    Object.assign(child, { connected: false });
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.send).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    child.emit('error', new Error('write EPIPE'));
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit('error', new Error('write EPIPE'));
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit('exit', null, 'SIGTERM');
    await supervisor.stop();
  });
});
