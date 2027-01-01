/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_INBOX_AGENT_LEARNING } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { dispatch, fixture, reply } from './case-execution.test-helper.js';
import { sig } from './inbox-fixtures.test-helper.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(['learning', 'scope'])(
  'holds without an observation when %s changes during planning',
  async (change) => {
    const f = await fixture();
    f.settings.mode = 'observe';
    f.settings.learning = { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true };
    const capture = vi.fn();
    f.deps.onObservation = capture;
    f.run.mockImplementationOnce(async () => {
      if (change === 'learning')
        f.settings.learning = DEFAULT_INBOX_AGENT_LEARNING;
      if (change === 'scope') f.settings.workspaceIds = [];
      f.view.revision++;
      return reply(dispatch);
    });
    const hooks = f.hooks();
    await hooks.decide(hooks.work()[0]!, 1, sig());
    expect(f.run).toHaveBeenCalledOnce();
    expect(capture).not.toHaveBeenCalled();
    expect(f.current().decision).toBeUndefined();
    expect(f.current().state).toBe('awaiting_user');
    expect(f.store.get(f.current().id).history.at(-1)?.reason).toBe(
      'planning_unavailable',
    );
  },
);

it('drops an observation when the case changes during planning', async () => {
  const f = await fixture();
  f.settings.mode = 'observe';
  f.settings.learning = { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true };
  const capture = vi.fn();
  f.deps.onObservation = capture;
  f.run.mockImplementationOnce(async () => {
    f.store.hold(f.id, f.current().revision, 'stale');
    return reply(dispatch);
  });
  const hooks = f.hooks();
  await hooks.decide(hooks.work()[0]!, 1, sig());
  expect(f.run).toHaveBeenCalledOnce();
  expect(capture).not.toHaveBeenCalled();
  expect(f.current().decision).toBeUndefined();
  expect(f.current().state).toBe('awaiting_user');
  expect(f.store.get(f.current().id).history.at(-1)?.reason).toBe('stale');
});

it('captures playbook-less observe suggestions without inventing a playbook', async () => {
  const f = await fixture();
  f.settings.mode = 'observe';
  f.settings.learning = { ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true };
  f.settings.policies[0] = {
    ...f.settings.policies[0]!,
    allowedActions: ['defer'],
  };
  const capture = vi.fn();
  f.deps.onObservation = capture;
  const c = await f.decide({ action: 'defer' });
  expect(capture).toHaveBeenCalledExactlyOnceWith({
    workspaceId: c.workspaceId,
    caseId: c.id,
    caseRevision: c.revision - 1,
    action: 'defer',
    prSignals: expect.arrayContaining(['failingCi', 'conflict']),
    usage: { configuredModel: 'm', outputTokens: 7 },
  });
  expect(capture.mock.calls[0]?.[0]).not.toHaveProperty('playbookId');
  expect(c.state).toBe('awaiting_user');
  expect(c.decision).toBeUndefined();
});
