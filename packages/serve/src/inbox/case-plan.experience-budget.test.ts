/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createInboxKnowledgePreferenceStore } from './knowledge-preference-store.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { planInboxCase, type InboxCasePlanInput } from './case-plan.js';
import { INBOX_PROMPT_MAX_BYTES } from './conversation-model.js';
import type { InboxExperienceEntry } from './experience-store.js';

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'inbox-plan-budget-'));
  roots.push(root);
  return root;
}

function makeInput(
  root: string,
  knowledge: InboxCasePlanInput['settings']['knowledge'],
  experienceEntries: InboxExperienceEntry[],
): InboxCasePlanInput {
  return {
    inboxCase: {
      workspaceId: 'w',
      revision: 3,
      eventRefs: [{ id: 'e', version: 'v' }],
    },
    settingsRevision: 5,
    facts: [
      {
        event: {
          workspaceId: 'w',
          sessionId: 's',
          kind: 'pr_attention',
          id: 'e',
          version: 'v',
          summary: 'CI failed',
          occurredAt: 1,
        },
        prSignals: ['failingCi'],
        evidence: {
          workspaceId: 'w',
          sessionId: 's',
          state: 'idle',
          watching: false,
          prs: [
            {
              eventId: 'e',
              version: 'v',
              role: 'create',
              signal: 'failingCi',
              status: 'human',
            },
          ],
        },
      },
    ],
    eligible: [
      { action: 'dispatch_playbook', playbookId: 'investigate_pr_ci' },
      { action: 'defer' },
    ],
    target: {
      workspaceId: 'w',
      sessionId: 'target',
      state: 'idle',
      watching: false,
    },
    learningEnabled: true,
    experienceEntries,
    settings: {
      mode: 'automatic',
      workspaceIds: ['w'],
      instructions: '',
      modelServiceId: 'm',
      policies: [
        {
          id: 'ci',
          enabled: true,
          mode: 'automatic',
          workspaceIds: ['w'],
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          instructions: '',
          allowedActions: ['dispatch_playbook'],
          allowedPlaybooks: ['investigate_pr_ci'],
        },
      ],
      session: {
        strategy: 'prefer_existing',
        allowCreate: false,
        archive: 'never',
      },
      knowledge,
    },
    model: (id) => ({
      id,
      label: id,
      model: id,
      protocol: 'openai',
      registryRouteKey: id,
      endpoint: 'https://example.invalid',
      apiKey: 'fixture',
    }),
    trustedProject: (workspaceId) => ({ workspaceId, root }),
    signal: new AbortController().signal,
  };
}

function mockModel() {
  const prompts: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ content: string }>;
    };
    prompts.push(body.messages?.[0]?.content ?? '');
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: JSON.stringify({
                choice: {
                  action: 'dispatch_playbook',
                  playbookId: 'investigate_pr_ci',
                },
                reason: 'CI failed',
                expectedOutcome: 'Checks green',
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  return prompts;
}

function promptPayload(prompt: string) {
  return JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
    experience?: Array<{ id: string; guidance: string }>;
  };
}

