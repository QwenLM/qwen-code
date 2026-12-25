/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  voiceImportGate: undefined as Promise<void> | undefined,
  voiceImportError: undefined as Error | undefined,
  voiceCreateHandler: vi.fn(),
  skillsProviderCreate: vi.fn(),
  skillsImportError: undefined as Error | undefined,
  hostedMountGate: undefined as Promise<void> | undefined,
  hostedMountSubsystem: vi.fn(),
  extensionsRegister: vi.fn(),
  remoteServiceDispose: vi.fn(),
  remoteRegisterRoutes: vi.fn(),
}));

vi.mock('../voice/voice-ws.js', () => ({
  createVoiceWsConnectionHandler: (
    ...args: Parameters<
      typeof import('../voice/voice-ws.js').createVoiceWsConnectionHandler
    >
  ) => {
    if (mockState.voiceImportError) {
      throw mockState.voiceImportError;
    }
    return mockState.voiceCreateHandler(...args);
  },
}));

vi.mock('../workspace-skills-status.js', () => ({
  createWorkspaceSkillsStatusProvider: (...args: unknown[]) => {
    if (mockState.skillsImportError) {
      throw mockState.skillsImportError;
    }
    return mockState.skillsProviderCreate(...args);
  },
}));

vi.mock('../hosted-harness-mount.js', async () => {
  if (mockState.hostedMountGate) await mockState.hostedMountGate;
  return {
    mountHostedHarnessSubsystem: (...args: unknown[]) =>
      mockState.hostedMountSubsystem(...args),
  };
});

vi.mock('../routes/workspace-extensions.js', () => ({
  registerWorkspaceExtensionRoutes: (...args: unknown[]) =>
    mockState.extensionsRegister(...args),
}));

vi.mock('../remote-access.js', () => ({
  RemoteAccessService: class {
    options: unknown;
    constructor(options: unknown) {
      this.options = options;
    }
    dispose = mockState.remoteServiceDispose;
  },
}));

vi.mock('../routes/remote-access.js', () => ({
  registerRemoteAccessRoutes: (...args: unknown[]) =>
    mockState.remoteRegisterRoutes(...args),
}));

import {
  createLazyVoiceWsConnectionHandler,
  createLazyWorkspaceSkillsStatusProvider,
  mountHostedHarnessRoutes,
  mountLazyRemoteAccessRoutes,
  mountLazyRoutes,
  mountLazyWorkspaceExtensionRoutes,
} from './lazy-route.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;
  close = vi.fn((_code?: number, _reason?: string) => {
    this.readyState = this.CLOSED;
    this.emit('close');
  });
}

