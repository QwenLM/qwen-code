/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

describe('POST /session/:id/prompt extension generation leases', () => {
  it('declines a lease when the session bridge lacks generation support', async () => {
    const bridge = fakeBridge();
    bridge.updateTurnSkillLease = vi.fn(async () => ({
      extensionGeneration: 0,
    }));
    const app = createServeApp(baseOpts, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });
    const result = await request(app)
      .post('/session/session-A/prompt')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({
        prompt: [{ type: 'text', text: 'demo' }],
        pinExtensions: true,
        expectedExtensionGeneration: 0,
      });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('turn_extension_lease_unavailable');
    expect(bridge.updateTurnSkillLease).not.toHaveBeenCalled();
    expect(bridge.promptCalls).toHaveLength(0);
  });
  it('ties extension-only receipts to the prompt, generation and pin mode', async () => {
    const bridge = fakeBridge();
    Object.assign(bridge, { supportsTurnExtensionStoreLease: true });
    bridge.updateTurnSkillLease = vi.fn(
      async (_session, _key, action, generation) =>
        action === 'prepareExtensions' && generation === 0
          ? { extensionGeneration: 0 }
          : {},
    );
    const app = createServeApp(baseOpts, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });
    const submit = (options: Record<string, unknown> = {}) =>
      request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'report' }],
          idempotencyKey: 'only',
          pinExtensions: true,
          expectedExtensionGeneration: 0,
          ...options,
        });
    expect((await submit({ expectedSkillDigest: 'a'.repeat(64) })).status).toBe(
      400,
    );
    expect((await submit({ requireSessionSkillEffects: true })).status).toBe(
      400,
    );
    expect((await submit({ expectedExtensionGeneration: 1 })).body.code).toBe(
      'turn_extension_generation_unavailable',
    );
    expect(bridge.promptCalls).toHaveLength(0);
    expect((await submit({ pinSkills: true })).status).toBe(400);
    const first = await submit();
    expect(first.status).toBe(202);
    expect(first.body.extensionGeneration).toBe(0);
    expect(first.body.skillDigest).toBeUndefined();
    expect((await submit({ pinSkills: false })).body).toMatchObject({
      promptId: first.body.promptId,
      deduplicated: true,
      extensionGeneration: 0,
    });
    for (const options of [
      { pinExtensions: false, expectedExtensionGeneration: undefined },
      { expectedExtensionGeneration: 1 },
      { prompt: [{ type: 'text', text: 'other' }] },
    ]) {
      expect((await submit(options)).body.code).toBe(
        'turn_extension_receipt_conflict',
      );
    }
    expect(bridge.promptCalls).toHaveLength(1);
  });

  it('admits only a confirmed extension generation and binds retries to it', async () => {
    const bridge = fakeBridge();
    Object.assign(bridge, { supportsTurnExtensionStoreLease: true });
    bridge.updateTurnSkillLease = vi.fn(
      async (_session, _key, action, generation) => {
        if (action === 'prepareExtensions' && generation === 7)
          return { extensionGeneration: 7 };
        if (action === 'prepareExtensions' && generation === 5)
          return { unsupportedExtensionComponent: true as const };
        return {};
      },
    );
    const app = createServeApp(baseOpts, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });
    const sid = 'session-A';
    const submit = (generation: number, idempotencyKey: string) =>
      request(app)
        .post(`/session/${sid}/prompt`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'extension prompt' }],
          pinExtensions: true,
          expectedExtensionGeneration: generation,
          idempotencyKey,
        });
    const unmanaged = await submit(5, 'unmanaged');
    expect(unmanaged.status).toBe(409);
    expect(unmanaged.body).toMatchObject({
      code: 'turn_extension_component_unsupported',
      sessionId: sid,
      definitivelyNotStarted: true,
    });
    const unavailable = await submit(6, 'not-admitted');
    expect(unavailable.status).toBe(409);
    expect(unavailable.body).toMatchObject({
      code: 'turn_extension_generation_unavailable',
      sessionId: sid,
      definitivelyNotStarted: true,
    });
    expect(bridge.promptCalls).toHaveLength(0);
    const first = await submit(7, 'same');
    expect(first.status).toBe(202);
    expect(first.body.extensionGeneration).toBe(7);
    expect((await submit(7, 'same')).body).toMatchObject({
      extensionGeneration: 7,
      promptId: first.body.promptId,
      deduplicated: true,
    });
    expect((await submit(8, 'same')).status).toBe(409);
    expect(bridge.promptCalls).toHaveLength(1);
  });

  it('replays the pinned admission cursor after later events and fences an epoch change', async () => {
    let cursor = 3;
    let epoch = 'first-epoch';
    const bridge = fakeBridge({
      getSessionLastEventIdImpl: () => cursor,
      getSessionEventEpochImpl: () => epoch,
    });
    Object.assign(bridge, { supportsTurnExtensionStoreLease: true });
    bridge.updateTurnSkillLease = vi.fn(async () => ({
      extensionGeneration: 7,
    }));
    const app = createServeApp(baseOpts, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });
    const submit = () =>
      request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          pinExtensions: true,
          expectedExtensionGeneration: 7,
          idempotencyKey: 'pin-replay-cursor',
          prompt: [{ type: 'text', text: 'hello' }],
        });
    const first = await submit();
    expect(first.status).toBe(202);
    cursor = 10;
    const replay = await submit();
    expect(replay.body).toMatchObject({
      promptId: first.body.promptId,
      lastEventId: 3,
      eventEpoch: epoch,
      deduplicated: true,
    });
    epoch = 'another-epoch';
    const stale = await submit();
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('turn_extension_receipt_conflict');
    expect(stale.body.definitivelyNotStarted).toBeUndefined();
    expect(bridge.promptCalls).toHaveLength(1);
  });

  it('holds one extension lease for concurrent retries and returns its original receipt', async () => {
    const bridge = fakeBridge();
    let completeCapture!: () => void;
    const capturing = new Promise<void>((resolve) => {
      completeCapture = resolve;
    });
    const update = vi.fn(
      async (_session: string, _key: string, action: string) => {
        if (action === 'prepareExtensions') {
          await capturing;
          return { extensionGeneration: 7 };
        }
        return {};
      },
    );
    Object.assign(bridge, { supportsTurnExtensionStoreLease: true });
    bridge.updateTurnSkillLease = update;
    const app = createServeApp(baseOpts, undefined, {
      bridge,
      primaryWorkspaceTrusted: true,
    });
    const capability = await request(app)
      .get('/capabilities')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(capability.body.features).not.toContain('turn_skill_file_snapshot');
    const body = {
      prompt: [{ type: 'text', text: 'pinned' }],
      pinExtensions: true,
      expectedExtensionGeneration: 7,
      idempotencyKey: 'pin-1',
    };
    const submit = (params = body) =>
      request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send(params);
    const first = submit().then((response) => response);
    const retry = submit().then((response) => response);
    try {
      await vi.waitFor(() => expect(update).toHaveBeenCalled());
    } finally {
      completeCapture();
    }
    const receipts = await Promise.all([first, retry]);
    expect(receipts.map((r) => r.status)).toEqual([202, 202]);
    expect(receipts.map((r) => r.body.extensionGeneration)).toEqual([7, 7]);
    expect(new Set(receipts.map((r) => r.body.promptId)).size).toBe(1);
    expect(receipts.filter((r) => r.body.deduplicated)).toHaveLength(1);
    expect(
      update.mock.calls.filter(
        ([, , action]) => action === 'prepareExtensions',
      ),
    ).toHaveLength(1);
    expect(bridge.promptCalls).toHaveLength(1);
    expect(bridge.promptCalls[0]?.req).not.toHaveProperty('pinSkills');
    expect(bridge.promptCalls[0]?.req).not.toHaveProperty(
      'expectedSkillDigest',
    );

    const wrong = await submit({
      ...body,
      expectedExtensionGeneration: 8,
    });
    expect(wrong.status).toBe(409);
    expect(wrong.body.code).toBe('turn_extension_receipt_conflict');
    const differentPayload = await submit({
      ...body,
      prompt: [{ type: 'text', text: 'other' }],
    });
    expect(differentPayload.status).toBe(409);
    expect(bridge.promptCalls).toHaveLength(1);
  });
});