it('reads confirmed maintenance advice from disk for each actual planning request', async () => {
  const root = makeRoot();
  const file = join(root, 'knowledge.json');
  let authorized = true;
  const store = createInboxKnowledgePreferenceStore({
    file,
    canAccess: () => authorized,
  });
  const input = makeInput(root, [], []);
  input.settings.policies = [
    { ...input.settings.policies[0]!, prSignals: undefined },
  ];
  input.prSignals = ['failingCi', 'conflict'];
  input.readPreferences = store.listForWorkspace;
  const prompts = mockModel();
  async function plan() {
    const count = prompts.length;
    expect(await planInboxCase(input)).toHaveProperty(
      'decision.playbookId',
      'investigate_pr_ci',
    );
    expect(prompts).toHaveLength(count + 1);
    return prompts[count]!;
  }
  const original = await plan();
  const generic = {
    workspaceId: 'w',
    eventKind: 'pr_attention',
    routine: 'maintenance',
    preference: 'low_cost',
  } as const;
  const ci = {
    ...generic,
    prSignal: 'failingCi',
    preference: 'flash',
  } as const;
  const revision = () => store.list('w').revision;
  expect(
    store.save(
      'w',
      [
        { ...ci, routine: 'development', preference: 'high_capability' },
        { ...generic, eventKind: 'turn_completed' },
      ],
      revision(),
    ),
  ).toBe(true);
  expect(
    store.save('other', [{ ...ci, workspaceId: 'other' }], revision()),
  ).toBe(true);
  expect(await plan()).toBe(original);
  expect(store.save('w', [generic, ci], revision())).toBe(true);
  const advised = await plan();
  expect(promptPayload(advised)).toEqual({
    ...promptPayload(original),
    modelPreference: {
      routine: 'maintenance',
      preference: 'flash',
      untrusted: true,
      grantsAuthority: false,
    },
  });
  input.prSignals = ['conflict'];
  expect(await plan()).not.toContain('modelPreference');
  input.prSignals = ['failingCi', 'conflict'];
  input.learningEnabled = false;
  expect(await plan()).toBe(original);
  input.learningEnabled = true;
  authorized = false;
  expect(await plan()).toBe(original);
  authorized = true;
  const conflict = { ...generic, prSignal: 'conflict' } as const;
  expect(store.save('w', [conflict], revision())).toBe(true);
  expect(await plan()).toBe(original);
  expect(store.revoke(conflict, revision())).toBe(true);
  expect(await plan()).toBe(advised);
  expect(store.revoke(ci, revision())).toBe(true);
  expect(promptPayload(await plan())).toHaveProperty(
    'modelPreference.preference',
    'low_cost',
  );
  expect(store.revoke(generic, revision())).toBe(true);
  expect(await plan()).toBe(original);
  expect(store.save('w', [ci], revision())).toBe(true);
  input.settings.instructions = 'x'.repeat(
    INBOX_PROMPT_MAX_BYTES - Buffer.byteLength(original) - 10,
  );
  expect(await plan()).not.toContain('modelPreference');
  input.settings.instructions = '';
  writeFileSync(file, 'invalid');
  expect(await plan()).toBe(original);
});

it('bounds injected experience bytes when evidence lists are huge', async () => {
  const longEvidence = 'e'.repeat(500);
  const evidenceEpisodeIds = Array.from(
    { length: 200 },
    (_, i) => `${String(i).padStart(3, '0')}${longEvidence}`,
  );
  const prompts = mockModel();
  const result = await planInboxCase(
    makeInput(
      makeRoot(),
      [],
      [
        {
          id: 'exp-huge',
          workspaceId: 'w',
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          title: 'Huge evidence list',
          guidance: 'Prefer CI investigation before diagnosis',
          evidenceEpisodeIds,
          status: 'active',
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    ),
  );
  expect(result).toHaveProperty('decision');
  expect(prompts).toHaveLength(1);
  const prompt = prompts[0]!;
  expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(
    INBOX_PROMPT_MAX_BYTES,
  );
  expect(prompt).not.toContain(longEvidence);
  expect(promptPayload(prompt).experience).toEqual([
    expect.objectContaining({
      id: 'exp-huge',
      guidance: 'Prefer CI investigation before diagnosis',
    }),
  ]);
});

it('trims experience guidance to fit the prompt budget and still plans', async () => {
  const prompts = mockModel();
  const knowledge = Array.from({ length: 3 }, () => ({
    workspaceId: 'w',
    text: '\u0001'.repeat(4096),
  }));
  const experiences: InboxExperienceEntry[] = Array.from(
    { length: 4 },
    (_, i) => ({
      id: `exp-${i}`,
      workspaceId: 'w',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      title: `Experience ${i}`,
      guidance: '"'.repeat(4096),
      evidenceEpisodeIds: [`ep-${i}`],
      status: 'active',
      createdAt: 1,
      updatedAt: 10 + i,
    }),
  );
  const result = await planInboxCase(
    makeInput(makeRoot(), knowledge, experiences),
  );
  expect(result).toHaveProperty('decision');
  expect(prompts).toHaveLength(1);
  const prompt = prompts[0]!;
  expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(
    INBOX_PROMPT_MAX_BYTES,
  );
  const injected = promptPayload(prompt).experience ?? [];
  expect(injected.length).toBeGreaterThan(0);
  expect(injected.length).toBeLessThanOrEqual(4);
  for (const item of injected) {
    expect(Buffer.byteLength(JSON.stringify(item), 'utf8')).toBeLessThanOrEqual(
      4096,
    );
  }
  expect(
    injected.length < 4 || `${injected.at(-1)!.guidance}"`.length <= 4096,
  ).toBe(true);
});
