/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { makeFakeBridge } from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';

describe('linked follow-up ownership', () => {
  const parent = 'daemon-link:grant-a:caller';
  const child = { sourceType: 'sub_session', parentSessionId: parent };
  const workspaceCwd = '/srv/workspace';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['archived', 'archived', child, child],
    ['ambiguous', 'conflict', child, child],
    ['unreadable', 'active', undefined, child],
    ['local', 'active', { ...child, parentSessionId: 'caller' }, child],
    [
      'another grant',
      'active',
      { ...child, parentSessionId: 'daemon-link:grant-b:caller' },
      child,
    ],
    [
      'another caller',
      'active',
      { ...child, parentSessionId: 'daemon-link:grant-a:other' },
      child,
    ],
    ['wrong source', 'active', { ...child, sourceType: 'side_task' }, child],
    [
      'different live parent',
      'active',
      child,
      { ...child, parentSessionId: 'other' },
    ],
    [
      'different live workspace',
      'active',
      child,
      { ...child, workspaceCwd: '/srv/other' },
    ],
  ] as const)(
    'refuses %s before attaching or dispatching',
    async (_, state, stored, live) => {
      const sessionId = randomUUID();
      vi.spyOn(
        SessionService.prototype,
        'getSessionLocation',
      ).mockResolvedValue(state);
      vi.spyOn(
        SessionService.prototype,
        'readCreationMetadataIfReadable',
      ).mockResolvedValue(stored);
      const fake = makeFakeBridge({ resumable: [sessionId] });
      const summary = fake.bridge.getSessionSummary(sessionId);
      vi.spyOn(fake.bridge, 'getSessionSummary').mockReturnValue({
        ...summary,
        workspaceCwd,
        ...live,
      });
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        getArchiveCoordinator: () => new SessionArchiveCoordinator(),
        boundWorkspace: workspaceCwd,
      });
      await expect(
        launcher.launchForRemoteCaller(
          {
            sessionId,
            callerSessionId: parent,
            prompt: 'continue',
            completion: 'sent',
          },
          {
            approvalMode: ApprovalMode.DEFAULT,
            link: { capKey: 'daemon-link:grant-a' },
            assertCurrent() {},
            async deliverCompletion() {},
          },
        ),
      ).rejects.toMatchObject({ code: 'session_not_found' });
      expect(fake.resumes).toEqual([]);
      expect(fake.prompts).toEqual([]);
      expect(fake.spawns).toEqual([]);
    },
  );
});
