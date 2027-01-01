/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { describe, expect, it } from 'vitest';
import { hostAllowlist } from './auth.js';
import { createHostedHarnessContract } from './hosted-harness-contract.js';
import { HostedHarnessInstance } from './hosted-harness-instance.js';
import { createHostedHarnessLocalDispatch } from './hosted-harness-local-dispatch.js';

const BOOT_ID = '11111111-1111-4111-8111-111111111111';
const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('Hosted Harness in-process local dispatch', () => {
  it('dispatches JSON, binary, and 204 responses through Express middleware without binding a port', async () => {
    const app = express();
    app.use(hostAllowlist('127.0.0.1', () => 0));
    app.use(express.json());
    const contract = {
      ...createHostedHarnessContract(DIGEST, BOOT_ID, [], 'pod-a', true),
      instanceId: 'pod-a',
    };
    const instance = new HostedHarnessInstance(contract, () => ({
      attachedSessions: 0,
      activeTurns: 0,
      openingSessions: 0,
      pendingInputs: 0,
      heldResources: 0,
      pendingPublications: 0,
    }));
    app.use('/session', instance.track);
    app.post('/session/echo', (req, res) => {
      res
        .set('x-qwen-harness-boot-id', BOOT_ID)
        .status(201)
        .json({
          auth: req.get('authorization'),
          remoteAddress: req.socket.remoteAddress,
          body: req.body,
          tracked: instance.inFlightMutations,
        });
    });
    app.get('/binary', (_req, res) => {
      res.type('application/octet-stream').send(Buffer.alloc(256 * 1024, 0x5a));
    });
    app.delete('/empty', (_req, res) => {
      res.status(204).end();
    });

    const dispatch = createHostedHarnessLocalDispatch(app, {
      token: 'secret-token',
      host: () => '127.0.0.1:0',
    });

    const jsonReply = await dispatch({
      method: 'POST',
      path: '/session/echo',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'pull' }),
    });
    expect(jsonReply.status).toBe(201);
    expect(jsonReply.headers['x-qwen-harness-boot-id']).toBe(BOOT_ID);
    expect(JSON.parse(jsonReply.body.toString('utf8'))).toEqual({
      auth: 'Bearer secret-token',
      remoteAddress: '127.0.0.1',
      body: { hello: 'pull' },
      tracked: 1,
    });
    expect(instance.inFlightMutations).toBe(0);

    const binaryReply = await dispatch({ method: 'GET', path: '/binary' });
    expect(binaryReply.status).toBe(200);
    expect(binaryReply.body.length).toBe(256 * 1024);
    expect(binaryReply.body[0]).toBe(0x5a);
    expect(binaryReply.body[binaryReply.body.length - 1]).toBe(0x5a);

    const emptyReply = await dispatch({ method: 'DELETE', path: '/empty' });
    expect(emptyReply.status).toBe(204);
    expect(emptyReply.body.length).toBe(0);
  });

  it('rejects on AbortSignal cancellation and destroyed handler sockets', async () => {
    const app = express();
    let releaseSlow!: () => void;
    const slowHeld = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    app.get('/slow', async (_req, res) => {
      await slowHeld;
      res.status(200).end('late');
    });
    app.post('/drop', (req) => {
      req.socket.destroy();
    });

    const dispatch = createHostedHarnessLocalDispatch(app, {
      token: 'secret-token',
      host: () => '127.0.0.1:0',
    });

    const abort = new AbortController();
    const pending = dispatch({
      method: 'GET',
      path: '/slow',
      signal: abort.signal,
    });
    abort.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
    releaseSlow();

    await expect(
      dispatch({ method: 'POST', path: '/drop', body: '{}' }),
    ).rejects.toThrow();
  });
});
