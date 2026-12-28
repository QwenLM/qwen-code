/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bridgeExecutionLifecycleToRegistry } from '../tasks/execution-bridge.js';
import { stopTask } from '../tasks/task-control.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import { getMonitorSocketDispatcher } from '../utils/fetch.js';
import { ExecutionLifecycleService } from './executionLifecycleService.js';
import {
  _resetQueueForTest,
  getCommandQueueSnapshot,
} from './messageQueueManager.js';
import { MonitorEventPipeline } from './monitorEventPipeline.js';
import { startMonitorSocket } from './monitorWebSocket.js';

function createWsAcceptKey(secKey: string | undefined): string {
  return createHash('sha1')
    .update((secKey ?? '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
}

describe('WebSocket Monitor', () => {
  beforeEach(() => {
    _resetQueueForTest();
    ExecutionLifecycleService.resetForTest();
  });

  afterEach(() => {
    _resetQueueForTest();
    ExecutionLifecycleService.resetForTest();
  });

  it('rejects private network targets before upgrading', async () => {
    await expect(
      getMonitorSocketDispatcher(new URL('ws://192.168.5.3/')),
    ).rejects.toThrow('private network');
  });

  it('delivers the HTTP rejection and abnormal close to the corresponding watch', async () => {
    const server = createServer((request, response) => {
      response.writeHead(Number(request.url!.slice(1))).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      await Promise.all(
        [403, 503].map(async (status) => {
          const events: string[] = [];
          await new Promise<void>((resolve, reject) => {
            void startMonitorSocket(
              {
                url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/${status}`,
              },
              'rejected handshake',
              { taskKind: 'monitor' },
              {
                onData: (line) => events.push(line),
                flush: () => {},
                onNotice: (line) => {
                  events.push(line);
                  if (line.includes('closed')) resolve();
                },
              },
              new AbortController().signal,
            ).catch(reject);
          });
          expect(events).toEqual([
            `[WebSocket upgrade rejected: HTTP ${status}]`,
            '[WebSocket closed: 1006]',
          ]);
        }),
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it.each([
    ['alpha', ['[WebSocket closed: 1000]\n']],
    [
      'other',
      [
        '[WebSocket error: Server sent an invalid subprotocol]',
        '[WebSocket closed: 1006]',
      ],
    ],
    [
      '',
      [
        '[WebSocket error: Server sent no subprotocol]',
        '[WebSocket closed: 1006]',
      ],
    ],
  ] as const)(
    'offers case-sensitive protocols in order and checks the selected value "%s"',
    async (selected, expected) => {
      const server = createServer();
      let offered: string | undefined;
      server.on('upgrade', (request, stream) => {
        offered = request.headers['sec-websocket-protocol'];
        const accept = createWsAcceptKey(request.headers['sec-websocket-key']);
        stream.write(
          [
            'HTTP/1.1 101 Switching Protocols',
            'Connection: Upgrade',
            'Upgrade: websocket',
            `Sec-WebSocket-Accept: ${accept}`,
            ...(selected ? [`Sec-WebSocket-Protocol: ${selected}`] : []),
            '',
            '',
          ].join('\r\n'),
        );
        stream.end(Buffer.from([0x88, 2, 3, 232]));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const events: string[] = [];
        await new Promise<void>((resolve, reject) => {
          void startMonitorSocket(
            {
              url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
              protocols: ['Alpha', 'alpha'],
            },
            'protocol negotiation',
            { taskKind: 'monitor' },
            {
              onData: (line) => {
                events.push(line);
                if (line.includes('closed')) resolve();
              },
              flush: () => {},
              onNotice: (line) => {
                events.push(line);
                if (line.includes('closed')) resolve();
              },
            },
            new AbortController().signal,
          ).catch(reject);
        });
        expect(offered).toBe('Alpha, alpha');
        expect(events).toEqual(expected);
      } finally {
        server.close();
      }
    },
  );

  it('batches final frame on normal close (1000), marks completed, and emits a single terminal notification', async () => {
    const server = createServer();
    server.on('upgrade', (request, stream) => {
      const accept = createWsAcceptKey(request.headers['sec-websocket-key']);
      stream.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Connection: Upgrade',
          'Upgrade: websocket',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          '',
        ].join('\r\n'),
      );
      const payload = Buffer.from('final-msg', 'utf8');
      stream.write(
        Buffer.concat([
          Buffer.from([0x81, payload.length]),
          payload,
          Buffer.from([0x88, 2, 0x03, 0xe8]),
        ]),
      );
      stream.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const registry = new TaskRegistry();
    const sessionId = 'ws-normal-close';
    const taskId = 's-normal';
    const dispose = bridgeExecutionLifecycleToRegistry(registry, { sessionId });
    try {
      const pipeline = new MonitorEventPipeline({
        emitEvent: () => {},
        emitHousekeeping: () => {},
        stopForOverload: () => {},
      });
      await startMonitorSocket(
        { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` },
        'normal close feed',
        {
          taskId,
          sessionId,
          taskKind: 'monitor',
          finishMonitor: (attachToStatus) => {
            if (!attachToStatus) {
              pipeline.dispose();
              return undefined;
            }
            let tail: string | undefined;
            pipeline.close((event) => {
              tail = event;
            });
            return tail;
          },
        },
        {
          onData: (chunk) => pipeline.onData(chunk),
          onNotice: () => {},
          flush: () => pipeline.flush(false),
        },
        new AbortController().signal,
      );

      await new Promise<void>((resolve) => {
        const check = () => {
          if (registry.getByPublicId(taskId)?.status === 'completed') {
            resolve();
            return;
          }
          setTimeout(check, 10);
        };
        check();
      });

      expect(registry.getByPublicId(taskId)?.status).toBe('completed');
      const queued = getCommandQueueSnapshot();
      expect(queued).toHaveLength(1);
      expect(queued[0]?.prompt).toContain('<status>completed</status>');
      expect(queued[0]?.prompt).toContain(
        '<summary>Monitor "normal close feed" stream ended</summary>',
      );
      expect(queued[0]?.prompt).toContain(
        '<event>final-msg\n[WebSocket closed: 1000]</event>',
      );
    } finally {
      dispose();
      server.close();
    }
  });

  it('streams text frames, reports binary frames as placeholders, and drops frames exceeding 1 MiB', async () => {
    const server = createServer();
    server.on('upgrade', (request, stream) => {
      const accept = createWsAcceptKey(request.headers['sec-websocket-key']);
      stream.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Connection: Upgrade',
          'Upgrade: websocket',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          '',
        ].join('\r\n'),
      );
      const textPayload = Buffer.from('hello', 'utf8');
      stream.write(
        Buffer.concat([Buffer.from([0x81, textPayload.length]), textPayload]),
      );
      stream.write(Buffer.from([0x82, 4, 1, 2, 3, 4]));
      const bigLen = 1_048_577;
      const header = Buffer.alloc(10);
      header[0] = 0x82;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(bigLen), 2);
      stream.write(header);
      stream.write(Buffer.alloc(bigLen));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const events: string[] = [];
      await new Promise<void>((resolve, reject) => {
        void startMonitorSocket(
          { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` },
          'frame handling',
          { taskKind: 'monitor' },
          {
            onData: (line) => events.push(line),
            flush: () => {},
            onNotice: (line) => {
              events.push(line);
              if (line.includes('Dropped')) resolve();
            },
          },
          new AbortController().signal,
        ).catch(reject);
      });
      expect(events).toEqual([
        'hello\n',
        '[binary frame, 4 bytes]\n',
        '[Dropped 1048577-byte frame (exceeds 1048576); closing]',
      ]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('detaches from the foreground signal after backgrounding and does not re-wake the model on stopTask', async () => {
    const server = createServer();
    const upgraded = once(server, 'upgrade');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const registry = new TaskRegistry();
    const sessionId = 'ws-session';
    const taskId = 'ws-handshake';
    const ownerAgentId = 'watcher';
    const dispose = bridgeExecutionLifecycleToRegistry(registry, { sessionId });
    const foregroundAbort = new AbortController();
    const events: string[] = [];
    try {
      const { pid } = await startMonitorSocket(
        { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` },
        'watch during handshake',
        { taskId, sessionId, ownerAgentId, taskKind: 'monitor' },
        {
          onData: (data) => events.push(data),
          flush: () => {},
          onNotice: (data) => events.push(data),
        },
        foregroundAbort.signal,
      );
      const [, socket] = await upgraded;
      socket.resume();
      const end = once(socket, 'end');
      try {
        // Aborting the foreground turn signal after backgrounding must NOT kill the monitor.
        foregroundAbort.abort();
        expect(registry.getByPublicId(taskId)?.status).toBe('running');
        expect(
          ExecutionLifecycleService.shellIdsForAgent(sessionId, ownerAgentId),
        ).toContain(pid);

        await expect(
          stopTask({ registry, taskId, sessionId, callerAgentId: 'other' }),
        ).rejects.toThrow('cannot stop');
        const stopped = await stopTask({
          registry,
          taskId,
          sessionId,
          callerAgentId: ownerAgentId,
        });
        expect(stopped.taskType).toBe('monitor_ws');
        await end;
        expect(registry.getByPublicId(taskId)?.status).toBe('killed');
        await expect(
          stopTask({
            registry,
            taskId,
            sessionId,
            callerAgentId: ownerAgentId,
          }),
        ).rejects.toThrow('No task found');
        // Manual stop must NOT emit a '[Monitor stopped]' model wakeup event.
        expect(events).toEqual([]);
        expect(getCommandQueueSnapshot()).toEqual([]);
      } finally {
        socket.destroy();
      }
    } finally {
      dispose();
      server.close();
    }
  });
});
