/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { InboxExperienceEntry } from './experience-store.js';
import {
  INBOX_KNOWLEDGE_EXCERPT_BYTES,
  INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS,
  INBOX_KNOWLEDGE_MAX_SHARED_ITEMS,
  loadInboxKnowledge,
  loadStructuredInboxKnowledge,
  retrieveInboxExperience,
} from './knowledge.js';

function makeExperience(
  overrides: Partial<InboxExperienceEntry> & Pick<InboxExperienceEntry, 'id'>,
): InboxExperienceEntry {
  return {
    workspaceId: 'w',
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
    title: `Title ${overrides.id}`,
    guidance: `Guidance ${overrides.id}`,
    evidenceEpisodeIds: ['ep-1'],
    status: 'active',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

it('bounds project-only text and file excerpts and refuses traversal and symlinks', async ({
  onTestFinished,
}) => {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 's5-'));
  onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'w');
  await mkdir(root);
  const workspaceId = 'w';
  const signal = new AbortController().signal;
  const read = (path: string) =>
    loadInboxKnowledge(
      [
        { workspaceId: 'other', path: 'missing' },
        { workspaceId, text: 't'.repeat(8000) },
        { workspaceId, path },
      ],
      { workspaceId, root },
      signal,
    );
  const outside = join(temp, 'outside');
  await writeFile(outside, 'private');
  await writeFile(join(root, 'guide'), 'g'.repeat(10000));
  expect(await read('guide')).toEqual(['t'.repeat(4096), 'g'.repeat(4096)]);
  await writeFile(join(root, 'guide'), '界'.repeat(2000));
  expect((await read('guide'))[1]).toBe('界'.repeat(1365));
  for (const path of [
    '../outside',
    outside,
    'C:\\outside',
    '..\\outside',
    'missing',
    '.',
  ])
    await expect(read(path)).rejects.toThrow();
  await expect(
    loadInboxKnowledge(
      Array(9).fill({ workspaceId, text: 'x' }),
      { workspaceId, root },
      signal,
    ),
  ).rejects.toThrow();
  if (process.platform === 'win32') return;
  await symlink(outside, join(root, 'file'));
  await symlink(temp, join(root, 'dir'));
  await expect(read('file')).rejects.toThrow();
  await expect(read('dir/outside')).rejects.toThrow();
  await link(outside, join(root, 'hard'));
  await expect(read('hard')).rejects.toThrow();
});

