/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
  WorkspaceActivations,
  isMeasuredWorkspaceCapability,
  isWorkspaceToolCapability,
} from './managed-workspace-activation.js';

describe('measured workspace capability predicates', () => {
  it('admits both measured profiles and only those', () => {
    expect(
      isMeasuredWorkspaceCapability(MEASURED_WORKSPACE_CAPABILITY_DIGEST),
    ).toBe(true);
    expect(
      isMeasuredWorkspaceCapability(
        MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
      ),
    ).toBe(true);
    expect(isMeasuredWorkspaceCapability(WORKSPACE_CAPABILITY_DIGEST)).toBe(
      false,
    );
    expect(EXTERNAL_SHELL_CAPABILITY_DIGEST).toBe(
      'sha256:3c5d6034815a24441f8ba119e7f6f81baa09686d4bbfd7bbf3ce75837be2f840',
    );
    expect(
      isMeasuredWorkspaceCapability(
        'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ),
    ).toBe(false);
  });

  it('treats the terminal profile as a workspace tool capability', () => {
    expect(
      isWorkspaceToolCapability(MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST),
    ).toBe(true);
    expect(isWorkspaceToolCapability(WORKSPACE_CAPABILITY_DIGEST)).toBe(true);
  });

  it('derives the terminal digest from the canonical capability string', () => {
    // The Java control plane pins the same hex; a drift here would make the
    // relay refuse every terminal-capable binding.
    expect(MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST).toBe(
      `sha256:${createHash('sha256')
        .update('managed-workspace-execution/2;web-terminal/1')
        .digest('hex')}`,
    );
  });
});

describe('a Session that a restarted worker no longer knows', () => {
  it.each([
    { operation: 'release', isConfined: false, status: 200 },
    { operation: 'release', isConfined: true, status: 409 },
    { operation: 'activate', isConfined: false, status: 409 },
  ])(
    'answers $status to $operation (confined: $isConfined)',
    async ({ operation, isConfined, status }) => {
      const boot = {
        token: 'token',
        leaseId: 'lease',
        epoch: 1,
        runtimeInstanceId: 'instance',
        runtimeIncarnation: 'incarnation',
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      };
      const onRelease = vi.fn();
      const app = express();
      new WorkspaceActivations({ onRelease }).register(
        app,
        boot as never,
        { installed: () => undefined } as never,
        {
          isConfined,
          isAdmissionOpen: true,
          closeConfinedSessionAdmission: () => true,
          hasActiveSession: () => false,
          releaseSessionRegistrations: () => undefined,
        } as never,
      );
      const answer = await request(app)
        .post('/internal/managed-runtime/v3/activation')
        .set({
          Authorization: 'Bearer token',
          'Cache-Control': 'no-store',
          'X-Qwen-Managed-Lease-Id': 'lease',
          'X-Qwen-Managed-Lease-Epoch': '1',
        })
        .send({
          protocolVersion: 1,
          operation,
          profile: WORKSPACE_EXECUTION_PROFILE,
          contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
          contextDigest: `sha256:${'a'.repeat(64)}`,
          sessionId: 'session',
        });
      expect(answer.status).toBe(status);
      if (status === 200)
        expect(answer.body).toMatchObject({ operation, active: false });
      expect(onRelease).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    },
  );
});
