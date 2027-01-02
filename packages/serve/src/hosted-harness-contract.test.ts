/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostedHarnessContract,
  HOSTED_HARNESS_BOOT_ID_HEADER,
  HOSTED_HARNESS_CAPABILITY_DIGEST_ENV,
  HOSTED_HARNESS_PROTOCOL_HEADER,
  HOSTED_HARNESS_UPGRADE,
  HOSTED_HARNESS_WORK_URL_ENV,
  HOSTED_LIFECYCLE_V2_PROFILES_ENV,
  installHostedHarnessContractMiddleware,
  isHostedHarnessCapabilityDigest,
} from './hosted-harness-contract.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const BOOT_ID = '11111111-1111-4111-8111-111111111111';

afterEach(() => vi.unstubAllEnvs());

function createApp() {
  const app = express();
  installHostedHarnessContractMiddleware(
    app,
    createHostedHarnessContract(DIGEST, BOOT_ID),
  );
  app.get('/session/:id', (req, res) => {
    res.status(200).json({ sessionId: req.params['id'] });
  });
  app.get('/health', (_req, res) => {
    res.status(200).json({ ok: true });
  });
  return app;
}

describe('Hosted Harness private contract', () => {
  it('creates a stable capability envelope', () => {
    vi.stubEnv(HOSTED_LIFECYCLE_V2_PROFILES_ENV, undefined);
    const contract = createHostedHarnessContract(DIGEST, BOOT_ID.toUpperCase());

    expect(contract).toEqual({
      protocolVersions: { current: 1, supported: [1] },
      bootId: BOOT_ID,
      capabilityDigest: DIGEST,
      lifecycleProtocolVersion: 1,
      lifecycleV2Profiles: [
        'hosted-workspace-files/1',
        'hosted-workspace-shell/1',
        'hosted-workspace-confined-shell/1',
      ],
      titleProtocolVersion: 1,
      features: [
        'hosted_approval_resume_v1',
        'hosted_model_round_recovery_v1',
        'model-selection/1',
        'session-model-config/1',
        'reasoning-effort/1',
        'host-model-catalog/1',
        'model-reasoning/1',
        'shell-environment/1',
        'host-instructions/1',
        'disabled-skills/1',
        'side-query/1',
        'session-memory/1',
        'context-compression/1',
        'user-message-queue/1',
        'user-message-send-now/1',
        'public-child-agents/1',
        'external-workspace-package-children/1',
        'approval-selection/1',
        'ask-user-question-control/1',
        'auto-approval/1',
        'permission-rules/1',
        'live-approval-selection/1',
        'agent-definition-approval-selection/1',
        'external-shell-approval-selection/1',
        'plan-mode/1',
        'input-attachments/1',
        'session-skills/1',
        'session-skills/2',
        'managed-instructions/1',
        'workspace-rules/1',
        'workspace-shell-mcp/1',
        'session-mcp-management/1',
        'client-files/1',
        'session-extension-packages/1',
        'skill-allowed-tools/1',
        'mcp-trust/1',
        'subagent-approval-mode/1',
        'managed-package-preparation/1',
        'managed-runtime-skill-import/1',
        'recovery-cleanup/1',
        'targeted-cancel/1',
        'event-keepalive/1',
        'event-ingest/1',
        'web-fetch/1',
        'cross-workspace-delegation/1',
        'same-workspace-worktree-delegation/1',
        'hosted-workspace-external-files/1',
        'hosted-workspace-external-shell/1',
      ],
    });
    expect(Object.isFrozen(contract)).toBe(true);
    expect(Object.isFrozen(contract.protocolVersions)).toBe(true);
    expect(Object.isFrozen(contract.protocolVersions.supported)).toBe(true);
    expect(Object.isFrozen(contract.lifecycleV2Profiles)).toBe(true);
  });

  it('advertises only enabled exact lifecycle profiles', () => {
    expect(
      createHostedHarnessContract(DIGEST, BOOT_ID, ['hosted-workspace-shell/1'])
        .lifecycleV2Profiles,
    ).toEqual(['hosted-workspace-shell/1']);
    // shell/3 (the self-paced loop revision) is a supported lifecycle-v2
    // profile; the retired shell/2 below must stay refused.
    expect(
      createHostedHarnessContract(DIGEST, BOOT_ID, ['hosted-workspace-shell/3'])
        .lifecycleV2Profiles,
    ).toEqual(['hosted-workspace-shell/3']);
    // D3: ordinary files/1 joins the lifecycle-v2 profiles.
    expect(
      createHostedHarnessContract(DIGEST, BOOT_ID, ['hosted-workspace-files/1'])
        .lifecycleV2Profiles,
    ).toEqual(['hosted-workspace-files/1']);
    expect(() =>
      createHostedHarnessContract(DIGEST, BOOT_ID, [
        'hosted-workspace-shell/2',
      ]),
    ).toThrow('exact supported profiles');
    expect(() =>
      createHostedHarnessContract(DIGEST, BOOT_ID, [
        'hosted-workspace-mcp/1',
        'hosted-workspace-mcp/1',
      ]),
    ).toThrow('once');
  });

  it('advertises work pull and the holder channel only for a pool member with a work URL', () => {
    vi.stubEnv('QWEN_HOSTED_HARNESS_INSTANCE_ID', undefined);
    const features = (instanceId?: string, workPull?: boolean) =>
      createHostedHarnessContract(DIGEST, BOOT_ID, [], instanceId, workPull)
        .features;
    expect(features('pod-a', true)).toEqual(
      expect.arrayContaining([
        'harness-pool-owner/1',
        'harness-instance-lifecycle/1',
        'work-pull/1',
        'holder-channel/1',
        'first-placement/1',
        'managed-package-preparation-link/1',
        'hosted-session-import/1',
        'boot-lease/1',
      ]),
    );
    expect(features('pod-a', false)).not.toContain(
      'managed-package-preparation-link/1',
    );
    expect(features('pod-a', false)).not.toContain('hosted-session-import/1');
    expect(features('pod-a', false)).not.toContain('work-pull/1');
    expect(features('pod-a', false)).not.toContain('holder-channel/1');
    expect(features('pod-a', false)).not.toContain('first-placement/1');
    expect(features('pod-a', false)).not.toContain('boot-lease/1');
    expect(features(undefined, true)).not.toContain('work-pull/1');
    expect(features(undefined, true)).not.toContain('holder-channel/1');
    vi.stubEnv(HOSTED_HARNESS_WORK_URL_ENV, 'http://127.0.0.1:8081');
    expect(features('pod-a')).toContain('work-pull/1');
  });

  it('honors complete environment overrides, including explicit disablement', () => {
    vi.stubEnv(HOSTED_LIFECYCLE_V2_PROFILES_ENV, '');
    expect(createHostedHarnessContract(DIGEST).lifecycleV2Profiles).toEqual([]);
    vi.stubEnv(HOSTED_LIFECYCLE_V2_PROFILES_ENV, 'hosted-workspace-mcp/1');
    expect(createHostedHarnessContract(DIGEST).lifecycleV2Profiles).toEqual([
      'hosted-workspace-mcp/1',
    ]);
  });

  it('generates a fresh RFC UUID boot id by default', () => {
    const first = createHostedHarnessContract(DIGEST);
    const second = createHostedHarnessContract(DIGEST);

    expect(first.bootId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(second.bootId).not.toBe(first.bootId);
  });

  it('accepts only canonical lowercase SHA-256 capability digests', () => {
    expect(isHostedHarnessCapabilityDigest(DIGEST)).toBe(true);
    expect(isHostedHarnessCapabilityDigest(`sha256:${'A'.repeat(64)}`)).toBe(
      false,
    );
    expect(isHostedHarnessCapabilityDigest(`sha256:${'a'.repeat(63)}`)).toBe(
      false,
    );
    expect(() => createHostedHarnessContract('sha256:not-a-digest')).toThrow(
      `${HOSTED_HARNESS_CAPABILITY_DIGEST_ENV} must be sha256:<64 lowercase hex characters>.`,
    );
  });

  it('rejects invalid boot ids when creating a contract', () => {
    expect(() => createHostedHarnessContract(DIGEST, 'not-a-uuid')).toThrow(
      'Hosted Harness bootId must be an RFC UUID v1-v5.',
    );
  });

  it('requires the private protocol header', async () => {
    const response = await supertest(createApp()).get('/session/example');

    expect(response.status).toBe(426);
    expect(response.headers['upgrade']).toBe(HOSTED_HARNESS_UPGRADE);
    expect(response.headers['x-qwen-harness-boot-id']).toBe(BOOT_ID);
    expect(response.body).toEqual({
      error: 'Hosted Harness protocol version 1 is required.',
      code: 'hosted_harness_protocol_required',
    });
  });

  it('rejects an unsupported private protocol version', async () => {
    const response = await supertest(createApp())
      .get('/session/example')
      .set(HOSTED_HARNESS_PROTOCOL_HEADER, '2')
      .set(HOSTED_HARNESS_BOOT_ID_HEADER, BOOT_ID);

    expect(response.status).toBe(426);
    expect(response.headers['upgrade']).toBe(HOSTED_HARNESS_UPGRADE);
    expect(response.body.code).toBe('hosted_harness_protocol_required');
  });

  it('rejects malformed and stale boot ids', async () => {
    const missing = await supertest(createApp())
      .get('/session/example')
      .set(HOSTED_HARNESS_PROTOCOL_HEADER, '1');
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('invalid_hosted_harness_boot_id');

    const malformed = await supertest(createApp())
      .get('/session/example')
      .set(HOSTED_HARNESS_PROTOCOL_HEADER, '1')
      .set(HOSTED_HARNESS_BOOT_ID_HEADER, 'not-a-uuid');
    expect(malformed.status).toBe(400);
    expect(malformed.body.code).toBe('invalid_hosted_harness_boot_id');

    const stale = await supertest(createApp())
      .get('/session/example')
      .set(HOSTED_HARNESS_PROTOCOL_HEADER, '1')
      .set(
        HOSTED_HARNESS_BOOT_ID_HEADER,
        '22222222-2222-4222-8222-222222222222',
      );
    expect(stale.status).toBe(409);
    expect(stale.headers['x-qwen-harness-boot-id']).toBe(BOOT_ID);
    expect(stale.body.code).toBe('hosted_harness_generation_mismatch');
  });

  it('passes a matching generation to the session route', async () => {
    const response = await supertest(createApp())
      .get('/session/example')
      .set(HOSTED_HARNESS_PROTOCOL_HEADER, '1')
      .set(HOSTED_HARNESS_BOOT_ID_HEADER, BOOT_ID.toUpperCase());

    expect(response.status).toBe(200);
    expect(response.headers['x-qwen-harness-boot-id']).toBe(BOOT_ID);
    expect(response.body).toEqual({ sessionId: 'example' });
  });

  it('does not affect routes outside its mount point', async () => {
    const response = await supertest(createApp()).get('/health');

    expect(response.status).toBe(200);
    expect(response.headers['x-qwen-harness-boot-id']).toBeUndefined();
  });

  it('leaves ordinary session routes unchanged when no contract is installed', async () => {
    const app = express();
    installHostedHarnessContractMiddleware(app, undefined);
    app.get('/session/:id', (req, res) => {
      res.status(200).json({ sessionId: req.params['id'] });
    });

    const response = await supertest(app).get('/session/example');

    expect(response.status).toBe(200);
    expect(response.headers['x-qwen-harness-boot-id']).toBeUndefined();
  });
});