it('retrieves workspace experience deterministically with strict workspace, status, eventKind, and prSignals filters', () => {
  const entries: InboxExperienceEntry[] = [
    // Filtered out: wrong workspace
    makeExperience({
      id: 'wrong-ws',
      workspaceId: 'other',
      prSignals: ['failingCi', 'conflict'],
      evidenceEpisodeIds: ['ep-1', 'ep-2', 'ep-3', 'ep-4'],
      updatedAt: 9999,
    }),
    // Filtered out: stale and disabled
    makeExperience({ id: 'stale-entry', status: 'stale', updatedAt: 9999 }),
    makeExperience({
      id: 'disabled-entry',
      status: 'disabled',
      updatedAt: 9999,
    }),
    // Filtered out: eventKind mismatch
    makeExperience({
      id: 'wrong-kind',
      eventKinds: ['turn_errored'],
      prSignals: undefined,
    }),
    // Filtered out: declared prSignals have empty intersection
    makeExperience({
      id: 'disjoint-signals',
      prSignals: ['changesRequested'],
    }),
    // Filtered out: missing traceable evidenceEpisodeIds
    makeExperience({
      id: 'no-evidence',
      evidenceEpisodeIds: [],
    }),
    // Rank 1: 2 overlapping signals
    makeExperience({
      id: 'overlap-2',
      prSignals: ['failingCi', 'conflict'],
      evidenceEpisodeIds: ['ep-1'],
      updatedAt: 100,
    }),
    // Rank 2: 1 overlapping signal, 3 distinct evidence episodes
    makeExperience({
      id: 'overlap-1-ev-3',
      prSignals: ['failingCi', 'behind'],
      evidenceEpisodeIds: ['ep-1', 'ep-2', 'ep-3'],
      updatedAt: 200,
    }),
    // Rank 3: 1 overlapping signal, 2 distinct evidence episodes (duplicates ignored), newer updatedAt
    makeExperience({
      id: 'overlap-1-ev-2-new',
      prSignals: ['failingCi'],
      evidenceEpisodeIds: ['ep-1', 'ep-2', 'ep-2'],
      updatedAt: 500,
    }),
    // Rank 4: 1 overlapping signal, 2 distinct evidence episodes, older updatedAt
    makeExperience({
      id: 'overlap-1-ev-2-old',
      prSignals: ['conflict'],
      evidenceEpisodeIds: ['ep-1', 'ep-2'],
      updatedAt: 300,
    }),
    // Rank 5 (dropped by 4-slot cap): general pr_attention without prSignals (overlap = 0)
    makeExperience({
      id: 'general-pr',
      prSignals: undefined,
      evidenceEpisodeIds: ['ep-1', 'ep-2', 'ep-3', 'ep-4', 'ep-5'],
      updatedAt: 9000,
    }),
  ];

  const query = {
    workspaceId: 'w',
    eventKind: 'pr_attention',
    prSignals: ['failingCi', 'conflict'],
    limit: 10,
  };

  const forward = retrieveInboxExperience(entries, query);
  const reversed = retrieveInboxExperience([...entries].reverse(), query);

  expect(forward.map((item) => item.id)).toEqual([
    'overlap-2',
    'overlap-1-ev-3',
    'overlap-1-ev-2-new',
    'overlap-1-ev-2-old',
  ]);
  expect(reversed).toEqual(forward);
  expect(forward).toHaveLength(INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS);
  expect(forward[0]).toMatchObject({
    layer: 'experience',
    trust: 'untrusted_evidence',
    evidenceOrigin: 'workspace_experience',
    untrusted: true,
    grantsAuthority: false,
    signalOverlapCount: 2,
    workspaceId: 'w',
  });
  expect(forward[2].evidenceEpisodeIds).toEqual(['ep-1', 'ep-2']);

  // Entry without prSignals matches when prSignals is empty/omitted.
  const generalOnly = retrieveInboxExperience(entries, {
    workspaceId: 'w',
    eventKind: 'pr_attention',
  });
  expect(generalOnly.map((item) => item.id)).toEqual(['general-pr']);

  // Non-finite NaN or negative limits fail safe to empty.
  expect(
    retrieveInboxExperience(entries, {
      workspaceId: 'w',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      limit: Number.NaN,
    }),
  ).toEqual([]);
  expect(
    retrieveInboxExperience(entries, {
      workspaceId: 'w',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      limit: -1,
    }),
  ).toEqual([]);
});

