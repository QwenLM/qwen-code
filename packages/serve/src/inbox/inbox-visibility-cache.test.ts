/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  InboxAgentSettingsService,
  SettingsView,
} from './agent-settings.js';
import { createInboxCaseStore } from './case-store.js';
import {
  createInboxEpisodeStore,
  type InboxEpisodeInput,
} from './episode-store.js';
import { createInboxExperienceStore } from './experience-store.js';
import { createInboxPolicyProposalService } from './policy-proposals.js';

const dirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('inbox store per-scan workspace visibility memoization', () => {
  it('checks each workspaceId once per scan in case-store and re-checks on the next call', () => {
    const dir = createTempDir('inbox-case-vis-');
    const hidden = new Set<string>();
    const visible = vi.fn((workspaceId: string) => !hidden.has(workspaceId));
    const store = createInboxCaseStore({
      file: join(dir, 'audit.json.cases'),
      visible,
      settingsRevision: () => 1,
      canRedirect: () => true,
    });

    const eventRefs = new Map<string, string>();
    for (let i = 0; i < 12; i++) {
      const workspaceId = i % 2 === 0 ? 'ws-a' : 'ws-b';
      const eventId = `ev-${i}`;
      eventRefs.set(eventId, '1');
      store.ingest(
        {
          workspaceId,
          source: { repository: 'github.com/o/r', pr: i + 1 },
          event: { id: eventId, version: '1' },
          title: `PR #${i + 1}`,
          summary: `summary ${i + 1}`,
        },
        false,
      );
    }

    for (const c of store.list({ limit: 4 }).items) {
      store.analyze(c.id, c.revision);
      const proposed = store.propose(
        c.id,
        c.revision + 1,
        {
          settingsRevision: 1,
          action: 'resume_session',
          targetSessionId: `sess-${c.id}`,
          reason: 'resume',
          expectedOutcome: 'green',
        },
        ['p1'],
        'automatic',
      );
      const { key } = store.reserve(
        proposed.id,
        proposed.revision,
        proposed.decision!.id,
      );
      store.acknowledge(proposed.id, key, {
        id: `ack-${c.id}`,
        sessionId: `sess-${c.id}`,
        turnId: `turn-${c.id}`,
      });
    }

    visible.mockClear();
    expect(store.list({ limit: 100 }).items).toHaveLength(12);
    expect(visible).toHaveBeenCalledTimes(2);

    visible.mockClear();
    expect([...store.scheduling()]).toHaveLength(12);
    expect(visible).toHaveBeenCalledTimes(2);

    visible.mockClear();
    expect([...store.reconciling()]).toHaveLength(4);
    expect(visible).toHaveBeenCalledTimes(2);

    hidden.add('ws-b');
    visible.mockClear();
    const listedAfterHide = store.list({ limit: 100 }).items;
    expect(listedAfterHide).toHaveLength(6);
    expect(listedAfterHide.every((c) => c.workspaceId === 'ws-a')).toBe(true);
    expect(visible).toHaveBeenCalledTimes(2);

    visible.mockClear();
    const settled = store.resolveByEventRefs(
      eventRefs,
      'pr_attention_resolved',
    );
    // 2 of the 6 ws-a cases are running and held from auto-cancel.
    expect(settled).toHaveLength(4);
    expect(settled.every((c) => c.workspaceId === 'ws-a')).toBe(true);
    expect(visible).toHaveBeenCalledTimes(2);
  });

  it('checks each workspaceId once per scan in episode-store list and listVisible', () => {
    const dir = createTempDir('inbox-episode-vis-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const hidden = new Set<string>();
    const visible = vi.fn((workspaceId: string) => !hidden.has(workspaceId));
    const store = createInboxEpisodeStore({
      file: join(dir, 'episodes.json'),
      visible,
      learning: () => ({ ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true }),
      now: () => nowMs,
    });

    const batch: InboxEpisodeInput[] = Array.from({ length: 20 }, (_, i) => ({
      source: 'live',
      workspaceId: i % 2 === 0 ? 'ws-a' : 'ws-b',
      correlationKey: JSON.stringify([
        i % 2 === 0 ? 'ws-a' : 'ws-b',
        'pr',
        'github.com/o/r',
        i + 1,
      ]),
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      policyIds: [],
      humanAction: 'accept',
      outcome: 'completed',
      summary: `ep-${i}`,
      recordedAt: nowMs - i * 1000,
    }));
    expect(store.appendBatch(batch).addedEpisodes).toBe(20);

    visible.mockClear();
    expect(store.list({ limit: 50 }).items).toHaveLength(20);
    expect(visible).toHaveBeenCalledTimes(2);

    visible.mockClear();
    expect(store.listVisible()).toHaveLength(20);
    expect(visible).toHaveBeenCalledTimes(2);

    hidden.add('ws-b');
    visible.mockClear();
    expect(store.list({ limit: 50 }).items).toHaveLength(10);
    expect(visible).toHaveBeenCalledTimes(2);

    visible.mockClear();
    expect(store.listVisible()).toHaveLength(10);
    expect(visible).toHaveBeenCalledTimes(2);
  });

  it('checks each workspaceId once per scan in experience-store list', () => {
    const dir = createTempDir('inbox-exp-vis-');
    const hidden = new Set<string>();
    const isWorkspaceAuthorized = vi.fn(
      (workspaceId: string) => !hidden.has(workspaceId),
    );
    const store = createInboxExperienceStore({
      file: join(dir, 'experience.json'),
      isWorkspaceAuthorized,
      now: () => 1_700_000_000_000,
    });

    for (let i = 0; i < 10; i++) {
      store.upsert({
        workspaceId: i % 2 === 0 ? 'ws-a' : 'ws-b',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: `Rule ${i}`,
        guidance: `Guidance ${i}`,
        evidenceEpisodeIds: [`ep-${i}`],
      });
    }

    isWorkspaceAuthorized.mockClear();
    expect(store.list()).toHaveLength(10);
    expect(isWorkspaceAuthorized).toHaveBeenCalledTimes(2);

    hidden.add('ws-a');
    isWorkspaceAuthorized.mockClear();
    const visibleItems = store.list();
    expect(visibleItems).toHaveLength(5);
    expect(visibleItems.every((item) => item.workspaceId === 'ws-b')).toBe(
      true,
    );
    expect(isWorkspaceAuthorized).toHaveBeenCalledTimes(2);
  });

  it('checks each workspaceId once per list and reconcile pass in policy-proposals', async () => {
    const dir = createTempDir('inbox-proposals-vis-');
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    const visibleSet = new Set(['ws-a', 'ws-b']);
    const isWorkspaceVisible = vi.fn((ws: string) => visibleSet.has(ws));
    const settings: InboxAgentSettings = {
      ...DEFAULT_INBOX_AGENT_SETTINGS,
      mode: 'assist',
      modelServiceId: 'model-1',
      workspaceIds: ['ws-a', 'ws-b'],
      policies: [],
      learning: {
        ...DEFAULT_INBOX_AGENT_LEARNING,
        enabled: true,
        minPatternSupport: 3,
        minAgreementRate: 0.75,
      },
    };
    const episodeStore = createInboxEpisodeStore({
      file: join(dir, 'episodes.json'),
      visible: (ws) => visibleSet.has(ws),
      learning: () => settings.learning!,
      now: () => nowMs,
    });
    const experienceStore = createInboxExperienceStore({
      file: join(dir, 'experience.json'),
      isWorkspaceAuthorized: (ws) => visibleSet.has(ws),
      now: () => nowMs,
    });
    const settingsService: Pick<
      InboxAgentSettingsService,
      'current' | 'update'
    > = {
      current(): SettingsView {
        return structuredClone({
          revision: 1,
          settings,
          workspaceIds: [...visibleSet],
          modelServiceIds: ['model-1'],
        });
      },
      update(): SettingsView {
        throw new Error('unused');
      },
    };

    const batch: InboxEpisodeInput[] = [];
    for (const ws of ['ws-a', 'ws-b']) {
      for (const kind of ['turn_completed', 'pr_attention'] as const) {
        for (let i = 0; i < 4; i++) {
          batch.push({
            source: 'live',
            workspaceId: ws,
            correlationKey: JSON.stringify([ws, kind, i]),
            eventKind: kind,
            prSignals: kind === 'pr_attention' ? ['failingCi'] : [],
            sessionOwnership: 'developer',
            hadActiveWatch: false,
            proposedAction:
              kind === 'pr_attention' ? 'escalate_human' : 'dismiss_event',
            policyIds: [],
            humanAction: 'accept',
            outcome: 'completed',
            summary: `${ws}-${kind}-${i}`,
            recordedAt: nowMs - (i + 1) * 1000,
          });
        }
      }
    }
    episodeStore.appendBatch(batch);

    const proposals = createInboxPolicyProposalService({
      file: join(dir, 'proposals.json'),
      isWorkspaceVisible,
      episodeStore,
      experienceStore,
      settingsService,
      now: () => nowMs,
    });

    const mined = await proposals.mine({});
    expect(mined.created.length).toBeGreaterThanOrEqual(4);

    isWorkspaceVisible.mockClear();
    expect(proposals.list({}).items).toHaveLength(mined.created.length);
    expect(isWorkspaceVisible).toHaveBeenCalledTimes(2);

    isWorkspaceVisible.mockClear();
    proposals.reconcile();
    expect(isWorkspaceVisible).toHaveBeenCalledTimes(2);

    visibleSet.delete('ws-b');
    isWorkspaceVisible.mockClear();
    const afterHide = proposals.list({}).items;
    expect(afterHide.length).toBeGreaterThan(0);
    expect(afterHide.every((item) => item.workspaceId === 'ws-a')).toBe(true);
    expect(isWorkspaceVisible).toHaveBeenCalledTimes(2);
  });
});
