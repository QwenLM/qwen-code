/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { ProviderInstallError } from '@qwen-code/qwen-code-core/providers/install.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { type ServeOptions } from './types.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';
import {
  DeviceFlowRegistry,
  TooManyActiveDeviceFlowsError,
  UpstreamDeviceFlowError,
  brandSecret,
  type DeviceFlowProvider,
  type DeviceFlowRegistry as DeviceFlowRegistryType,
} from './auth/device-flow.js';

// -- Issue #4175 PR 21 — auth device-flow integration tests ----------------

describe('auth device-flow routes', () => {
  // Build a fake provider whose `start` returns deterministic values and
  // whose `poll` is scripted per-test. Lives at the top of the suite so
  // every `it()` can compose it with the registry.
  function makeFakeProvider(): {
    provider: DeviceFlowProvider;
    startCount: () => number;
  } {
    let starts = 0;
    return {
      provider: {
        providerId: 'qwen-oauth' as const,
        async start() {
          starts += 1;
          return {
            deviceCode:
              // Use the brandSecret helper so the secret follows the same
              // redaction shape the production provider produces.
              brandSecret(`device-${starts}`),
            pkceVerifier: brandSecret(`pkce-${starts}`),
            userCode: `USER-${starts}`,
            verificationUri: 'https://idp.example/verify',
            verificationUriComplete: 'https://idp.example/verify?u=AB12',
            expiresIn: 600,
          };
        },
        async poll(_state: unknown, _opts: { signal: AbortSignal }) {
          // Stays pending forever — tests don't need the upstream to
          // succeed for the route-layer assertions to be meaningful.
          return { kind: 'pending' as const };
        },
      },
      startCount: () => starts,
    };
  }

  function buildApp(
    overrides: Partial<ServeOptions> = {},
    fakeProvider = makeFakeProvider(),
  ) {
    const bridge = fakeBridge();
    const app = createServeApp({ ...baseOpts, ...overrides }, undefined, {
      bridge,
      deviceFlowProviders: [fakeProvider.provider],
    });
    return { app, bridge, fakeProvider };
  }

  it('POST /workspace/auth/device-flow returns 201 on fresh start with redacted body', async () => {
    const { app, fakeProvider } = buildApp({ token: 'tkn' });
    const res = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    expect(res.status).toBe(201);
    expect(res.body.providerId).toBe('qwen-oauth');
    expect(res.body.userCode).toBe('USER-1');
    expect(res.body.attached).toBe(false);
    expect(typeof res.body.deviceFlowId).toBe('string');
    // Critical: response body never contains device_code / pkce_verifier.
    const json = JSON.stringify(res.body);
    expect(json).not.toContain('device-1');
    expect(json).not.toContain('pkce-1');
    expect(fakeProvider.startCount()).toBe(1);
  });

  it('fans device-flow events out only to trusted workspace bridges', async () => {
    const fakeProvider = makeFakeProvider();
    const primaryBridge = fakeBridge();
    const trustedBridge = fakeBridge();
    const untrustedBridge = fakeBridge();
    const primaryPublish = vi.spyOn(primaryBridge, 'publishWorkspaceEvent');
    const trustedPublish = vi.spyOn(trustedBridge, 'publishWorkspaceEvent');
    const untrustedPublish = vi.spyOn(untrustedBridge, 'publishWorkspaceEvent');
    const registry = createWorkspaceRegistry([
      makeWorkspaceRuntimeForTest({
        workspaceId: 'primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        trusted: false,
        bridge: primaryBridge,
      }),
      makeWorkspaceRuntimeForTest({
        workspaceId: 'trusted',
        workspaceCwd: WS_DIFFERENT,
        primary: false,
        bridge: trustedBridge,
      }),
      makeWorkspaceRuntimeForTest({
        workspaceId: 'untrusted',
        workspaceCwd: '/work/untrusted',
        primary: false,
        trusted: false,
        bridge: untrustedBridge,
      }),
    ]);
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      workspaceRegistry: registry,
      deviceFlowProviders: [fakeProvider.provider],
    });

    const res = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });

    expect(res.status).toBe(201);
    expect(primaryPublish).not.toHaveBeenCalled();
    expect(trustedPublish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'auth_device_flow_started' }),
    );
    expect(untrustedPublish).not.toHaveBeenCalled();
    (
      app.locals['deviceFlowRegistry'] as DeviceFlowRegistryType | undefined
    )?.dispose();
  });

  it('POST, GET, and DELETE are allowed on tokenless trusted loopback', async () => {
    const { app } = buildApp({ token: undefined });
    const start = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    expect(start.status).toBe(201);
    expect(start.body.providerId).toBe('qwen-oauth');
    const id = start.body.deviceFlowId as string;

    const read = await request(app)
      .get(`/workspace/auth/device-flow/${id}`)
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(read.status).toBe(200);
    expect(read.body.deviceFlowId).toBe(id);

    const cancel = await request(app)
      .delete(`/workspace/auth/device-flow/${id}`)
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(cancel.status).toBe(204);
    (
      app.locals['deviceFlowRegistry'] as DeviceFlowRegistryType | undefined
    )?.dispose();
  });

  it('POST is denied in a non-trusted tokenless embed', async () => {
    const { app, fakeProvider } = buildApp({
      hostname: '0.0.0.0',
      token: undefined,
    });
    const res = await request(app)
      .post('/workspace/auth/device-flow')
      .send({ providerId: 'qwen-oauth' });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('token_required');
    expect(fakeProvider.startCount()).toBe(0);
    (
      app.locals['deviceFlowRegistry'] as DeviceFlowRegistryType | undefined
    )?.dispose();
  });

  it('POST with unknown providerId returns 400 unsupported_provider', async () => {
    const { app } = buildApp({ token: 'tkn' });
    const res = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'totally-fake' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unsupported_provider');
    expect(res.body.supportedProviders).toContain('qwen-oauth');
  });

  it('POST is idempotent take-over for the same providerId — second POST returns 200 + attached:true', async () => {
    const { app, fakeProvider } = buildApp({ token: 'tkn' });
    const first = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    expect(first.status).toBe(201);
    const second = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    expect(second.status).toBe(200);
    expect(second.body.attached).toBe(true);
    expect(second.body.deviceFlowId).toBe(first.body.deviceFlowId);
    // Critical: provider.start is NOT called twice — the take-over is
    // a daemon-internal operation, not a re-auth round trip.
    expect(fakeProvider.startCount()).toBe(1);
  });

  it('POST take-over only echoes userCode/verificationUri/initiatorClientId to caller matching the initiator (#4291 follow-up review)', async () => {
    // PR #4291 follow-up review (gpt-5.5, #3): policy consistency.
    // The closed-out GET redaction (don't echo userCode to non-
    // initiator callers) was bypassable via POST take-over —
    // any bearer-token holder POSTing the same `providerId` got
    // `attached: true` AND the original starter's verification
    // material. Now the same caller-clientId gate applies. Fresh
    // starts naturally pass (caller IS initiator); take-overs by
    // a different clientId see only the public envelope.
    const { app } = buildApp({ token: 'tkn' });
    // Starter identifies as sdk-A.
    const first = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', 'sdk-A')
      .send({ providerId: 'qwen-oauth' });
    expect(first.status).toBe(201);
    // Fresh starter MUST see the verification material — they ARE
    // the initiator.
    expect(first.body.userCode).toBe('USER-1');
    expect(first.body.verificationUri).toBe('https://idp.example/verify');
    expect(first.body.initiatorClientId).toBe('sdk-A');

    // Different SDK take-over — must NOT see verification fields.
    const takeoverDifferent = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', 'sdk-B')
      .send({ providerId: 'qwen-oauth' });
    expect(takeoverDifferent.status).toBe(200);
    expect(takeoverDifferent.body.attached).toBe(true);
    expect(takeoverDifferent.body.deviceFlowId).toBe(first.body.deviceFlowId);
    expect(takeoverDifferent.body).not.toHaveProperty('userCode');
    expect(takeoverDifferent.body).not.toHaveProperty('verificationUri');
    expect(takeoverDifferent.body).not.toHaveProperty(
      'verificationUriComplete',
    );
    expect(takeoverDifferent.body).not.toHaveProperty('initiatorClientId');

    // Anonymous take-over against an identified-start — must NOT see
    // verification fields either (mismatched: identified vs anonymous).
    const takeoverAnon = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    expect(takeoverAnon.status).toBe(200);
    expect(takeoverAnon.body.attached).toBe(true);
    expect(takeoverAnon.body).not.toHaveProperty('userCode');

    // Same-id take-over (sdk-A again) — DOES see the material.
    const takeoverSame = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', 'sdk-A')
      .send({ providerId: 'qwen-oauth' });
    expect(takeoverSame.status).toBe(200);
    expect(takeoverSame.body.attached).toBe(true);
    expect(takeoverSame.body.userCode).toBe('USER-1');
    expect(takeoverSame.body.initiatorClientId).toBe('sdk-A');
  });

  it('POST take-over preserves the anonymous-start → anonymous-reattach use case', async () => {
    // PR #4291 follow-up review (gpt-5.5, #3): the both-undefined
    // branch of `callerIsInitiator` keeps the legitimate "anonymous
    // start, anonymous re-attach (e.g., process restart, no
    // persisted clientId)" use case working. Without this, every
    // anonymous re-attach would silently lose the userCode.
    const { app } = buildApp({ token: 'tkn' });
    const first = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    expect(first.status).toBe(201);
    expect(first.body.userCode).toBe('USER-1');

    const reattach = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    expect(reattach.status).toBe(200);
    expect(reattach.body.attached).toBe(true);
    expect(reattach.body.deviceFlowId).toBe(first.body.deviceFlowId);
    // Both-undefined: anonymous initiator, anonymous re-attach → same
    // caller. Verification fields ARE returned.
    expect(reattach.body.userCode).toBe('USER-1');
    expect(reattach.body.verificationUri).toBe('https://idp.example/verify');
    // No initiatorClientId echoed (none was set originally).
    expect(reattach.body).not.toHaveProperty('initiatorClientId');
  });

  it('GET /workspace/auth/device-flow/:id returns 200 for known + 404 for unknown', async () => {
    const { app } = buildApp({ token: 'tkn' });
    const post = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    const id = post.body.deviceFlowId as string;
    const ok = await request(app)
      .get(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(ok.status).toBe(200);
    expect(ok.body.deviceFlowId).toBe(id);
    expect(ok.body.status).toBe('pending');

    const missing = await request(app)
      .get('/workspace/auth/device-flow/nonexistent-id')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('device_flow_not_found');
  });

  it('DELETE on pending → 204; idempotent on already-cancelled → 204; unknown → 404', async () => {
    const { app } = buildApp({ token: 'tkn' });
    const post = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    const id = post.body.deviceFlowId as string;
    const first = await request(app)
      .delete(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(first.status).toBe(204);
    const second = await request(app)
      .delete(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    // Idempotent: terminal entries return 204 no-op.
    expect(second.status).toBe(204);
    const missing = await request(app)
      .delete('/workspace/auth/device-flow/nonexistent-id')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(missing.status).toBe(404);
  });

  it('GET /workspace/auth/status surfaces pending flows and supported providers', async () => {
    const { app } = buildApp({ token: 'tkn' });
    const start = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    const id = start.body.deviceFlowId as string;
    const status = await request(app)
      .get('/workspace/auth/status')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(status.status).toBe(200);
    expect(status.body.v).toBe(1);
    expect(status.body.supportedDeviceFlowProviders).toContain('qwen-oauth');
    expect(status.body.pendingDeviceFlows).toHaveLength(1);
    expect(status.body.pendingDeviceFlows[0].deviceFlowId).toBe(id);
    // Status payload MUST NOT echo userCode/verificationUri.
    const json = JSON.stringify(status.body);
    expect(json).not.toContain('USER-1');
    expect(json).not.toContain('idp.example');
  });

  it('capability tag auth_device_flow is advertised unconditionally', async () => {
    const { app } = buildApp({ token: 'tkn' });
    const res = await request(app)
      .get('/capabilities')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    expect(res.body.features).toContain('auth_device_flow');
  });

  it.each([
    { protocol: 'openai', wireApi: 'unknown' },
    { protocol: 'openai', wireApi: null },
    { protocol: 'anthropic', wireApi: 'responses' },
    { protocol: 'gemini', wireApi: 'chat-completions' },
  ])(
    'POST /workspace/auth/provider rejects incompatible api before installation: %j',
    async (selection) => {
      const installAuthProvider = vi.fn();
      const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
        bridge: fakeBridge(),
        installAuthProvider,
      });
      const res = await request(app)
        .post('/workspace/auth/provider')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          providerId: 'custom-openai-compatible',
          apiKey: 'sk-test',
          ...selection,
        });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_api');
      expect(installAuthProvider).not.toHaveBeenCalled();
    },
  );

  it.each([{ protocol: 'openai', wireApi: 'responses' }])(
    'POST /workspace/auth/provider accepts OpenAI API selection: %j',
    async (selection) => {
      const installAuthProvider = vi
        .fn()
        .mockResolvedValue({ v: 1, message: 'Saved' });
      const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
        bridge: fakeBridge(),
        installAuthProvider,
      });
      const res = await request(app)
        .post('/workspace/auth/provider')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          providerId: 'custom-openai-compatible',
          apiKey: 'sk-test',
          ...selection,
        });
      expect(res.status).toBe(200);
      expect(installAuthProvider).toHaveBeenCalledWith(
        expect.objectContaining(selection),
        expect.any(Function),
      );
    },
  );

  it('POST /workspace/auth/provider does not change a fixed provider protocol via the legacy alias', async () => {
    const installAuthProvider = vi.fn();
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge: fakeBridge(),
      installAuthProvider,
    });
    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'deepseek',
        apiKey: 'sk-test',
        protocol: 'openai-responses',
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unsupported_protocol');
    expect(installAuthProvider).not.toHaveBeenCalled();
  });

  it('POST /workspace/auth/provider rejects unsupported protocol values', async () => {
    const installAuthProvider = vi.fn();
    const bridge = fakeBridge();
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      installAuthProvider,
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        protocol: 'qwen-oauth',
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('unsupported_protocol');
    expect(installAuthProvider).not.toHaveBeenCalled();
  });

  it('POST /workspace/auth/provider rejects private baseUrl values', async () => {
    const installAuthProvider = vi.fn();
    const bridge = fakeBridge();
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      installAuthProvider,
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'http://127.0.0.1:11434/v1',
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_base_url');
    expect(installAuthProvider).not.toHaveBeenCalled();
  });

  it('POST /workspace/auth/provider rejects private IPv6 baseUrl values', async () => {
    const installAuthProvider = vi.fn();
    const bridge = fakeBridge();
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      installAuthProvider,
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'http://[::1]:11434/v1',
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_base_url');
    expect(installAuthProvider).not.toHaveBeenCalled();
  });

  it('POST /workspace/auth/provider rejects IPv4-mapped IPv6 baseUrl values', async () => {
    const installAuthProvider = vi.fn();
    const bridge = fakeBridge();
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      installAuthProvider,
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'http://[::ffff:127.0.0.1]:11434/v1',
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_base_url');
    expect(installAuthProvider).not.toHaveBeenCalled();
  });

  it.each([
    'http://100.64.1.1:11434/v1',
    'http://[::]:11434/v1',
    'http://[febf::1]:11434/v1',
    'http://[::ffff:169.254.169.254]:11434/v1',
  ])(
    'POST /workspace/auth/provider rejects private baseUrl %s',
    async (baseUrl) => {
      const installAuthProvider = vi.fn();
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
        bridge,
        installAuthProvider,
      });

      const res = await request(app)
        .post('/workspace/auth/provider')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          providerId: 'custom-openai-compatible',
          apiKey: 'sk-test',
          baseUrl,
        });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_base_url');
      expect(installAuthProvider).not.toHaveBeenCalled();
    },
  );

  it('POST /workspace/auth/provider allows private baseUrl values when explicitly enabled', async () => {
    const installAuthProvider = vi.fn().mockResolvedValue({
      v: 1,
      providerId: 'custom-openai-compatible',
      providerLabel: 'Custom OpenAI',
      authType: 'openai',
      baseUrl: 'http://127.0.0.1:11434/v1',
      message: 'ok',
    });
    const bridge = fakeBridge();
    const invokeWorkspaceCommand = vi.spyOn(bridge, 'invokeWorkspaceCommand');
    const app = createServeApp(
      {
        ...baseOpts,
        token: 'tkn',
        allowPrivateAuthBaseUrl: true,
      },
      undefined,
      {
        bridge,
        installAuthProvider,
      },
    );

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'http://127.0.0.1:11434/v1/',
      });

    expect(res.status).toBe(200);
    expect(installAuthProvider).toHaveBeenCalledWith(
      {
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'http://127.0.0.1:11434/v1',
      },
      expect.any(Function),
    );
    expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
      'qwen/control/workspace/model-providers/reload',
      { cwd: process.cwd() },
      { timeoutMs: 30_000 },
    );
    expect(res.body.runtimeSync).toEqual({ status: 'applied' });
  });

  it('POST /workspace/auth/provider syncs the active primary runtime after replacement', async () => {
    const initialReloadModelProviders = vi
      .fn()
      .mockResolvedValue({ status: 'applied' });
    const initialBridge = fakeBridge();
    const initialRuntime = makeWorkspaceRuntimeForTest({
      workspaceId: 'primary-id',
      workspaceCwd: WS_BOUND,
      primary: true,
      bridge: initialBridge,
      workspaceService: {
        reloadModelProviders: initialReloadModelProviders,
      } as unknown as DaemonWorkspaceService,
    });
    const registry = createWorkspaceRegistry([initialRuntime]);
    const installAuthProvider = vi.fn().mockResolvedValue({
      v: 1,
      providerId: 'custom-openai-compatible',
      providerLabel: 'Custom OpenAI',
      authType: 'openai',
      message: 'ok',
    });
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge: initialBridge,
      workspaceRegistry: registry,
      installAuthProvider,
    });
    const replacementReloadModelProviders = vi
      .fn()
      .mockResolvedValue({ status: 'deferred' });
    const replacementRuntime = makeWorkspaceRuntimeForTest({
      workspaceId: 'primary-id',
      workspaceCwd: WS_BOUND,
      primary: true,
      bridge: fakeBridge(),
      workspaceService: {
        reloadModelProviders: replacementReloadModelProviders,
      } as unknown as DaemonWorkspaceService,
    });
    expect(registry.beginReplacement(registry.primaryEntry, 'policy-2')).toBe(
      true,
    );
    registry.activateReplacement(
      registry.primaryEntry,
      replacementRuntime,
      'policy-2',
    );

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'https://api.example.com/v1',
      });

    expect(res.status).toBe(200);
    expect(res.body.runtimeSync).toEqual({ status: 'deferred' });
    expect(replacementReloadModelProviders).toHaveBeenCalledOnce();
    expect(initialReloadModelProviders).not.toHaveBeenCalled();
  });

  it('POST /workspace/auth/provider reports failed when a user-scoped secondary runtime cannot sync', async () => {
    const qwenHome = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-provider-user-sync-'),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    await fsp.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ modelProviders: { openai: [{ id: 'gpt-4o' }] } }),
    );
    try {
      const primaryReloadModelProviders = vi
        .fn()
        .mockResolvedValue({ status: 'applied' });
      const secondaryReloadModelProviders = vi
        .fn()
        .mockResolvedValue({ status: 'failed' });
      const primaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
          workspaceService: {
            reloadModelProviders: primaryReloadModelProviders,
          } as unknown as DaemonWorkspaceService,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary-id',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: fakeBridge(),
          workspaceService: {
            reloadModelProviders: secondaryReloadModelProviders,
          } as unknown as DaemonWorkspaceService,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, token: 'tkn', workspace: WS_BOUND },
        undefined,
        {
          bridge: primaryBridge,
          workspaceRegistry: registry,
          installAuthProvider: vi.fn().mockResolvedValue({
            v: 1,
            providerId: 'custom-openai-compatible',
            providerLabel: 'Custom OpenAI',
            authType: 'openai',
            message: 'ok',
          }),
        },
      );

      const res = await request(app)
        .post('/workspace/auth/provider')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          providerId: 'custom-openai-compatible',
          apiKey: 'sk-test',
          baseUrl: 'https://api.example.com/v1',
        });

      expect(res.status).toBe(200);
      expect(res.body.runtimeSync).toEqual({ status: 'failed' });
      expect(primaryReloadModelProviders).toHaveBeenCalledWith({
        originatorClientId: undefined,
        route: 'POST /workspace/auth/provider',
        workspaceCwd: WS_BOUND,
      });
      expect(secondaryReloadModelProviders).toHaveBeenCalledWith({
        originatorClientId: undefined,
        route: 'POST /workspace/auth/provider',
        workspaceCwd: WS_DIFFERENT,
      });
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      await fsp.rm(qwenHome, { recursive: true, force: true });
    }
  });

  it('POST /workspace/auth/provider keeps workspace-scoped sync on the primary runtime', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-provider-workspace-sync-'),
    );
    const secondary = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-provider-workspace-secondary-'),
    );
    await fsp.mkdir(path.join(workspace, '.qwen'));
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ modelProviders: { openai: [{ id: 'gpt-4o' }] } }),
    );
    try {
      const primaryReloadModelProviders = vi
        .fn()
        .mockResolvedValue({ status: 'applied' });
      const secondaryReloadModelProviders = vi.fn();
      const primaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: workspace,
          primary: true,
          bridge: primaryBridge,
          workspaceService: {
            reloadModelProviders: primaryReloadModelProviders,
          } as unknown as DaemonWorkspaceService,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary-id',
          workspaceCwd: secondary,
          primary: false,
          bridge: fakeBridge(),
          workspaceService: {
            reloadModelProviders: secondaryReloadModelProviders,
          } as unknown as DaemonWorkspaceService,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, token: 'tkn', workspace },
        undefined,
        {
          bridge: primaryBridge,
          workspaceRegistry: registry,
          installAuthProvider: vi.fn().mockResolvedValue({
            v: 1,
            providerId: 'custom-openai-compatible',
            providerLabel: 'Custom OpenAI',
            authType: 'openai',
            message: 'ok',
          }),
        },
      );

      const res = await request(app)
        .post('/workspace/auth/provider')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          providerId: 'custom-openai-compatible',
          apiKey: 'sk-test',
          baseUrl: 'https://api.example.com/v1',
        });

      expect(res.status).toBe(200);
      expect(res.body.runtimeSync).toEqual({ status: 'applied' });
      expect(primaryReloadModelProviders).toHaveBeenCalledOnce();
      expect(secondaryReloadModelProviders).not.toHaveBeenCalled();
    } finally {
      await Promise.all([
        fsp.rm(workspace, { recursive: true, force: true }),
        fsp.rm(secondary, { recursive: true, force: true }),
      ]);
    }
  });

  it('DELETE /workspace/models syncs the active primary runtime after replacement', async () => {
    const qwenHome = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-model-runtime-sync-'),
    );
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    await fsp.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        modelProviders: { openai: [{ id: 'gpt-4o' }] },
      }),
    );
    try {
      const initialReloadModelProviders = vi
        .fn()
        .mockResolvedValue({ status: 'applied' });
      const initialBridge = fakeBridge();
      const initialRuntime = makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: initialBridge,
        workspaceService: {
          reloadModelProviders: initialReloadModelProviders,
        } as unknown as DaemonWorkspaceService,
      });
      const secondaryReloadModelProviders = vi
        .fn()
        .mockResolvedValue({ status: 'applied' });
      const secondaryRuntime = makeWorkspaceRuntimeForTest({
        workspaceId: 'secondary-id',
        workspaceCwd: WS_DIFFERENT,
        primary: false,
        bridge: fakeBridge(),
        workspaceService: {
          reloadModelProviders: secondaryReloadModelProviders,
        } as unknown as DaemonWorkspaceService,
      });
      const registry = createWorkspaceRegistry([
        initialRuntime,
        secondaryRuntime,
      ]);
      const app = createServeApp(
        { ...baseOpts, token: 'tkn', workspace: WS_BOUND },
        undefined,
        {
          bridge: initialBridge,
          workspaceRegistry: registry,
          persistSettings: vi.fn().mockResolvedValue(undefined),
        },
      );
      const replacementReloadModelProviders = vi
        .fn()
        .mockResolvedValue({ status: 'deferred' });
      const replacementRuntime = makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge: fakeBridge(),
        workspaceService: {
          reloadModelProviders: replacementReloadModelProviders,
        } as unknown as DaemonWorkspaceService,
      });
      expect(registry.beginReplacement(registry.primaryEntry, 'policy-2')).toBe(
        true,
      );
      registry.activateReplacement(
        registry.primaryEntry,
        replacementRuntime,
        'policy-2',
      );

      const res = await request(app)
        .delete('/workspace/models')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ authType: 'openai', modelId: 'gpt-4o' });

      expect(res.status).toBe(200);
      expect(res.body.runtimeSync).toEqual({ status: 'applied' });
      expect(replacementReloadModelProviders).toHaveBeenCalledOnce();
      expect(secondaryReloadModelProviders).toHaveBeenCalledOnce();
      expect(initialReloadModelProviders).not.toHaveBeenCalled();
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      await fsp.rm(qwenHome, { recursive: true, force: true });
    }
  });

  it('POST /workspace/auth/provider reports model purpose conflicts as a client error', async () => {
    const installAuthProvider = vi
      .fn()
      .mockRejectedValue(
        new ProviderInstallError(
          'This install would replace a model configured for another purpose.',
          'modelPurpose',
          AuthType.USE_OPENAI,
        ),
      );
    const bridge = fakeBridge();
    const invokeWorkspaceCommand = vi.spyOn(bridge, 'invokeWorkspaceCommand');
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      installAuthProvider,
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'https://api.example.com/v1',
        modelIds: ['image-01'],
        advancedConfig: { purpose: 'image' },
      });

    expect(installAuthProvider).toHaveBeenCalledOnce();
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      code: 'model_purpose_conflict',
      error:
        'This install would replace a model configured for another purpose.',
    });
    expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
  });

  it('POST /workspace/auth/provider reports invalid API key as a client error', async () => {
    const installAuthProvider = vi.fn();
    const bridge = fakeBridge();
    const invokeWorkspaceCommand = vi.spyOn(bridge, 'invokeWorkspaceCommand');
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      installAuthProvider,
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'qwencloud-standard',
        apiKey: 'sk-sp-not-a-real-key',
        baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
      });

    expect(installAuthProvider).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'invalid_api_key',
    });
    expect(res.body.error).toContain('Token Plan');
    expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
  });

  it('POST /workspace/auth/provider passes padded valid keys through to installAuthProvider', async () => {
    const installAuthProvider = vi.fn().mockResolvedValue({
      v: 1,
      providerId: 'qwencloud-standard',
      providerLabel: 'Standard API Key',
      authType: 'openai',
      message: 'ok',
    });
    const bridge = fakeBridge();
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      installAuthProvider,
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'qwencloud-standard',
        apiKey: '  sk-valid-pay-as-you-go-key  ',
        baseUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
      });

    expect(res.status).toBe(200);
    expect(installAuthProvider).toHaveBeenCalledOnce();
    expect(installAuthProvider.mock.calls[0][0]).toMatchObject({
      apiKey: 'sk-valid-pay-as-you-go-key',
    });
  });

  it('POST /workspace/auth/provider returns a warning state when runtime sync fails after persistence', async () => {
    const installAuthProvider = vi.fn().mockResolvedValue({
      v: 1,
      providerId: 'custom-openai-compatible',
      providerLabel: 'Custom OpenAI',
      authType: 'openai',
      baseUrl: 'https://api.example.com/v1',
      message: 'ok',
    });
    const bridge = fakeBridge();
    vi.spyOn(bridge, 'invokeWorkspaceCommand').mockRejectedValueOnce(
      new Error('child rejected reload'),
    );
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      installAuthProvider,
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'https://api.example.com/v1',
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      v: 1,
      providerId: 'custom-openai-compatible',
      runtimeSync: { status: 'failed' },
    });
    expect(installAuthProvider).toHaveBeenCalledOnce();
  });

  it('POST /workspace/auth/provider preserves generation-close semantics during runtime sync', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    const bridge = fakeBridge();
    const workspaceService = {
      reloadModelProviders: vi.fn(async () => {
        generationGuard.close();
        generationGuard.assertOpen();
        return { status: 'applied' as const };
      }),
    } as unknown as DaemonWorkspaceService;
    const runtime = makeWorkspaceRuntimeForTest({
      workspaceId: 'primary-id',
      workspaceCwd: WS_BOUND,
      primary: true,
      bridge,
      generationGuard,
      workspaceService,
    });
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      workspaceRegistry: createWorkspaceRegistry([runtime]),
      installAuthProvider: vi.fn().mockResolvedValue({
        v: 1,
        providerId: 'custom-openai-compatible',
        providerLabel: 'Custom OpenAI',
        authType: 'openai',
        message: 'ok',
      }),
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'https://api.example.com/v1',
      });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  it('POST /workspace/auth/provider filters invalid advanced numeric fields', async () => {
    const installAuthProvider = vi.fn().mockResolvedValue({
      v: 1,
      providerId: 'custom-openai-compatible',
      providerLabel: 'Custom OpenAI',
      authType: 'openai',
      baseUrl: 'https://api.example.com/v1',
      message: 'ok',
    });
    const bridge = fakeBridge();
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      installAuthProvider,
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'https://api.example.com/v1/',
        advancedConfig: {
          enableThinking: true,
          contextWindowSize: -1,
          maxTokens: 8192,
        },
      });

    expect(res.status).toBe(200);
    expect(installAuthProvider).toHaveBeenCalledWith(
      {
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'https://api.example.com/v1',
        advancedConfig: {
          enableThinking: true,
          maxTokens: 8192,
        },
      },
      expect.any(Function),
    );
  });

  it('POST /workspace/auth/provider passes the current generation guard into persistence', async () => {
    const bridge = fakeBridge();
    const generationGuard = createWorkspaceGenerationGuard();
    const runtime = makeWorkspaceRuntimeForTest({
      workspaceId: 'primary-id',
      workspaceCwd: WS_BOUND,
      primary: true,
      bridge,
      generationGuard,
    });
    const installAuthProvider = vi.fn(
      async (_request, assertGenerationOpen?: () => void) => {
        generationGuard.close();
        assertGenerationOpen?.();
        throw new Error('expected generation assertion to throw');
      },
    );
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      workspaceRegistry: createWorkspaceRegistry([runtime]),
      installAuthProvider,
    });

    const res = await request(app)
      .post('/workspace/auth/provider')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'https://api.example.com/v1/',
      });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(installAuthProvider).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'custom-openai-compatible' }),
      expect.any(Function),
    );
  });

  it('upstream provider.start failure → 502 upstream_error, not 500', async () => {
    // PR 21 fold-in 0 P1-14: provider throwing UpstreamDeviceFlowError
    // must surface as 502 with code:'upstream_error' instead of falling
    // through `sendBridgeError`'s generic 500 path. Build a fake
    // provider whose start always throws.
    const failingProvider: DeviceFlowProvider = {
      providerId: 'qwen-oauth',
      async start() {
        throw new UpstreamDeviceFlowError('mocked upstream outage');
      },
      async poll() {
        return { kind: 'pending' as const };
      },
    };
    const bridge = fakeBridge();
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      deviceFlowProviders: [failingProvider],
    });
    const res = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('upstream_error');
    expect(res.body.error).toContain('mocked upstream outage');
  });

  it('sweeper-driven auto-expiry transitions a stale entry to status:error and surfaces over GET', async () => {
    // PR 21 fold-in 0 P1-13: cover the time-based expiry path via an
    // injected registry with a controlled clock + manual sweeper trigger.
    const fakeProvider: DeviceFlowProvider = {
      providerId: 'qwen-oauth',
      async start() {
        return {
          deviceCode: brandSecret('device-1'),
          pkceVerifier: brandSecret('pkce-1'),
          userCode: 'USER-1',
          verificationUri: 'https://idp.example/verify',
          expiresIn: 60, // 60 seconds
        };
      },
      async poll() {
        // Stays pending; the sweeper drives terminal state via expiresAt.
        return { kind: 'pending' as const };
      },
    };

    let now = 1_700_000_000_000;
    const intervalsRegistered: Array<{ cb: () => void }> = [];
    const registry = new DeviceFlowRegistry({
      events: { publish: () => {} },
      resolveProvider: (id) => (id === 'qwen-oauth' ? fakeProvider : undefined),
      now: () => now,
      // Run polls forever-deferred; sweeper interval is what we drive.
      schedule: (_ms, _cb) => ({ cancelled: false }) as never,
      clearScheduled: () => {},
      scheduleInterval: (_ms, cb) => {
        const handle = { cb, cancelled: false };
        intervalsRegistered.push(handle);
        return handle as never;
      },
      clearScheduledInterval: () => {},
    });

    const bridge = fakeBridge();
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      deviceFlowRegistry: registry,
    });

    const startRes = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    expect(startRes.status).toBe(201);
    const id = startRes.body.deviceFlowId as string;

    // Drive the clock past expiresAt and trigger the sweeper.
    now += 61_000;
    for (const interval of intervalsRegistered) interval.cb();

    const stateRes = await request(app)
      .get(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(stateRes.status).toBe(200);
    // Time-based expiry transitions to status='expired' with errorKind='expired_token'.
    expect(stateRes.body.status).toBe('expired');
    expect(stateRes.body.errorKind).toBe('expired_token');
    registry.dispose();
  });

  // PR #4255 fold-in 10 #4 — HTTP route contract coverage. Round-8
  // wenshao thread `Cvx93` flagged that the existing 4 it()'s
  // covered the happy paths but missed the malformed-input,
  // resource-cap, and strict-bearer error envelopes that SDK
  // consumers depend on for retry / surface routing. Each case
  // here is a supertest one-liner asserting status code + `code:`
  // discriminator.

  it('POST with missing providerId returns 400 invalid_request', async () => {
    // PR 21 fold-in W2 split the 400 envelope into `invalid_request`
    // (caller-shape error: missing/non-string body field) vs
    // `unsupported_provider` (well-shaped but the providerId isn't
    // in the supported tuple). This pins that split.
    const { app } = buildApp({ token: 'tkn' });
    const res = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({}); // no providerId at all
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_request');
    expect(res.body.error).toContain('providerId');
  });

  it('POST with non-string providerId returns 400 invalid_request', async () => {
    const { app } = buildApp({ token: 'tkn' });
    const res = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 42 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_request');
  });

  it('POST returns 409 too_many_active_flows when registry cap is reached', async () => {
    // Inject a fake registry whose `start` always throws the cap error.
    const fakeRegistry = {
      start: async () => {
        throw new TooManyActiveDeviceFlowsError();
      },
      get: () => undefined,
      cancel: () => undefined,
      listPending: () => [],
      dispose: () => {},
    } as unknown as DeviceFlowRegistryType;

    const bridge = fakeBridge();
    const app = createServeApp({ ...baseOpts, token: 'tkn' }, undefined, {
      bridge,
      deviceFlowRegistry: fakeRegistry,
    });

    const res = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('too_many_active_flows');
  });

  it('DELETE fails closed in a non-trusted no-token embed', async () => {
    const { app } = buildApp({ token: undefined, hostname: '0.0.0.0' });
    const res = await request(app)
      .delete('/workspace/auth/device-flow/some-id')
      .set('Host', `0.0.0.0:${baseOpts.port}`);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('token_required');
  });

  it('GET /workspace/auth/device-flow/:id is strict-gated; GET /workspace/auth/status is read-only', async () => {
    // The two GETs have ASYMMETRIC auth posture by design:
    // - `GET /workspace/auth/device-flow/:id` returns `userCode` for
    //   pending entries (only when caller's clientId matches the
    //   initiator — see follow-up review thread test below). fold-in
    //   (round-4 #1) added `mutate({strict:true})` to close the
    //   info-disclosure asymmetry vs. the strict POST/DELETE.
    // - `GET /workspace/auth/status` intentionally redacts userCode
    //   (lists only deviceFlowId/providerId/expiresAt), so its non-strict gate
    //   preserves compatibility even for a non-trusted token-less embed.
    const { app } = buildApp({ token: undefined, hostname: '0.0.0.0' });
    const flowGet = await request(app)
      .get('/workspace/auth/device-flow/no-such-id')
      .set('Host', `0.0.0.0:${baseOpts.port}`);
    expect(flowGet.status).toBe(401);
    expect(flowGet.body.code).toBe('token_required');
    // Status, by contrast, stays reachable because its gate is non-strict.
    const status = await request(app)
      .get('/workspace/auth/status')
      .set('Host', `0.0.0.0:${baseOpts.port}`);
    expect(status.status).toBe(200);
  });

  it('GET /workspace/auth/device-flow/:id only echoes userCode/verificationUri/initiatorClientId to caller matching the initiator', async () => {
    // PR #4255 follow-up review thread (deepseek-v4-pro): the GET
    // response shape is symmetrized with the POST take-over response.
    // An anonymous caller, or a caller identifying as a different
    // client, only sees the public envelope (status/timestamps/error
    // fields) — never the verification code or the initiator id.
    const { app } = buildApp({ token: 'tkn' });
    const post = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', 'sdk-A')
      .send({ providerId: 'qwen-oauth' });
    const id = post.body.deviceFlowId as string;
    expect(typeof id).toBe('string');

    const matchingCaller = await request(app)
      .get(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', 'sdk-A');
    expect(matchingCaller.status).toBe(200);
    expect(matchingCaller.body.deviceFlowId).toBe(id);
    expect(matchingCaller.body.userCode).toBe('USER-1');
    expect(matchingCaller.body.verificationUri).toBe(
      'https://idp.example/verify',
    );
    expect(matchingCaller.body.initiatorClientId).toBe('sdk-A');

    const anonymousCaller = await request(app)
      .get(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(anonymousCaller.status).toBe(200);
    expect(anonymousCaller.body.deviceFlowId).toBe(id);
    expect(anonymousCaller.body).not.toHaveProperty('userCode');
    expect(anonymousCaller.body).not.toHaveProperty('verificationUri');
    expect(anonymousCaller.body).not.toHaveProperty('verificationUriComplete');
    expect(anonymousCaller.body).not.toHaveProperty('initiatorClientId');

    const differentCaller = await request(app)
      .get(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', 'sdk-B');
    expect(differentCaller.status).toBe(200);
    expect(differentCaller.body.deviceFlowId).toBe(id);
    expect(differentCaller.body).not.toHaveProperty('userCode');
    expect(differentCaller.body).not.toHaveProperty('verificationUri');
    expect(differentCaller.body).not.toHaveProperty('verificationUriComplete');
    expect(differentCaller.body).not.toHaveProperty('initiatorClientId');
  });

  it('GET /workspace/auth/device-flow/:id returns 400 invalid_client_id when X-Qwen-Client-Id is malformed (qwen-latest review N3)', async () => {
    // PR #4291 follow-up review (qwen-latest, N3): the GET handler's
    // strict-clientId behavior — added in this PR to drive the
    // `callerIsInitiator` gate — was documented in JSDoc but not
    // pinned in CI. A future refactor that removes or reorders the
    // `parseClientIdHeader` call would silently revert the contract
    // change. Pin: a malformed header (>128 chars or invalid chars)
    // returns 400 `invalid_client_id` from THIS specific GET route.
    const { app } = buildApp({ token: 'tkn' });
    const post = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    const id = post.body.deviceFlowId as string;

    // Over-length: 129 chars.
    const tooLong = 'a'.repeat(129);
    const tooLongRes = await request(app)
      .get(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', tooLong);
    expect(tooLongRes.status).toBe(400);
    expect(tooLongRes.body.code).toBe('invalid_client_id');

    // Invalid characters (spaces / quotes — anything outside the
    // allowed token charset).
    const badChars = await request(app)
      .get(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', 'has spaces and "quotes"');
    expect(badChars.status).toBe(400);
    expect(badChars.body.code).toBe('invalid_client_id');
  });

  it('GET /workspace/auth/device-flow/:id returns userCode for an anonymously-started flow when the GET caller is also anonymous', async () => {
    // PR #4291 follow-up review (qwen-latest, #3): the original
    // gate required both `initiatorClientId` AND `callerClientId`
    // to be defined and equal — which silently locked anonymous-
    // started flows out of their own data (the SDK that didn't
    // pass `X-Qwen-Client-Id` on POST also doesn't pass it on
    // GET, but the response body switched from "useful" to
    // "redacted public envelope" with HTTP 200 and no error). Fix:
    // also accept `both undefined` as the same caller. The gate's
    // purpose is to prevent CROSS-client reads, not to lock
    // anonymous flows out of themselves.
    const { app } = buildApp({ token: 'tkn' });
    // Start anonymously (no X-Qwen-Client-Id header).
    const post = await request(app)
      .post('/workspace/auth/device-flow')
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ providerId: 'qwen-oauth' });
    const id = post.body.deviceFlowId as string;
    expect(typeof id).toBe('string');
    // Anonymous GET — must still see the verification fields.
    const anonGet = await request(app)
      .get(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(anonGet.status).toBe(200);
    expect(anonGet.body.deviceFlowId).toBe(id);
    expect(anonGet.body.userCode).toBe('USER-1');
    expect(anonGet.body.verificationUri).toBe('https://idp.example/verify');
    // No initiatorClientId — there wasn't one (anonymous start).
    expect(anonGet.body).not.toHaveProperty('initiatorClientId');
    // An IDENTIFIED caller, however, is NOT the same caller —
    // they don't get the verification fields.
    const identified = await request(app)
      .get(`/workspace/auth/device-flow/${id}`)
      .set('Authorization', 'Bearer tkn')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .set('X-Qwen-Client-Id', 'sdk-X');
    expect(identified.status).toBe(200);
    expect(identified.body).not.toHaveProperty('userCode');
    expect(identified.body).not.toHaveProperty('verificationUri');
  });
});