it('loads four structured knowledge layers under the shared 8-item / 4-experience budget without starving project docs', async ({
  onTestFinished,
}) => {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 's9-struct-'));
  onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'w');
  await mkdir(root);
  await writeFile(join(root, 'RUNBOOK.md'), 'Run pnpm test before merge.');

  const experienceEntries: InboxExperienceEntry[] = [
    makeExperience({
      id: 'exp-1',
      prSignals: ['failingCi', 'conflict'],
      title: 'T1',
      guidance: '界'.repeat(2000),
      evidenceEpisodeIds: ['ep-1', 'ep-2'],
      updatedAt: 400,
    }),
    makeExperience({
      id: 'exp-2',
      prSignals: ['failingCi'],
      evidenceEpisodeIds: ['ep-1', 'ep-2'],
      updatedAt: 300,
    }),
    makeExperience({
      id: 'exp-3',
      prSignals: ['failingCi'],
      evidenceEpisodeIds: ['ep-1'],
      updatedAt: 200,
    }),
    makeExperience({
      id: 'exp-4',
      prSignals: ['failingCi'],
      evidenceEpisodeIds: ['ep-1'],
      updatedAt: 100,
    }),
    makeExperience({
      id: 'exp-5',
      prSignals: ['failingCi'],
      evidenceEpisodeIds: ['ep-1'],
      updatedAt: 50,
    }),
    makeExperience({
      id: 'other-ws-exp',
      workspaceId: 'other',
      prSignals: ['failingCi', 'conflict'],
      evidenceEpisodeIds: ['ep-9', 'ep-10', 'ep-11'],
      updatedAt: 9999,
    }),
  ];

  const signal = new AbortController().signal;

  // Case 1: 5 static project items leave 3 slots for experience (<= 8 shared, never starves project docs).
  const loaded = await loadStructuredInboxKnowledge({
    project: { workspaceId: 'w', root },
    globalInstructions: 'Prefer\tread-only\nchecks first.',
    projectKnowledge: [
      { workspaceId: 'other', text: 'must-not-leak' },
      { workspaceId: 'w', path: 'RUNBOOK.md' },
      { workspaceId: 'w', text: 'doc-2' },
      { workspaceId: 'w', text: 'doc-3' },
      { workspaceId: 'w', text: 'doc-4' },
      { workspaceId: 'w', text: 'doc-5' },
    ],
    operationalMetadata: [
      {
        id: 'diagnose_pr_readonly',
        kind: 'playbook',
        summary: 'Read-only\u0000 PR diagnosis.',
        readOnly: true,
      },
      {
        id: 'diagnose_pr_readonly',
        kind: 'playbook',
        summary: 'Duplicate ignored.',
        readOnly: false,
      },
    ],
    experienceEntries,
    eventKind: 'pr_attention',
    prSignals: ['failingCi', 'conflict'],
    signal,
  });

  expect(loaded.workspaceId).toBe('w');
  expect(loaded.budget).toEqual({
    maxSharedItems: INBOX_KNOWLEDGE_MAX_SHARED_ITEMS,
    maxExperienceItems: INBOX_KNOWLEDGE_MAX_EXPERIENCE_SLOTS,
    maxItemBytes: INBOX_KNOWLEDGE_EXCERPT_BYTES,
    projectCount: 5,
    experienceCount: 3,
    sharedCount: 8,
  });

  expect(loaded.layers.global).toEqual([
    {
      layer: 'global',
      trust: 'operator_preference',
      evidenceOrigin: 'operator_global_preference',
      untrusted: true,
      grantsAuthority: false,
      content: 'Prefer read-only checks first.',
    },
  ]);
  expect(loaded.layers.project).toHaveLength(5);
  expect(loaded.layers.project[0]).toMatchObject({
    layer: 'project',
    trust: 'untrusted_evidence',
    evidenceOrigin: 'project_file',
    untrusted: true,
    grantsAuthority: false,
    workspaceId: 'w',
    source: { kind: 'path', path: 'RUNBOOK.md' },
    content: 'Run pnpm test before merge.',
  });
  expect(loaded.layers.operational).toEqual([
    {
      layer: 'operational',
      trust: 'registered_metadata',
      evidenceOrigin: 'registered_playbook',
      untrusted: true,
      grantsAuthority: false,
      id: 'diagnose_pr_readonly',
      kind: 'playbook',
      readOnly: true,
      summary: 'Read-only PR diagnosis.',
    },
  ]);
  expect(loaded.layers.experience.map((item) => item.id)).toEqual([
    'exp-1',
    'exp-2',
    'exp-3',
  ]);
  expect(
    Buffer.byteLength(loaded.layers.experience[0].content, 'utf8'),
  ).toBeLessThanOrEqual(INBOX_KNOWLEDGE_EXCERPT_BYTES);

  // Every output item across all four layers carries untrusted & non-escalating markers.
  const allItems = [
    ...loaded.layers.global,
    ...loaded.layers.project,
    ...loaded.layers.operational,
    ...loaded.layers.experience,
  ];
  for (const item of allItems) {
    expect(item.untrusted).toBe(true);
    expect(item.grantsAuthority).toBe(false);
  }

  // Case 2: 8 static project items get all 8 slots; experience gets 0 slots.
  const fullProject = await loadStructuredInboxKnowledge({
    project: { workspaceId: 'w', root },
    projectKnowledge: Array.from({ length: 8 }, (_, idx) => ({
      workspaceId: 'w',
      text: `static-${idx}`,
    })),
    experienceEntries,
    eventKind: 'pr_attention',
    prSignals: ['failingCi'],
    signal,
  });
  expect(fullProject.budget.projectCount).toBe(8);
  expect(fullProject.budget.experienceCount).toBe(0);
  expect(fullProject.budget.sharedCount).toBe(8);

  // Case 3: 0 static project items still cap experience at 4 slots.
  const experienceOnly = await loadStructuredInboxKnowledge({
    project: { workspaceId: 'w', root },
    projectKnowledge: [],
    experienceEntries,
    eventKind: 'pr_attention',
    prSignals: ['failingCi'],
    signal,
  });
  expect(experienceOnly.budget.projectCount).toBe(0);
  expect(experienceOnly.budget.experienceCount).toBe(4);
  expect(experienceOnly.budget.sharedCount).toBe(4);

  // Case 4: Aborted signal throws immediately.
  const aborted = new AbortController();
  aborted.abort();
  await expect(
    loadStructuredInboxKnowledge({
      project: { workspaceId: 'w', root },
      projectKnowledge: [],
      experienceEntries,
      eventKind: 'pr_attention',
      signal: aborted.signal,
    }),
  ).rejects.toThrow();
});

