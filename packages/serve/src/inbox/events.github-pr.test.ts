/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  GITHUB_PR_EVENT_KINDS,
  githubPrTaskKey,
  InboxEvents,
  normalizeGitHubPrTask,
} from './events.js';

const visible = new Set(['a']);
const payload = {
  deliveryId: 'delivery-1',
  repository: 'github.com/qwenlm/qwen-code',
  prNumber: 42,
  headSha: 'abc123',
  workspaceId: 'a',
  action: 'verify-pr',
} as const;
const row = {
  id: 'a'.repeat(64),
  version: '00000000-0000-4000-8000-000000000001',
  fingerprint: 'b'.repeat(64),
  kind: 'pr_push',
  workspaceId: 'a',
  occurredAt: 1,
  payload,
};
const taskKey = 'github.com/qwenlm/qwen-code#42:verify-pr';

describe('GitHub PR task contracts', () => {
  it('normalizes delivery fields without including the delivery or head in identity', () => {
    expect(GITHUB_PR_EVENT_KINDS).toEqual([
      'pr_push',
      'pr_closed',
      'pr_reopened',
    ]);
    const repository = ' HTTPS://www.GitHub.com/QwenLM/qwen-code.git/ ';
    expect(
      normalizeGitHubPrTask({
        ...payload,
        kind: 'pr_push',
        repository,
        headSha: ' ABC123 ',
        workspaceId: ' a ',
        deliveryId: ' delivery-1 ',
      }),
    ).toEqual({ kind: 'pr_push', payload, taskKey });
    expect(githubPrTaskKey(repository, 42, 'review')).toBe(
      'github.com/qwenlm/qwen-code#42:review',
    );
    expect(
      githubPrTaskKey('github.com/qwenlm/qwen-code.git', 42, 'review'),
    ).toBe(
      githubPrTaskKey('https://www.github.com/qwenlm/qwen-code', 42, 'review'),
    );
  });

  it('preserves the canonical repository and task key through snapshot restores', () => {
    const repository =
      'https://www.www.github.com/QwenLM/qwen-code.git.git.git//';
    const inbox = new InboxEvents({
      highWater: 1,
      history: [],
      rows: [{ ...row, eventNumber: 1, payload: { ...payload, repository } }],
    });
    const event = inbox.current(visible, 1)[0];
    expect(event).toMatchObject({ payload, taskKey, eventNumber: 1 });
    const restored = new InboxEvents(JSON.parse(inbox.serialize()));
    expect(restored.lookup(1, visible)).toEqual(event);
    expect(githubPrTaskKey(repository, 42, 'verify-pr')).toBe(taskKey);
  });

  it.each(GITHUB_PR_EVENT_KINDS)(
    'restores %s before a worker exists without publishing a number early',
    (kind) => {
      const inbox = new InboxEvents([{ ...row, kind, taskKey: 'untrusted' }]);
      expect(inbox.current(visible, 0)[0]).not.toHaveProperty('eventNumber');
      expect(inbox.current(new Set(), 1)).toEqual([]);
      expect(inbox.livePrAttention()).toEqual([]);
      expect(inbox.current(visible, 1)[0]?.summary).toContain('#42');
      const restored = new InboxEvents(JSON.parse(inbox.serialize()));
      expect(restored.current(visible, 1)).toMatchObject([
        { kind, taskKey, payload, sessionId: undefined, eventNumber: 1 },
      ]);
      expect(
        normalizeGitHubPrTask({
          ...payload,
          kind,
          deliveryId: 'next',
          headSha: 'deadbeef',
        }).taskKey,
      ).toBe(taskKey);
    },
  );

  it('preserves the payload in scoped history and keeps legacy rows payload-free', () => {
    const inbox = new InboxEvents({
      highWater: 1,
      rows: [],
      history: [{ ...row, eventNumber: 1 }],
    });
    const restored = new InboxEvents(JSON.parse(inbox.serialize()));
    expect(restored.lookup(1, visible)).toMatchObject({
      payload,
      taskKey,
      eventNumber: 1,
    });
    expect(restored.lookup(1, new Set())).toBeUndefined();
    const legacy = new InboxEvents([
      { ...row, kind: 'turn_completed', sessionId: 's', payload: undefined },
    ]);
    expect(legacy.current(visible, 1)).toMatchObject([
      { summary: 'Turn completed' },
    ]);
    expect(legacy.serialize()).not.toContain('payload');
  });

  it.each([
    { repository: 'owner/repo' },
    { action: 'execute' },
    { prNumber: 0 },
    { prNumber: 1.5 },
    { deliveryId: ' ' },
    { headSha: '' },
    { workspaceId: '/' },
  ])('rejects invalid payload %j', (patch) => {
    const bad = { ...payload, ...patch };
    expect(() =>
      normalizeGitHubPrTask({ ...bad, kind: 'pr_push' } as Parameters<
        typeof normalizeGitHubPrTask
      >[0]),
    ).toThrow();
    expect(
      new InboxEvents([{ ...row, payload: bad }]).current(visible, 1),
    ).toEqual([]);
  });

  it('rejects missing, mismatched and misplaced payloads', () => {
    for (const patch of [
      { payload: undefined },
      { workspaceId: 'b' },
      { sessionId: 's' },
      { issue: 'overloaded' },
      { kind: 'turn_completed', sessionId: 's' },
      { kind: 'daemon_issue', workspaceId: undefined, issue: 'overloaded' },
    ]) {
      expect(new InboxEvents([{ ...row, ...patch }]).highWater).toBe(0);
    }
  });
});