describe('lazy-route lifecycle and safety primitives', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.voiceImportGate = undefined;
    mockState.voiceImportError = undefined;
    mockState.skillsImportError = undefined;
    mockState.hostedMountGate = undefined;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('mountLazyRoutes', () => {
    it('skips non-matching requests synchronously, preserves middleware order, and preserves req.route/baseUrl/params', async () => {
      const app = express();
      const observedRoutes: Array<{
        routePath: string | undefined;
        baseUrl: string;
      }> = [];
      app.use((req, res, next) => {
        res.on('finish', () => {
          observedRoutes.push({
            routePath: (req.route as { path?: string } | undefined)?.path,
            baseUrl: req.baseUrl,
          });
        });
        next();
      });

      const register = vi.fn(async (router: express.Application) => {
        router.get('/lazy/:id', (req, res) => {
          router.locals['loadedByLazy'] = true;
          res.json({ id: req.params['id'], fromParent: req.app === app });
        });
      });

      mountLazyRoutes(app, {
        match: (req) => /^\/lazy(?:\/|$)/i.test(req.path),
        register,
      });

      app.get('/after', (_req, res) => {
        res.json({ ok: 'after' });
      });

      const nonMatch = await request(app).get('/after');
      expect(nonMatch.status).toBe(200);
      expect(nonMatch.body).toEqual({ ok: 'after' });
      expect(register).not.toHaveBeenCalled();

      const matched = await request(app).get('/lazy/item-42');
      expect(matched.status).toBe(200);
      expect(matched.body).toEqual({ id: 'item-42', fromParent: true });
      expect(app.locals['loadedByLazy']).toBe(true);
      expect(register).toHaveBeenCalledTimes(1);
      expect(observedRoutes[1]).toEqual({
        routePath: '/lazy/:id',
        baseUrl: '',
      });

      // Unmatched method/subpath under matched prefix falls through to 404.
      const miss = await request(app).post('/lazy/item-42');
      expect(miss.status).toBe(404);
      expect(register).toHaveBeenCalledTimes(1);
    });

    it('shares a single load across concurrent first requests', async () => {
      const app = express();
      const gate = deferred();
      const register = vi.fn(async (router: express.Application) => {
        await gate.promise;
        router.get('/once', (_req, res) => res.json({ ok: true }));
      });

      mountLazyRoutes(app, {
        match: (req) => req.path === '/once',
        register,
      });

      const r1 = request(app)
        .get('/once')
        .then((res) => res);
      const r2 = request(app)
        .get('/once')
        .then((res) => res);
      await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
      gate.resolve();
      const [res1, res2] = await Promise.all([r1, r2]);
      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      expect(register).toHaveBeenCalledTimes(1);
    });

    it('clears the cached promise after a rejected load so a subsequent request retries and succeeds', async () => {
      const app = express();
      let attempts = 0;
      const register = vi.fn(async (router: express.Application) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('transient import failure');
        }
        router.get('/retry', (_req, res) => res.json({ attempt: attempts }));
      });

      mountLazyRoutes(app, {
        match: (req) => req.path === '/retry',
        register,
      });
      app.use(
        (
          err: Error,
          _req: express.Request,
          res: express.Response,
          _next: express.NextFunction,
        ) => {
          res.status(500).json({ error: err.message });
        },
      );

      const first = await request(app).get('/retry');
      expect(first.status).toBe(500);
      expect(first.body.error).toBe('transient import failure');

      const second = await request(app).get('/retry');
      expect(second.status).toBe(200);
      expect(second.body).toEqual({ attempt: 2 });
      expect(register).toHaveBeenCalledTimes(2);
    });

    it('awaits an in-flight load during stop() and immediately tears down cleanup registered after stopSync()', async () => {
      // Case 1: stop() when never loaded is a no-op.
      const idleApp = express();
      const idleRegister = vi.fn(async () => vi.fn());
      const idleHandle = mountLazyRoutes(idleApp, {
        match: (req) => req.path === '/idle',
        register: idleRegister,
      });
      await idleHandle.stop();
      expect(idleRegister).not.toHaveBeenCalled();

      // Case 2: stop() races an in-flight register() -> waits and invokes cleanup.
      const raceApp = express();
      const gate = deferred();
      const cleanup = vi.fn();
      const raceHandle = mountLazyRoutes(raceApp, {
        match: (req) => req.path === '/race',
        register: async () => {
          await gate.promise;
          return cleanup;
        },
      });
      const loading = raceHandle.ensureLoaded();
      const stopping = raceHandle.stop();
      expect(cleanup).not.toHaveBeenCalled();
      gate.resolve();
      await Promise.all([loading, stopping]);
      expect(cleanup).toHaveBeenCalledTimes(1);

      // Case 3: stopSync() called while register() is still in flight -> runs cleanup upon completion.
      const syncApp = express();
      const syncGate = deferred();
      const syncCleanup = vi.fn();
      const syncHandle = mountLazyRoutes(syncApp, {
        match: (req) => req.path === '/sync-race',
        register: async () => {
          await syncGate.promise;
          return syncCleanup;
        },
      });
      const syncLoading = syncHandle.ensureLoaded();
      syncHandle.stopSync();
      expect(syncCleanup).not.toHaveBeenCalled();
      syncGate.resolve();
      await syncLoading;
      expect(syncCleanup).toHaveBeenCalledTimes(1);

      // Case 4 (R3-6): stopSync() after ensureLoaded() tears down the already-registered
      // cleanup synchronously once, stays idempotent on repeat calls, and swallows rejections.
      const loadedApp = express();
      const loadedCleanup = vi.fn(() =>
        Promise.reject(new Error('teardown failed')),
      );
      const loadedHandle = mountLazyRoutes(loadedApp, {
        match: (req) => req.path === '/loaded-sync',
        register: async () => loadedCleanup,
      });
      await loadedHandle.ensureLoaded();
      expect(() => loadedHandle.stopSync()).not.toThrow();
      expect(loadedCleanup).toHaveBeenCalledTimes(1);
      expect(() => loadedHandle.stopSync()).not.toThrow();
      expect(loadedCleanup).toHaveBeenCalledTimes(1);
      await new Promise((r) => setTimeout(r, 10));
    });

    it('shares async cleanup across concurrent stop()/stopSync(), propagates cleanup rejection, and skips registration after idle stop()', async () => {
      // 1) Concurrent stop() and stopSync()+stop() wait for async cleanup to finish.
      const sharedApp = express();
      const cleanupGate = deferred();
      const cleanup = vi.fn(() => cleanupGate.promise);
      const sharedHandle = mountLazyRoutes(sharedApp, {
        match: (req) => req.path === '/shared-stop',
        register: async () => cleanup,
      });
      await sharedHandle.ensureLoaded();
      let secondResolved = false;
      sharedHandle.stopSync();
      const stop1 = sharedHandle.stop();
      const stop2 = sharedHandle.stop().then(() => {
        secondResolved = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(secondResolved).toBe(false);
      cleanupGate.resolve();
      await Promise.all([stop1, stop2]);
      expect(secondResolved).toBe(true);

      // 2) Rejecting async cleanup during an in-flight stop() propagates to stop()
      //    and does not clear routerPromise for a second registration.
      const rejectApp = express();
      const registerGate = deferred();
      const failingRegister = vi.fn(async () => async () => {
        throw new Error('drain exploded');
      });
      const rejectHandle = mountLazyRoutes(rejectApp, {
        match: (req) => req.path === '/reject-cleanup',
        register: async () => {
          await registerGate.promise;
          return failingRegister();
        },
      });
      const inFlight = rejectHandle.ensureLoaded();
      const stopping = rejectHandle.stop();
      registerGate.resolve();
      await inFlight;
      await expect(stopping).rejects.toThrow('drain exploded');
      await rejectHandle.ensureLoaded();
      expect(failingRegister).toHaveBeenCalledTimes(1);

      // 3) An idle stop() prevents late ensureLoaded() or late matching HTTP from registering.
      const lateApp = express();
      const lateRegister = vi.fn(async (r: express.Application) => {
        r.get('/late', (_req, res) => res.json({ ok: true }));
      });
      const lateHandle = mountLazyRoutes(lateApp, {
        match: (req) => req.path === '/late',
        register: lateRegister,
      });
      await lateHandle.stop();
      await lateHandle.ensureLoaded();
      const lateRes = await request(lateApp).get('/late');
      expect(lateRes.status).toBe(404);
      expect(lateRegister).not.toHaveBeenCalled();
    });
  });

  describe('createLazyVoiceWsConnectionHandler (R1-3)', () => {
    it('buffers early frames emitted right after onConnection and replays them once loaded', async () => {
      const received: Array<{ payload: string; isBinary: boolean }> = [];
      const acquireVoiceLease = vi.fn();
      mockState.voiceCreateHandler.mockImplementation(
        () => (ws: FakeSocket) => {
          acquireVoiceLease();
          ws.on('message', (data: Buffer, isBinary: boolean) => {
            received.push({ payload: data.toString('utf8'), isBinary });
          });
        },
      );

      const onConnection = createLazyVoiceWsConnectionHandler('/ws', {
        acquireVoiceLease,
      } as never);
      const ws = new FakeSocket();
      onConnection(ws as never, {} as never);
      // Client sends start frame + audio chunk synchronously on ws.onopen before import resolves.
      ws.emit('message', Buffer.from('{"type":"start"}'), false);
      ws.emit('message', Buffer.from('pcm-chunk'), true);

      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(acquireVoiceLease).toHaveBeenCalledTimes(1);
      expect(received).toEqual([
        { payload: '{"type":"start"}', isBinary: false },
        { payload: 'pcm-chunk', isBinary: true },
      ]);
    });

    it('never attaches or acquires a voice lease if the socket closes during cold import', async () => {
      const acquireVoiceLease = vi.fn();
      mockState.voiceCreateHandler.mockImplementation(() => () => {
        acquireVoiceLease();
      });

      const onConnection = createLazyVoiceWsConnectionHandler('/ws', {
        acquireVoiceLease,
      } as never);
      const ws = new FakeSocket();
      onConnection(ws as never, {} as never);
      ws.emit('message', Buffer.from('{"type":"start"}'), false);
      // Close before the dynamic import microtask resolves.
      ws.close();

      await new Promise((r) => setTimeout(r, 20));
      expect(acquireVoiceLease).not.toHaveBeenCalled();
    });

    it('drops pre-attach frames when an error arrives without close (M5)', async () => {
      const acquireVoiceLease = vi.fn();
      mockState.voiceCreateHandler.mockImplementation(() => () => {
        acquireVoiceLease();
      });

      const onConnection = createLazyVoiceWsConnectionHandler('/ws', {
        acquireVoiceLease,
      } as never);
      const ws = new FakeSocket();
      onConnection(ws as never, {} as never);
      ws.emit('message', Buffer.from('{"type":"start"}'), false);
      ws.emit('error', new Error('provider reset without close'));

      await new Promise((r) => setTimeout(r, 20));
      expect(ws.close).not.toHaveBeenCalled();
      expect(acquireVoiceLease).not.toHaveBeenCalled();
    });

    it('forwards workspace cwd and handler options into the real voice handler factory', async () => {
      const acquireVoiceLease = vi.fn();
      const onConnection = createLazyVoiceWsConnectionHandler(
        '/wire-workspace',
        { acquireVoiceLease } as never,
      );
      onConnection(new FakeSocket() as never, {} as never);
      await vi.waitFor(() =>
        expect(mockState.voiceCreateHandler).toHaveBeenCalledTimes(1),
      );
      expect(mockState.voiceCreateHandler).toHaveBeenCalledWith(
        '/wire-workspace',
        { acquireVoiceLease },
      );
    });

    it('closes an open socket with 1011 if loading fails and allows a subsequent connection to retry', async () => {
      mockState.voiceImportError = new Error('load failed');
      const onConnection = createLazyVoiceWsConnectionHandler(
        '/ws',
        {} as never,
      );
      const ws1 = new FakeSocket();
      onConnection(ws1 as never, {} as never);
      await vi.waitFor(() =>
        expect(ws1.close).toHaveBeenCalledWith(
          1011,
          'Voice handler unavailable.',
        ),
      );

      // Next connection retries after the transient failure clears.
      mockState.voiceImportError = undefined;
      const attached = vi.fn();
      mockState.voiceCreateHandler.mockReturnValue(attached);
      const ws2 = new FakeSocket();
      onConnection(ws2 as never, {} as never);
      await vi.waitFor(() => expect(attached).toHaveBeenCalledTimes(1));
      // Second live connection reuses the memoized handler rather than reconstructing.
      const ws3 = new FakeSocket();
      onConnection(ws3 as never, {} as never);
      await vi.waitFor(() => expect(attached).toHaveBeenCalledTimes(2));
      expect(mockState.voiceCreateHandler).toHaveBeenCalledTimes(1);
    });

    it('closes with 1009 and skips attachment if pre-attach buffered frames exceed 1 MiB', async () => {
      const acquireVoiceLease = vi.fn();
      mockState.voiceCreateHandler.mockImplementation(() => () => {
        acquireVoiceLease();
      });

      const onConnection = createLazyVoiceWsConnectionHandler('/ws', {
        acquireVoiceLease,
      } as never);
      const ws = new FakeSocket();
      onConnection(ws as never, {} as never);
      ws.emit('message', Buffer.alloc(1024 * 1024 + 1), true);
      expect(ws.close).toHaveBeenCalledWith(1009, 'Message too big.');

      await new Promise((r) => setTimeout(r, 20));
      expect(acquireVoiceLease).not.toHaveBeenCalled();
    });

    it('enforces the 1 MiB pre-attach cap cumulatively across multiple sub-limit frames (R3-7)', async () => {
      const acquireVoiceLease = vi.fn();
      mockState.voiceCreateHandler.mockImplementation(() => () => {
        acquireVoiceLease();
      });

      const onConnection = createLazyVoiceWsConnectionHandler('/ws', {
        acquireVoiceLease,
      } as never);
      const ws = new FakeSocket();
      onConnection(ws as never, {} as never);
      // Four 256 KiB frames hit exactly 1 MiB without closing.
      for (let i = 0; i < 4; i++) {
        ws.emit('message', Buffer.alloc(256 * 1024), true);
      }
      expect(ws.close).not.toHaveBeenCalled();
      // One more byte crosses the cumulative 1 MiB limit and triggers 1009.
      ws.emit('message', Buffer.alloc(1), true);
      expect(ws.close).toHaveBeenCalledWith(1009, 'Message too big.');

      await new Promise((r) => setTimeout(r, 20));
      expect(acquireVoiceLease).not.toHaveBeenCalled();
    });

    it('keeps absorbing socket errors until close completes on 1009, 1011, and pre-closing sockets', async () => {
      const makeClosingSocket = () => {
        const ws = new FakeSocket();
        ws.close = vi.fn(() => {
          // Real ws enters CLOSING (2) and emits close only after handshake finishes.
          ws.readyState = 2;
        });
        return ws;
      };

      // 1) 1011 load failure while socket stays in CLOSING: multiple errors do not throw,
      //    and close cleans up the error listener.
      mockState.voiceImportError = new Error('load failed');
      const onConnection1011 = createLazyVoiceWsConnectionHandler(
        '/ws',
        {} as never,
      );
      const ws1011 = makeClosingSocket();
      onConnection1011(ws1011 as never, {} as never);
      await vi.waitFor(() =>
        expect(ws1011.close).toHaveBeenCalledWith(
          1011,
          'Voice handler unavailable.',
        ),
      );
      expect(ws1011.listenerCount('error')).toBeGreaterThan(0);
      expect(() => ws1011.emit('error', new Error('rsv1 frame'))).not.toThrow();
      expect(() =>
        ws1011.emit('error', new Error('second closing error')),
      ).not.toThrow();
      ws1011.readyState = ws1011.CLOSED;
      ws1011.emit('close');
      expect(ws1011.listenerCount('error')).toBe(0);

      // 2) 1009 buffer overflow during in-flight import: load settles without attaching
      //    while socket stays CLOSING, errors remain absorbed until close.
      mockState.voiceImportError = undefined;
      const gate = deferred();
      mockState.voiceImportGate = gate.promise;
      const attachSpy = vi.fn();
      mockState.voiceCreateHandler.mockReturnValue(attachSpy);
      const onConnection1009 = createLazyVoiceWsConnectionHandler(
        '/ws',
        {} as never,
      );
      const ws1009 = makeClosingSocket();
      onConnection1009(ws1009 as never, {} as never);
      ws1009.emit('message', Buffer.alloc(1024 * 1024 + 1), true);
      expect(ws1009.close).toHaveBeenCalledWith(1009, 'Message too big.');
      gate.resolve();
      await new Promise((r) => setTimeout(r, 20));
      expect(attachSpy).not.toHaveBeenCalled();
      expect(ws1009.listenerCount('error')).toBeGreaterThan(0);
      expect(() =>
        ws1009.emit('error', new Error('closing frame error')),
      ).not.toThrow();
      ws1009.readyState = ws1009.CLOSED;
      ws1009.emit('close');
      expect(ws1009.listenerCount('error')).toBe(0);

      // 3) Socket already in CLOSING upon arrival absorbs errors until close.
      mockState.voiceImportGate = undefined;
      const wsClosing = makeClosingSocket();
      wsClosing.readyState = 2;
      onConnection1009(wsClosing as never, {} as never);
      expect(wsClosing.listenerCount('error')).toBeGreaterThan(0);
      expect(() =>
        wsClosing.emit('error', new Error('pre-closing error')),
      ).not.toThrow();
      wsClosing.readyState = wsClosing.CLOSED;
      wsClosing.emit('close');
      expect(wsClosing.listenerCount('error')).toBe(0);
    });

    it('keeps absorbing late errors after attaching a handler with no error listener', async () => {
      const attached = vi.fn();
      mockState.voiceCreateHandler.mockReturnValue(attached);
      const onConnection = createLazyVoiceWsConnectionHandler(
        '/ws',
        {} as never,
      );
      const ws = new FakeSocket();
      onConnection(ws as never, {} as never);
      await vi.waitFor(() => expect(attached).toHaveBeenCalledTimes(1));

      expect(ws.listenerCount('error')).toBe(1);
      expect(() =>
        ws.emit('error', new Error('late malformed frame')),
      ).not.toThrow();
      ws.readyState = ws.CLOSED;
      ws.emit('close');
      expect(ws.listenerCount('error')).toBe(0);
    });
  });

  describe('createLazyWorkspaceSkillsStatusProvider', () => {
    it('defers creation until first call, retries on load error, and disposes once when closed after load or while loading (R3-4)', async () => {
      const dispose = vi.fn(async () => {});
      const inner = Object.assign(
        vi.fn(async (cwd: string) => ({ cwd, skills: [] })),
        {
          snapshot: vi.fn(async (cwd: string) => ({ cwd, snapshot: true })),
          invalidate: vi.fn(),
          dispose,
        },
      );

      // 1. Dispose before ever used does not load.
      const unused = createLazyWorkspaceSkillsStatusProvider({
        workspaceTrusted: true,
      });
      await unused.dispose?.();
      expect(mockState.skillsProviderCreate).not.toHaveBeenCalled();

      mockState.skillsProviderCreate.mockReturnValue(inner);
      const configured = createLazyWorkspaceSkillsStatusProvider({
        workspaceTrusted: true,
      });
      await configured('/ws');
      expect(mockState.skillsProviderCreate).toHaveBeenCalledWith({
        workspaceTrusted: true,
      });

      // 2. Failed creation resets cache and allows retry; repeat dispose is idempotent.
      mockState.skillsImportError = new Error('boom');
      const retryable = createLazyWorkspaceSkillsStatusProvider({
        workspaceTrusted: true,
      });
      await expect(retryable('/ws')).rejects.toThrow('boom');
      mockState.skillsImportError = undefined;
      mockState.skillsProviderCreate.mockReturnValue(inner);
      expect(await retryable('/ws')).toEqual({ cwd: '/ws', skills: [] });
      expect(await retryable.snapshot('/ws')).toEqual({
        cwd: '/ws',
        snapshot: true,
      });
      retryable.invalidate?.('/ws');
      expect(inner.invalidate).toHaveBeenCalledWith('/ws');
      await retryable.dispose?.();
      await retryable.dispose?.();
      expect(dispose).toHaveBeenCalledTimes(1);

      // 3. Disposing while the dynamic import is still in flight sets `closed`
      // before the `.then` continuation runs, disposes the freshly created
      // provider strictly once, and waits for its async dispose to finish.
      const inflightDisposeGate = deferred();
      const inflightDispose = vi.fn(() => inflightDisposeGate.promise);
      const inflightInner = Object.assign(
        vi.fn(async (cwd: string) => ({ cwd, skills: [] })),
        {
          snapshot: vi.fn(async (cwd: string) => ({ cwd, snapshot: true })),
          invalidate: vi.fn(),
          dispose: inflightDispose,
        },
      );
      mockState.skillsProviderCreate.mockReturnValueOnce(inflightInner);
      const racing = createLazyWorkspaceSkillsStatusProvider({
        workspaceTrusted: true,
      });
      const pendingCall = racing('/ws');
      let disposeSettled = false;
      const disposing = racing.dispose!().then(() => {
        disposeSettled = true;
      });
      await pendingCall;
      expect(inflightDispose).toHaveBeenCalledTimes(1);
      expect(disposeSettled).toBe(false);
      inflightDisposeGate.resolve();
      await disposing;
      expect(disposeSettled).toBe(true);
      expect(inflightDispose).toHaveBeenCalledTimes(1);

      // 4. A late call arriving after an idle dispose() already returned
      // immediately disposes the newly constructed provider via `if (closed)`.
      const lateDispose = vi.fn(async () => {});
      const lateInner = Object.assign(
        vi.fn(async (cwd: string) => ({ cwd, skills: [] })),
        {
          snapshot: vi.fn(async (cwd: string) => ({ cwd, snapshot: true })),
          invalidate: vi.fn(),
          dispose: lateDispose,
        },
      );
      mockState.skillsProviderCreate.mockReturnValueOnce(lateInner);
      const alreadyClosed = createLazyWorkspaceSkillsStatusProvider({
        workspaceTrusted: true,
      });
      await alreadyClosed.dispose!();
      await alreadyClosed('/ws');
      expect(lateDispose).toHaveBeenCalledTimes(1);

      // 5. A synchronous throw from provider.dispose() during in-flight close
      // is captured inside disposePromise instead of rejecting the active read.
      const throwingDispose = vi.fn(() => {
        throw new Error('sync dispose boom');
      });
      const throwingInner = Object.assign(
        vi.fn(async (cwd: string) => ({ cwd, skills: [] })),
        {
          snapshot: vi.fn(async (cwd: string) => ({ cwd, snapshot: true })),
          invalidate: vi.fn(),
          dispose: throwingDispose,
        },
      );
      mockState.skillsProviderCreate.mockReturnValueOnce(throwingInner);
      const throwingProvider = createLazyWorkspaceSkillsStatusProvider({
        workspaceTrusted: true,
      });
      const readDuringClose = throwingProvider('/ws');
      const disposeDuringClose = throwingProvider.dispose!();
      await expect(readDuringClose).resolves.toEqual({
        cwd: '/ws',
        skills: [],
      });
      await expect(disposeDuringClose).rejects.toThrow('sync dispose boom');
      expect(throwingDispose).toHaveBeenCalledTimes(1);
    });
  });

  describe('mountHostedHarnessRoutes', () => {
    it('passes /capabilities and /health through without triggering lazy loading', async () => {
      const app = express();
      app.get('/capabilities', (_req, res) => res.json({ ok: true }));
      app.get('/health', (_req, res) => res.json({ ok: true }));
      mountHostedHarnessRoutes(app, {
        hostedHarness: { instanceId: 'h1', bootId: 'b1' } as never,
        opts: { hostname: '127.0.0.1', port: 0, token: 'tok' } as never,
        getPort: () => 0,
        primaryBoundWorkspace: '/ws',
        configuredWorkUrl: undefined,
        sseAdmissionCaps: {} as never,
      });
      expect((await request(app).get('/capabilities')).status).toBe(200);
      expect((await request(app).get('/health')).status).toBe(200);
      expect(mockState.hostedMountSubsystem).not.toHaveBeenCalled();
    });

    it('preserves the plain-text 404 fallthrough with a preloaded mounter', async () => {
      const app = express();
      const preloadedMount = vi.fn(() => ({}));
      mountHostedHarnessRoutes(
        app,
        {
          hostedHarness: { instanceId: 'h1', bootId: 'b1' } as never,
          opts: { hostname: '127.0.0.1', port: 0, token: 'tok' } as never,
          getPort: () => 0,
          primaryBoundWorkspace: '/ws',
          configuredWorkUrl: undefined,
          sseAdmissionCaps: {} as never,
        },
        preloadedMount as never,
      );

      const fallback = await request(app).get('/not-registered');
      expect(preloadedMount).toHaveBeenCalledTimes(1);
      expect(fallback.status).toBe(404);
      expect(fallback.text).toBe('Not Found');
    });

    it('throws synchronously on an invalid configuredWorkUrl and mounts strictly once when eager pull-mode races HTTP traffic', async () => {
      const badApp = express();
      expect(() =>
        mountHostedHarnessRoutes(badApp, {
          hostedHarness: { instanceId: 'h1', bootId: 'b1' } as never,
          opts: { hostname: '127.0.0.1', port: 0, token: 'tok' } as never,
          getPort: () => 0,
          primaryBoundWorkspace: '/ws',
          configuredWorkUrl: 'not-a-valid-url',
          sseAdmissionCaps: {} as never,
        }),
      ).toThrow();

      const app = express();
      const drain = vi.fn(async () => {});
      const importGate = deferred();
      mockState.hostedMountGate = importGate.promise;
      mockState.hostedMountSubsystem.mockImplementation(
        ({ routeTarget }: { routeTarget: express.Application }) => {
          routeTarget.get('/internal/hosted-harness/v1/instance', (_req, res) =>
            res.json({ ok: true }),
          );
          return { drainHostedHarness: drain };
        },
      );
      let waitingRequests = 0;
      app.use((req, _res, next) => {
        if (req.path === '/internal/hosted-harness/v1/instance') {
          waitingRequests += 1;
        }
        next();
      });

      const mounted = mountHostedHarnessRoutes(app, {
        hostedHarness: { instanceId: 'h1', bootId: 'b1' } as never,
        opts: { hostname: '127.0.0.1', port: 0, token: 'tok' } as never,
        getPort: () => 0,
        primaryBoundWorkspace: '/ws',
        configuredWorkUrl: 'http://127.0.0.1:9999',
        sseAdmissionCaps: {} as never,
      });
      app.get('/health', (_req, res) => res.json({ status: 'ok' }));

      const pendingResponses = Promise.all([
        request(app).get('/internal/hosted-harness/v1/instance'),
        request(app).get('/internal/hosted-harness/v1/instance'),
      ]);
      try {
        expect((await request(app).get('/health')).status).toBe(200);
        await vi.waitFor(() => expect(waitingRequests).toBe(2));
        expect(mockState.hostedMountSubsystem).not.toHaveBeenCalled();
        importGate.resolve();
        const [r1, r2] = await pendingResponses;
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
      } finally {
        importGate.resolve();
      }
      expect(mockState.hostedMountSubsystem).toHaveBeenCalledTimes(1);

      await mounted.drainHostedHarness?.();
      expect(drain).toHaveBeenCalledTimes(1);

      const fallback = await request(app).get('/not-registered');
      expect(fallback.status).toBe(404);
      expect(fallback.text).toBe('Not Found');
    });

    it('logs and retries a rejected eager startup mount on a harness request, and refuses mounting after drain', async () => {
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      mockState.hostedMountSubsystem.mockImplementationOnce(() => {
        throw new Error('hosted mount exploded');
      });
      const app = express();
      const mounted = mountHostedHarnessRoutes(app, {
        hostedHarness: { instanceId: 'h1', bootId: 'b1' } as never,
        opts: { hostname: '127.0.0.1', port: 0, token: 'tok' } as never,
        getPort: () => 0,
        primaryBoundWorkspace: '/ws',
        configuredWorkUrl: 'http://127.0.0.1:9999',
        sseAdmissionCaps: {} as never,
      });
      await vi.waitFor(() => {
        expect(
          stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join(''),
        ).toContain('hosted mount exploded');
      });

      mockState.hostedMountSubsystem.mockImplementationOnce(
        ({ routeTarget }: { routeTarget: express.Application }) => {
          routeTarget.get('/internal/hosted-harness/v1/instance', (_req, res) =>
            res.json({ ok: true }),
          );
          return {};
        },
      );
      expect(
        (await request(app).get('/internal/hosted-harness/v1/instance')).status,
      ).toBe(200);
      expect(mockState.hostedMountSubsystem).toHaveBeenCalledTimes(2);
      await mounted.drainHostedHarness?.();
      await mounted.stopHostedPackagePreparation?.();
      await mounted.stopHostedWorkPoll?.();

      // Idle drain must prevent late HTTP requests from mounting the subsystem.
      const drainedApp = express();
      const drainedMounted = mountHostedHarnessRoutes(drainedApp, {
        hostedHarness: { instanceId: 'h2', bootId: 'b2' } as never,
        opts: { hostname: '127.0.0.1', port: 0, token: 'tok' } as never,
        getPort: () => 0,
        primaryBoundWorkspace: '/ws',
        configuredWorkUrl: undefined,
        sseAdmissionCaps: {} as never,
      });
      await drainedMounted.drainHostedHarness?.();
      const lateRes = await request(drainedApp).get(
        '/internal/hosted-harness/v1/instance',
      );
      expect(lateRes.status).toBe(503);
      expect(lateRes.body).toMatchObject({ code: 'hosted_harness_draining' });
      expect(mockState.hostedMountSubsystem).toHaveBeenCalledTimes(2);

      // Draining during an in-flight lazy import also skips mounting the subsystem.
      const inFlightApp = express();
      const gate = deferred();
      mockState.hostedMountGate = gate.promise;
      const inFlightMounted = mountHostedHarnessRoutes(inFlightApp, {
        hostedHarness: { instanceId: 'h3', bootId: 'b3' } as never,
        opts: { hostname: '127.0.0.1', port: 0, token: 'tok' } as never,
        getPort: () => 0,
        primaryBoundWorkspace: '/ws',
        configuredWorkUrl: undefined,
        sseAdmissionCaps: {} as never,
      });
      const pendingReq = request(inFlightApp)
        .get('/internal/hosted-harness/v1/instance')
        .then((res) => res);
      await Promise.resolve();
      const draining = inFlightMounted.drainHostedHarness?.();
      gate.resolve();
      const [inFlightRes] = await Promise.all([pendingReq, draining]);
      expect(inFlightRes.status).toBe(503);
      expect(inFlightRes.body).toMatchObject({
        code: 'hosted_harness_draining',
      });
      expect(mockState.hostedMountSubsystem).toHaveBeenCalledTimes(2);
      stderrSpy.mockRestore();
    });

    it('invokes app.locals.stopHostedMountHandbacks during non-pull lazy drain without double-calling in pull mode (R3-1)', async () => {
      const stopPkgPrep = vi.fn(async () => {});
      const stopImports = vi.fn(async () => {});
      const stopWorkPoll = vi.fn(async () => {});
      const stopHandbacks = vi.fn();

      // Non-pull lazy mount (no configuredWorkUrl -> subsystem returns no drainHostedHarness).
      mockState.hostedMountSubsystem.mockImplementationOnce(
        ({
          routeTarget,
          parentApp,
        }: {
          routeTarget: express.Application;
          parentApp: express.Application;
        }) => {
          parentApp.locals['stopHostedMountHandbacks'] = stopHandbacks;
          routeTarget.get('/internal/hosted-harness/v1/instance', (_req, res) =>
            res.json({ ok: true }),
          );
          return {
            stopHostedPackagePreparation: stopPkgPrep,
            stopHostedSessionImport: stopImports,
            stopHostedWorkPoll: stopWorkPoll,
          };
        },
      );

      const nonPullApp = express();
      const nonPullMounted = mountHostedHarnessRoutes(nonPullApp, {
        hostedHarness: { instanceId: 'h1', bootId: 'b1' } as never,
        opts: { hostname: '127.0.0.1', port: 0, token: 'tok' } as never,
        getPort: () => 0,
        primaryBoundWorkspace: '/ws',
        configuredWorkUrl: undefined,
        sseAdmissionCaps: {} as never,
      });

      const res = await request(nonPullApp).get(
        '/internal/hosted-harness/v1/instance',
      );
      expect(res.status).toBe(200);
      await Promise.all([
        nonPullMounted.drainHostedHarness?.(),
        nonPullMounted.drainHostedHarness?.(),
      ]);
      expect(stopPkgPrep).toHaveBeenCalledTimes(1);
      expect(stopImports).toHaveBeenCalledTimes(1);
      expect(stopWorkPoll).toHaveBeenCalledTimes(1);
      expect(stopHandbacks).toHaveBeenCalledTimes(1);

      // Even if stopHostedPackagePreparation rejects, stopHostedWorkPoll and
      // stopHostedMountHandbacks still run via finally.
      const failPkgPrep = vi.fn(async () => {
        throw new Error('prep stop failed');
      });
      const stillStopWorkPoll = vi.fn(async () => {});
      const stillStopHandbacks = vi.fn();
      mockState.hostedMountSubsystem.mockImplementationOnce(
        ({
          routeTarget,
          parentApp,
        }: {
          routeTarget: express.Application;
          parentApp: express.Application;
        }) => {
          parentApp.locals['stopHostedMountHandbacks'] = stillStopHandbacks;
          routeTarget.get('/internal/hosted-harness/v1/instance', (_req, res) =>
            res.json({ ok: true }),
          );
          return {
            stopHostedPackagePreparation: failPkgPrep,
            stopHostedWorkPoll: stillStopWorkPoll,
          };
        },
      );
      const failingDrainApp = express();
      const failingDrainMounted = mountHostedHarnessRoutes(failingDrainApp, {
        hostedHarness: { instanceId: 'h1', bootId: 'b1' } as never,
        opts: { hostname: '127.0.0.1', port: 0, token: 'tok' } as never,
        getPort: () => 0,
        primaryBoundWorkspace: '/ws',
        configuredWorkUrl: undefined,
        sseAdmissionCaps: {} as never,
      });
      await request(failingDrainApp).get(
        '/internal/hosted-harness/v1/instance',
      );
      await expect(failingDrainMounted.drainHostedHarness?.()).rejects.toThrow(
        'prep stop failed',
      );
      expect(stillStopWorkPoll).toHaveBeenCalledTimes(1);
      expect(stillStopHandbacks).toHaveBeenCalledTimes(1);

      // Pull-mode lazy mount delegates to subsystem drainHostedHarness, which
      // already stops handbacks once; the wrapper must not call it a second time.
      const pullStopHandbacks = vi.fn();
      const pullDrain = vi.fn(async () => {
        pullStopHandbacks();
      });
      mockState.hostedMountSubsystem.mockImplementationOnce(
        ({
          routeTarget,
          parentApp,
        }: {
          routeTarget: express.Application;
          parentApp: express.Application;
        }) => {
          parentApp.locals['stopHostedMountHandbacks'] = pullStopHandbacks;
          routeTarget.get('/internal/hosted-harness/v1/instance', (_req, res) =>
            res.json({ ok: true }),
          );
          return { drainHostedHarness: pullDrain };
        },
      );
      const pullApp = express();
      const pullMounted = mountHostedHarnessRoutes(pullApp, {
        hostedHarness: { instanceId: 'h1', bootId: 'b1' } as never,
        opts: { hostname: '127.0.0.1', port: 0, token: 'tok' } as never,
        getPort: () => 0,
        primaryBoundWorkspace: '/ws',
        configuredWorkUrl: 'http://127.0.0.1:9999',
        sseAdmissionCaps: {} as never,
      });
      await request(pullApp).get('/internal/hosted-harness/v1/instance');
      await pullMounted.drainHostedHarness?.();
      expect(pullDrain).toHaveBeenCalledTimes(1);
      expect(pullStopHandbacks).toHaveBeenCalledTimes(1);
    });
  });

  describe('mountLazyWorkspaceExtensionRoutes', () => {
    it('cancels the 30s bootstrap timer if stopped early, and triggers reconcileNow at 30s even after an early HTTP load', async () => {
      vi.useFakeTimers();

      // Case 1: the returned stop closes the timer before 30s -> never loads module.
      const app1 = express();
      const stop1 = mountLazyWorkspaceExtensionRoutes(app1, {} as never);
      await stop1();
      await vi.advanceTimersByTimeAsync(35_000);
      expect(mockState.extensionsRegister).not.toHaveBeenCalled();

      // Case 2: early HTTP hit at T=0 loads with runInitialReconcile=false,
      // and T=30s still fires reconcileNow on schedule.
      const stopReconciler = vi.fn();
      const reconcileNow = vi.fn();
      const initialReconcileFlags: boolean[] = [];
      mockState.extensionsRegister.mockImplementation(
        (
          router: express.Application,
          deps: {
            onReconcilerStop?: (s: () => void, r: () => void) => void;
            runInitialReconcile?: boolean;
          },
        ) => {
          initialReconcileFlags.push(Boolean(deps.runInitialReconcile));
          router.get('/extensions', (_req, res) => res.json({ ok: true }));
          deps.onReconcilerStop?.(stopReconciler, reconcileNow);
          return async () => {};
        },
      );
      const app2 = express();
      mountLazyWorkspaceExtensionRoutes(app2, {} as never);
      const res = await request(app2).get('/extensions');
      expect(res.status).toBe(200);
      expect(mockState.extensionsRegister).toHaveBeenCalledTimes(1);
      expect(initialReconcileFlags).toEqual([false]);
      expect(reconcileNow).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30_000);
      expect(reconcileNow).toHaveBeenCalledTimes(1);

      (app2.locals['stopExtensionGenerationReconciler'] as () => void)();
      expect(stopReconciler).toHaveBeenCalledTimes(1);

      // Case 3: bootstrapTimer fires while an early HTTP load is still in flight ->
      // onReconcilerStop sees reconcileDue and runs reconcileNow upon registration.
      const inflightGate = deferred();
      const lateReconcileNow = vi.fn();
      const lateStop = vi.fn();
      mockState.extensionsRegister.mockImplementationOnce(
        async (
          router: express.Application,
          deps: {
            onReconcilerStop?: (s: () => void, r: () => void) => void;
          },
        ) => {
          await inflightGate.promise;
          router.get('/extensions', (_req, res) => res.json({ ok: true }));
          deps.onReconcilerStop?.(lateStop, lateReconcileNow);
          return async () => {};
        },
      );
      const app3 = express();
      mountLazyWorkspaceExtensionRoutes(app3, {} as never);
      const pendingReq = request(app3)
        .get('/extensions')
        .then((r) => r);
      await vi.waitFor(() =>
        expect(mockState.extensionsRegister).toHaveBeenCalledTimes(2),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(lateReconcileNow).not.toHaveBeenCalled();
      inflightGate.resolve();
      const lateRes = await pendingReq;
      expect(lateRes.status).toBe(200);
      expect(lateReconcileNow).toHaveBeenCalledTimes(1);
      (app3.locals['stopExtensionGenerationReconciler'] as () => void)();
      expect(lateStop).toHaveBeenCalledTimes(1);

      // Case 4: transient bootstrap load failure logs and re-arms the 30s
      // timer so the reconciler recovers on the next tick, and stopping
      // cancels a re-armed timer.
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const retryStop = vi.fn();
      const observedInitialFlags: boolean[] = [];
      mockState.extensionsRegister
        .mockImplementationOnce(() => {
          throw new Error('transient bootstrap failure');
        })
        .mockImplementationOnce(
          (
            _router: express.Application,
            deps: {
              runInitialReconcile?: boolean;
              onReconcilerStop?: (s: () => void, r: () => void) => void;
            },
          ) => {
            observedInitialFlags.push(Boolean(deps.runInitialReconcile));
            deps.onReconcilerStop?.(retryStop, vi.fn());
            return async () => {};
          },
        );
      const app4 = express();
      mountLazyWorkspaceExtensionRoutes(app4, {} as never);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining('transient bootstrap failure'),
      );
      expect(observedInitialFlags).toEqual([]);
      // Re-armed 30s timer retries and succeeds with runInitialReconcile=true.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(observedInitialFlags).toEqual([true]);
      (app4.locals['stopExtensionGenerationReconciler'] as () => void)();
      expect(retryStop).toHaveBeenCalledTimes(1);

      // Stopping after a failure cancels the re-armed timer.
      mockState.extensionsRegister.mockImplementationOnce(() => {
        throw new Error('first attempt fails');
      });
      const app5 = express();
      mountLazyWorkspaceExtensionRoutes(app5, {} as never);
      await vi.advanceTimersByTimeAsync(30_000);
      const callsAfterFirstFailure =
        mockState.extensionsRegister.mock.calls.length;
      (app5.locals['stopExtensionGenerationReconciler'] as () => void)();
      await vi.advanceTimersByTimeAsync(35_000);
      expect(mockState.extensionsRegister).toHaveBeenCalledTimes(
        callsAfterFirstFailure,
      );

      // Stopping while the bootstrap import is in flight must stop the late
      // registrar exactly once instead of leaving a live poller behind.
      const stopDuringLoadStateGate = deferred();
      const stoppedLateLoad = vi.fn();
      const stoppedLateReconcile = vi.fn();
      mockState.extensionsRegister.mockImplementationOnce(
        async (
          _router: express.Application,
          deps: {
            onReconcilerStop?: (s: () => void, r: () => void) => void;
          },
        ) => {
          await stopDuringLoadStateGate.promise;
          deps.onReconcilerStop?.(stoppedLateLoad, stoppedLateReconcile);
          return async () => {};
        },
      );
      const app6 = express();
      const stop6 = mountLazyWorkspaceExtensionRoutes(app6, {} as never);
      const callsBeforeLateLoad =
        mockState.extensionsRegister.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockState.extensionsRegister).toHaveBeenCalledTimes(
        callsBeforeLateLoad + 1,
      );
      const pendingStop = stop6();
      (app6.locals['stopExtensionGenerationReconciler'] as () => void)();
      stopDuringLoadStateGate.resolve();
      await pendingStop;
      await vi.advanceTimersByTimeAsync(0);
      expect(stoppedLateLoad).toHaveBeenCalledTimes(1);
      expect(stoppedLateReconcile).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(mockState.extensionsRegister).toHaveBeenCalledTimes(
        callsBeforeLateLoad + 1,
      );
      stderrSpy.mockRestore();
    });

    it('stops repeating permanent bootstrap failures while preserving HTTP retry', async () => {
      vi.useFakeTimers();
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      mockState.extensionsRegister.mockImplementation(() => {
        throw new Error('permanent bootstrap failure');
      });
      const app = express();
      mountLazyWorkspaceExtensionRoutes(app, {} as never);

      await vi.advanceTimersByTimeAsync(90_000);
      expect(mockState.extensionsRegister).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(mockState.extensionsRegister).toHaveBeenCalledTimes(3);
      expect(
        stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join(''),
      ).toContain('bootstrap stopped after 3 failed attempts');
      expect(vi.getTimerCount()).toBe(0);

      const lateStop = vi.fn();
      mockState.extensionsRegister.mockImplementation(
        (
          router: express.Application,
          deps: {
            onReconcilerStop?: (s: () => void, r: () => void) => void;
          },
        ) => {
          router.get('/extensions', (_req, res) => res.json({ ok: true }));
          deps.onReconcilerStop?.(lateStop, vi.fn());
          return async () => {};
        },
      );
      expect((await request(app).get('/extensions')).status).toBe(200);
      expect(mockState.extensionsRegister).toHaveBeenCalledTimes(4);
      expect(lateStop).not.toHaveBeenCalled();
      (app.locals['stopExtensionGenerationReconciler'] as () => void)();
      expect(lateStop).toHaveBeenCalledTimes(1);
      stderrSpy.mockRestore();
    });
  });

  describe('mountLazyRemoteAccessRoutes (R1-11)', () => {
    it('disposes fire-and-forget so a wedged RemoteAccessService.dispose() never hangs app drain', async () => {
      const wedged = deferred();
      mockState.remoteServiceDispose.mockReturnValue(wedged.promise);
      mockState.remoteRegisterRoutes.mockImplementation(
        (router: express.Application) => {
          router.get('/remote-access', (_req, res) =>
            res.json({ active: false }),
          );
        },
      );

      const app = express();
      const handle = mountLazyRemoteAccessRoutes(app, {} as never, {} as never);
      const res = await request(app).get('/remote-access');
      expect(res.status).toBe(200);

      // stop() must settle immediately even though dispose() never resolves.
      await expect(
        Promise.race([
          handle.stop().then(() => 'settled'),
          new Promise((r) => setTimeout(() => r('hung'), 200)),
        ]),
      ).resolves.toBe('settled');
      expect(mockState.remoteServiceDispose).toHaveBeenCalledTimes(1);
    });

    it('forwards the complete service options and registers routes with that service', async () => {
      const options = {
        credentials: { store: 'test-store' },
        getPort: () => 4170,
        tlsPaths: { cert: '/tmp/cert.pem', key: '/tmp/key.pem' },
        attachWebSocket: vi.fn(),
        detachWebSocket: vi.fn(),
      };
      mockState.remoteRegisterRoutes.mockImplementation(
        (router: express.Application, deps: { service: object }) => {
          expect(deps.service).toBe(app.locals['remoteAccessService']);
          router.get('/remote-access', (_req, res) =>
            res.json({ active: false }),
          );
        },
      );

      const app = express();
      const handle = mountLazyRemoteAccessRoutes(
        app,
        options as never,
        { primaryHostname: '127.0.0.1', trustedLoopbackMode: false } as never,
      );
      await request(app).get('/remote-access');
      const service = app.locals['remoteAccessService'] as {
        options: { app: express.Application } & typeof options;
      };
      expect(service.options).toMatchObject({ ...options, app });
      await handle.stop();
      expect(mockState.remoteServiceDispose).toHaveBeenCalledTimes(1);
    });
  });
});