it('excludes top-ranked stale and disabled entries and entries without traceable evidence', () => {
  const entries: InboxExperienceEntry[] = [
    makeExperience({
      id: 'stale-top',
      status: 'stale',
      prSignals: ['failingCi'],
      evidenceEpisodeIds: ['ep-1', 'ep-2', 'ep-3'],
      updatedAt: 9999,
    }),
    makeExperience({
      id: 'disabled-top',
      status: 'disabled',
      prSignals: ['failingCi'],
      evidenceEpisodeIds: ['ep-1', 'ep-2', 'ep-3'],
      updatedAt: 9999,
    }),
    makeExperience({
      id: 'no-evidence-plain',
      prSignals: undefined,
      evidenceEpisodeIds: [],
      updatedAt: 9999,
    }),
    makeExperience({
      id: 'active-ok',
      prSignals: undefined,
      evidenceEpisodeIds: ['ep-1'],
      updatedAt: 100,
    }),
  ];

  expect(
    retrieveInboxExperience(entries, {
      workspaceId: 'w',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      limit: 4,
    }).map((item) => item.id),
  ).toEqual(['active-ok']);
});

it('breaks retrieval ties by code-unit id order regardless of input order', () => {
  const query = {
    workspaceId: 'w',
    eventKind: 'pr_attention',
    prSignals: ['failingCi'],
    limit: 4,
  };
  const canonicalEquivalent = [
    makeExperience({ id: '\u00e9' }),
    makeExperience({ id: 'e\u0301' }),
  ];

  expect(
    retrieveInboxExperience(canonicalEquivalent, query).map((item) => item.id),
  ).toEqual(['e\u0301', '\u00e9']);
  expect(
    retrieveInboxExperience([...canonicalEquivalent].reverse(), query).map(
      (item) => item.id,
    ),
  ).toEqual(['e\u0301', '\u00e9']);

  const casePair = [makeExperience({ id: 'i' }), makeExperience({ id: 'I' })];
  expect(
    retrieveInboxExperience(casePair, query).map((item) => item.id),
  ).toEqual(['I', 'i']);
});

it('normalizes lone UTF-16 surrogates in every excerpt like the existing loader', async ({
  onTestFinished,
}) => {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 's9-surrogate-'));
  onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'w');
  await mkdir(root);
  const signal = new AbortController().signal;

  expect(
    await loadInboxKnowledge(
      [{ workspaceId: 'w', text: '\uD800' }],
      { workspaceId: 'w', root },
      signal,
    ),
  ).toEqual(['\uFFFD']);

  const loaded = await loadStructuredInboxKnowledge({
    project: { workspaceId: 'w', root },
    globalInstructions: 'global \uD800',
    projectKnowledge: [{ workspaceId: 'w', text: 'project \uD800' }],
    experienceEntries: [
      makeExperience({
        id: 'surrogate-exp',
        title: 'title \uD800',
        guidance: 'guidance \uD800',
      }),
    ],
    eventKind: 'pr_attention',
    prSignals: ['failingCi'],
    signal,
  });

  expect(loaded.layers.global[0].content).toBe('global \uFFFD');
  expect(loaded.layers.project[0].content).toBe('project \uFFFD');
  expect(loaded.layers.experience[0].title).toBe('title \uFFFD');
  expect(loaded.layers.experience[0].guidance).toBe('guidance \uFFFD');
  expect(loaded.layers.experience[0].content).toBe(
    'title \uFFFD: guidance \uFFFD',
  );
});

it('backfills lower-ranked entries when higher-ranked excerpts sanitize to empty', () => {
  const entries: InboxExperienceEntry[] = [
    makeExperience({
      id: 'empty-title',
      title: ' \u0000\t ',
      evidenceEpisodeIds: ['ep-1', 'ep-2', 'ep-3'],
      updatedAt: 900,
    }),
    makeExperience({
      id: 'empty-guidance',
      guidance: '\u0007',
      evidenceEpisodeIds: ['ep-1', 'ep-2'],
      updatedAt: 800,
    }),
    makeExperience({ id: 'valid-mid', updatedAt: 150 }),
    makeExperience({ id: 'valid-low', updatedAt: 100 }),
  ];

  expect(
    retrieveInboxExperience(entries, {
      workspaceId: 'w',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      limit: 2,
    }).map((item) => item.id),
  ).toEqual(['valid-mid', 'valid-low']);
});
