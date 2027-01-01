/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Content } from '@google/genai';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendAutoMemoryContext,
  appendAutoMemorySnapshot,
  AUTO_MEMORY_SNAPSHOT_METADATA,
  EMPTY_AUTO_MEMORY_CATALOG,
  getAutoMemorySnapshot,
  getProjectedMemoryCatalogSnapshot,
  projectMemoryCatalogHistory,
  restoreMemoryCatalogs,
  withoutAutoMemorySnapshots,
} from './request-context.js';
import { estimateTextTokens } from '../utils/request-tokenizer/textTokenizer.js';
import { buildAutoMemoryIndexContext } from './prompt.js';
import {
  buildManagedAutoMemoryIndex,
  rebuildManagedAutoMemoryIndex,
} from './indexer.js';
import { getAutoMemoryIndexPath, getAutoMemoryRoot } from './paths.js';
import { REATTACH_BOUNDARY_METADATA } from '../services/image-payload-references.js';

const catalog = 'current memory catalog';
// The catalog part is request-only, so it must carry the volatile-boundary
// marker that keeps the providers' per-turn cache breakpoint off it.
const catalogPart = (text: string) => ({
  text,
  partMetadata: { [REATTACH_BOUNDARY_METADATA]: true },
});

describe('retained memory snapshots', () => {
  it('deduplicates retries against the latest surviving snapshot and preserves shared user parts', () => {
    const image = { inlineData: { mimeType: 'image/png', data: 'pixels' } };
    const user = { role: 'user', parts: [{ text: 'question' }, image] };
    const history: Content[] = [user];
    const first = getAutoMemorySnapshot(history, 'A')!;
    appendAutoMemorySnapshot(history, first);
    expect(history).toHaveLength(1);
    expect(user.parts).toHaveLength(2);
    expect(history[0].parts?.[1]).toBe(image);
    expect(getAutoMemorySnapshot(history, 'A')).toBeUndefined();
    const second = getAutoMemorySnapshot(history, 'B')!;
    appendAutoMemorySnapshot(history, second);
    expect(getAutoMemorySnapshot(history, 'A')).toEqual(first);
    expect(history[0].parts?.slice(-2)).toEqual([first, second]);
    expect(getAutoMemorySnapshot([user], 'A')).toEqual(first);
  });

  it('sends an empty legacy catalog only to supersede a previous snapshot', () => {
    expect(
      getAutoMemorySnapshot([], EMPTY_AUTO_MEMORY_CATALOG),
    ).toBeUndefined();
    const history: Content[] = [];
    const populated = getAutoMemorySnapshot(history, catalog)!;
    appendAutoMemorySnapshot(history, populated);
    const empty = getAutoMemorySnapshot(history, EMPTY_AUTO_MEMORY_CATALOG)!;
    expect(empty.text).toContain('supersedes all earlier memory catalogs');
    appendAutoMemorySnapshot(history, empty);
    expect(
      getAutoMemorySnapshot(history, EMPTY_AUTO_MEMORY_CATALOG),
    ).toBeUndefined();
    expect(getAutoMemorySnapshot(history, catalog)).toEqual(populated);
    expect(getAutoMemorySnapshot(history, '')).toBeUndefined();
  });

  it('filters only marked parts and removes snapshot-only entries without mutating history', () => {
    const snapshot = getAutoMemorySnapshot([], 'catalog')!;
    const history: Content[] = [
      { role: 'user', parts: [{ text: snapshot.text }, snapshot] },
      { role: 'model', parts: [{ text: 'reply' }] },
      { role: 'user', parts: [snapshot] },
    ];
    const original = structuredClone(history);
    expect(withoutAutoMemorySnapshots(history)).toEqual([
      { role: 'user', parts: [{ text: snapshot.text }] },
      history[1],
    ]);
    expect(history).toEqual(original);
  });

  it('keeps the existing snapshot when entries only reorder within a section', () => {
    const projectDir = '/workspace/.qwen/memory';
    const userDir = '/home/user/.qwen/memory';
    const teamDir = '/workspace/.qwen/team-memory';
    const entryA =
      '- [Topic A [v2]](project/a.md) — Alpha notes (also: keep concise)';
    const entryB = '- [Topic B](project/b.md) — Beta notes';
    const entryC = '- [Long Link](project/very-long-link.md)';
    const userA = '- [User A](user/a.md) — First preference';
    const userB = '- [User B](user/b.md) — Second preference';
    const teamEntry =
      '- [Team Rule](feedback/rule.md) — Shared rule (also: feedback/rule2.md)';

    const initialCatalog = buildAutoMemoryIndexContext(
      projectDir,
      [entryB, entryA, entryC].join('\n'),
      { memoryDir: userDir, indexContent: [userB, userA].join('\n') },
      { memoryDir: teamDir, indexContent: teamEntry },
    );
    const reorderedCatalog = buildAutoMemoryIndexContext(
      projectDir,
      [entryA, entryC, entryB].join('\n'),
      { memoryDir: userDir, indexContent: [userA, userB].join('\n') },
      { memoryDir: teamDir, indexContent: teamEntry },
    );

    const history: Content[] = [];
    const first = getAutoMemorySnapshot(history, initialCatalog)!;
    expect(first).toBeDefined();
    appendAutoMemorySnapshot(history, first);

    expect(getAutoMemorySnapshot(history, reorderedCatalog)).toBeUndefined();
  });

  it('emits a new snapshot when an entry moves across sections or changes visible fields', () => {
    const projectDir = '/workspace/.qwen/memory';
    const userDir = '/home/user/.qwen/memory';
    const entryA = '- [Topic A](project/a.md) — Alpha notes';
    const entryB = '- [Topic B](project/b.md) — Beta notes';
    const userA = '- [User A](user/a.md) — First note';

    const initialCatalog = buildAutoMemoryIndexContext(
      projectDir,
      [entryB, entryA].join('\n'),
      { memoryDir: userDir, indexContent: userA },
    );
    const history: Content[] = [];
    appendAutoMemorySnapshot(
      history,
      getAutoMemorySnapshot(history, initialCatalog)!,
    );

    // Same total character length, but entryB moved from project to user.
    const movedSection = buildAutoMemoryIndexContext(projectDir, entryA, {
      memoryDir: userDir,
      indexContent: [userA, entryB].join('\n'),
    });
    expect(getAutoMemorySnapshot(history, movedSection)).toBeDefined();

    // Same total character length, but visible title changed.
    const changedTitle = buildAutoMemoryIndexContext(
      projectDir,
      ['- [Topic Z](project/a.md) — Alpha notes', entryB].join('\n'),
      { memoryDir: userDir, indexContent: userA },
    );
    expect(getAutoMemorySnapshot(history, changedTitle)).toBeDefined();

    // Same total character length, but visible path changed.
    const changedPath = buildAutoMemoryIndexContext(
      projectDir,
      ['- [Topic A](project/z.md) — Alpha notes', entryB].join('\n'),
      { memoryDir: userDir, indexContent: userA },
    );
    expect(getAutoMemorySnapshot(history, changedPath)).toBeDefined();

    // Same total character length, but visible description changed.
    const changedDescription = buildAutoMemoryIndexContext(
      projectDir,
      ['- [Topic A](project/a.md) — Gamma notes', entryB].join('\n'),
      { memoryDir: userDir, indexContent: userA },
    );
    expect(getAutoMemorySnapshot(history, changedDescription)).toBeDefined();

    // Entry removed.
    const removedEntry = buildAutoMemoryIndexContext(projectDir, entryB, {
      memoryDir: userDir,
      indexContent: userA,
    });
    expect(getAutoMemorySnapshot(history, removedEntry)).toBeDefined();

    // Entry added.
    const addedEntry = buildAutoMemoryIndexContext(
      projectDir,
      [entryA, entryB, '- [Topic C](project/c.md) — Gamma'].join('\n'),
      { memoryDir: userDir, indexContent: userA },
    );
    expect(getAutoMemorySnapshot(history, addedEntry)).toBeDefined();
  });

  it('distinguishes budget-neutral reorders from reorders that change which entries fit', () => {
    const projectDir = '/workspace/.qwen/memory';
    const smallWindow = 64_000;
    const entries = Array.from(
      { length: 110 },
      (_, i) =>
        `- [Topic ${String(i).padStart(3, '0')}](project/t-${String(i).padStart(3, '0')}.md) — Entry description`,
    );

    const initialCatalog = buildAutoMemoryIndexContext(
      projectDir,
      entries.join('\n'),
      undefined,
      undefined,
      smallWindow,
    );
    const history: Content[] = [];
    appendAutoMemorySnapshot(
      history,
      getAutoMemorySnapshot(history, initialCatalog)!,
    );

    // Moving an already-visible entry to the front keeps the exact same visible set.
    const visibleReorder = [
      entries[5],
      ...entries.slice(0, 5),
      ...entries.slice(6),
    ];
    const reorderedVisibleCatalog = buildAutoMemoryIndexContext(
      projectDir,
      visibleReorder.join('\n'),
      undefined,
      undefined,
      smallWindow,
    );
    expect(
      getAutoMemorySnapshot(history, reorderedVisibleCatalog),
    ).toBeUndefined();

    // Moving a previously dropped entry to the front changes which entries fit within the budget.
    const promotedDropped = [
      entries[105],
      ...entries.slice(0, 105),
      ...entries.slice(106),
    ];
    const promotedCatalog = buildAutoMemoryIndexContext(
      projectDir,
      promotedDropped.join('\n'),
      undefined,
      undefined,
      smallWindow,
    );
    expect(getAutoMemorySnapshot(history, promotedCatalog)).toBeDefined();
  });
});

describe('incremental legacy catalogs', () => {
  const entries = Array.from(
    { length: 40 },
    (_, i) => `- [Note ${i}](notes/${i}.md) — saved detail`,
  );
  const render = (lines: string[]) =>
    buildAutoMemoryIndexContext('/project', lines.join('\n'), {
      memoryDir: '/user',
      indexContent: entries[0],
    });

  it('updates the generated truncation warning with two edits, then with a scan-count change alone', () => {
    const docs = Array.from({ length: 205 }, (_, i) => ({
      scope: 'project' as const,
      type: 'project' as const,
      relativePath: `notes/${i}.md`,
      filePath: `/project/notes/${i}.md`,
      filename: `${i}.md`,
      title: `Topic ${i}`,
      description: 'detail '.repeat(16).trim(),
      category: 'uncategorized' as const,
      keywords: [],
      usageScenarios: [],
      body: '',
      mtimeMs: 0,
    }));
    const history: Content[] = [];
    const send = () => {
      const index = buildManagedAutoMemoryIndex(
        docs.slice(0, 200),
        undefined,
        docs.slice(200),
        true,
      );
      const catalog = buildAutoMemoryIndexContext('/project', index, {
        memoryDir: '/user',
        indexContent: entries[0],
      });
      const snapshot = getAutoMemorySnapshot(history, catalog)!;
      appendAutoMemorySnapshot(history, snapshot);
      const restored = restoreMemoryCatalogs(structuredClone(history));
      expect(getAutoMemorySnapshot(restored, catalog)).toBeUndefined();
      const warning = index.split('\n').at(-1)!;
      expect(warning).toContain('UTF-16 code units');
      expect(snapshot.text).toContain(warning);
      return snapshot.text!;
    };
    const base = send();
    for (const doc of docs.slice(0, 2))
      doc.description = doc.description.slice(0, -3);
    const edit = send();
    expect(edit).toContain('update v1');
    expect(edit.match(/^- \[/gm)).toHaveLength(2);
    expect(edit).not.toContain('/user/MEMORY.md');
    expect(edit.length).toBeLessThan(base.length / 10);
    docs.pop();
    const countOnly = send();
    expect(countOnly).toContain('Dropped 4 of 204 topic files');
    expect(countOnly).not.toMatch(/^- \[|^Remove /m);
  });

  it('reconstructs each visible set across eviction, return, reorder and an empty reset', () => {
    const history: Content[] = [];
    const send = (lines: string[]) => {
      const snapshot = getAutoMemorySnapshot(history, render(lines))!;
      appendAutoMemorySnapshot(history, snapshot);
      expect(
        getAutoMemorySnapshot(
          structuredClone(history),
          render([...lines].reverse()),
        ),
      ).toBeUndefined();
      return snapshot.text!;
    };
    const baseline = send(entries);
    const replacement = '- [New](notes/new.md) — new detail';
    const change = send([...entries.slice(1), replacement]);
    expect(change).toContain('Remove notes/0.md');
    expect(change).toContain(replacement);
    expect(change).not.toContain('/user');
    expect(send(entries)).toContain('Remove notes/new.md');
    expect(
      getAutoMemorySnapshot(history, EMPTY_AUTO_MEMORY_CATALOG)?.text,
    ).toContain(EMPTY_AUTO_MEMORY_CATALOG);
    expect(
      getAutoMemorySnapshot(history, render([...entries, '> WARNING: more']))
        ?.text,
    ).toContain('full snapshot');
    expect(
      getAutoMemorySnapshot(history, render([...entries, entries[0]]))?.text,
    ).toContain('full snapshot');
    expect(history[0].parts?.[0].text).toBe(baseline);
  });

  it('keeps cheap updates beyond eight edits and rejects a missing intermediate link', () => {
    const history: Content[] = [];
    for (let i = 0; i <= 9; i++) {
      const next = render([`- [Version ${i}](v.md)`, ...entries]);
      const part = getAutoMemorySnapshot(history, next)!;
      expect(part.text).toContain(i === 0 ? 'full snapshot' : 'update v1');
      appendAutoMemorySnapshot(history, part);
      expect(getAutoMemorySnapshot(history, next)).toBeUndefined();
    }
    const parts = history[0].parts!;
    const corrupt = [
      { role: 'user', parts: [{ ...parts[1], text: 1 }] },
    ] as unknown as Content[];
    expect(restoreMemoryCatalogs(corrupt)).toEqual([]);
    const broken = [
      { role: 'user', parts: [{ text: 'ask' }, parts[0], parts[2]] },
    ];
    expect(restoreMemoryCatalogs(broken)).toEqual([
      { role: 'user', parts: [{ text: 'ask' }] },
    ]);
    expect(getAutoMemorySnapshot(broken, render(entries))?.text).toContain(
      'full snapshot',
    );
    const fresh = getAutoMemorySnapshot([], render(entries))!;
    expect(
      restoreMemoryCatalogs([...broken, { role: 'user', parts: [fresh] }]).at(
        -1,
      )?.parts,
    ).toEqual([fresh]);
  });

  // The header digest authenticates the parent block only, so a body that
  // addresses one target twice is the one ambiguity replay itself must catch.
  it.each([
    {
      name: 'path',
      base: entries,
      next: [...entries.slice(1), '- [New](notes/new.md) — new detail'],
      repeat: '- [New](notes/new.md) — new detail',
    },
    {
      name: 'warning',
      base: [
        ...entries,
        '',
        '> WARNING: MEMORY.md is too large; only part of it was written.',
      ],
      next: [
        ...entries,
        '',
        '> WARNING: MEMORY.md is 320 lines (limit 200). Only part of it was loaded.',
      ],
      repeat:
        'Replace index warning: > WARNING: MEMORY.md is 320 lines (limit 200). Only part of it was loaded.',
    },
  ])(
    'reseeds a full snapshot when an update repeats one $name',
    ({ base, next, repeat }) => {
      const history: Content[] = [];
      appendAutoMemorySnapshot(
        history,
        getAutoMemorySnapshot(history, render(base))!,
      );
      const nextCatalog = render(next);
      const update = getAutoMemorySnapshot(history, nextCatalog)!;
      expect(update.text).toContain('update v1');
      expect(update.text!.split(repeat)).toHaveLength(2);
      const ambiguous: Content[] = [
        {
          role: 'user',
          parts: [
            { text: 'ask' },
            history[0].parts![0],
            {
              ...update,
              text: update.text!.replace(repeat, `${repeat}\n${repeat}`),
            },
          ],
        },
      ];
      expect(ambiguous[0].parts!.at(-1)!.text!.split('\n')).toHaveLength(
        update.text!.split('\n').length + 1,
      );
      expect(restoreMemoryCatalogs(structuredClone(ambiguous))).toEqual([
        { role: 'user', parts: [{ text: 'ask' }] },
      ]);
      expect(getAutoMemorySnapshot(ambiguous, nextCatalog)?.text).toContain(
        'full snapshot',
      );
    },
  );

  it('replaces the same relative path once per section in a single update', () => {
    const history: Content[] = [];
    appendAutoMemorySnapshot(
      history,
      getAutoMemorySnapshot(history, render(entries))!,
    );
    const update = getAutoMemorySnapshot(
      history,
      buildAutoMemoryIndexContext(
        '/project',
        [
          entries[0].replace('saved detail', 'project edit'),
          ...entries.slice(1),
        ].join('\n'),
        {
          memoryDir: '/user',
          indexContent: entries[0].replace('saved detail', 'user edit'),
        },
      ),
    )!;
    expect(update.text).toContain('update v1');
    expect(
      update.text!.match(/^- \[Note 0\]\(notes\/0\.md\) — /gm),
    ).toHaveLength(2);
    expect(
      restoreMemoryCatalogs([
        ...structuredClone(history),
        { role: 'user', parts: [update] },
      ]),
    ).toHaveLength(2);
  });

  it('re-anchors when an update costs as much as the snapshot it replaces', () => {
    const long = 'x'.repeat(200);
    const seed = (catalog: string) => {
      const history: Content[] = [];
      appendAutoMemorySnapshot(
        history,
        getAutoMemorySnapshot(history, catalog)!,
      );
      return history;
    };
    // One changed entry in a one-entry catalog: the update repeats that entry
    // and still carries the header, note and heading.
    const small = seed(
      buildAutoMemoryIndexContext('/project', '- [Note](notes/0.md)'),
    );
    expect(
      getAutoMemorySnapshot(
        small,
        buildAutoMemoryIndexContext(
          '/project',
          `- [Note](notes/0.md) — ${long}`,
        ),
      )?.text,
    ).toContain('full snapshot');
    const large = seed(render(entries));
    expect(
      getAutoMemorySnapshot(
        large,
        render([`- [Note 0](notes/0.md) — ${long}`, ...entries.slice(1)]),
      )?.text,
    ).toContain('update v1');
  });
});

describe('legacy index rebuild on body-only edits', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it('reorders on-disk MEMORY.md by recency while suppressing redundant conversation snapshots', async () => {
    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-memory-reorder-'),
    );
    tempDirs.push(tempDir);
    const projectRoot = path.join(tempDir, 'project');
    const owner = {
      cwd: projectRoot,
      memoryBaseDir: path.join(tempDir, 'memory-base'),
    };
    const memoryRoot = getAutoMemoryRoot(projectRoot, owner);
    await fs.mkdir(path.join(memoryRoot, 'project'), { recursive: true });

    const fileA = path.join(memoryRoot, 'project', 'a.md');
    const fileB = path.join(memoryRoot, 'project', 'b.md');
    await fs.writeFile(
      fileA,
      '---\nname: Topic A\ndescription: Alpha description\ntype: project\n---\n\nInitial body A.\n',
      'utf-8',
    );
    await fs.writeFile(
      fileB,
      '---\nname: Topic B\ndescription: Beta description\ntype: project\n---\n\nInitial body B.\n',
      'utf-8',
    );
    await fs.utimes(
      fileA,
      new Date(1_700_000_000_000),
      new Date(1_700_000_000_000),
    );
    await fs.utimes(
      fileB,
      new Date(1_700_000_060_000),
      new Date(1_700_000_060_000),
    );

    const firstIndex = await rebuildManagedAutoMemoryIndex(projectRoot, owner);
    expect(firstIndex.indexOf('project/b.md')).toBeLessThan(
      firstIndex.indexOf('project/a.md'),
    );

    const history: Content[] = [];
    const firstSnapshot = getAutoMemorySnapshot(
      history,
      buildAutoMemoryIndexContext(memoryRoot, firstIndex),
    )!;
    appendAutoMemorySnapshot(history, firstSnapshot);

    // Body-only edit to a.md makes it newer than b.md while frontmatter stays intact.
    await fs.writeFile(
      fileA,
      '---\nname: Topic A\ndescription: Alpha description\ntype: project\n---\n\nUpdated body A with extra details.\n',
      'utf-8',
    );
    await fs.utimes(
      fileA,
      new Date(1_700_000_120_000),
      new Date(1_700_000_120_000),
    );

    const reorderedIndex = await rebuildManagedAutoMemoryIndex(
      projectRoot,
      owner,
    );
    const onDiskIndex = await fs.readFile(
      getAutoMemoryIndexPath(projectRoot, owner),
      'utf-8',
    );
    expect(onDiskIndex).toBe(reorderedIndex);
    expect(reorderedIndex.indexOf('project/a.md')).toBeLessThan(
      reorderedIndex.indexOf('project/b.md'),
    );
    expect(
      getAutoMemorySnapshot(
        history,
        buildAutoMemoryIndexContext(memoryRoot, reorderedIndex),
      ),
    ).toBeUndefined();

    // Frontmatter description edit still triggers a new snapshot.
    await fs.writeFile(
      fileA,
      '---\nname: Topic A\ndescription: Revised alpha description\ntype: project\n---\n\nUpdated body A with extra details.\n',
      'utf-8',
    );
    await fs.utimes(
      fileA,
      new Date(1_700_000_180_000),
      new Date(1_700_000_180_000),
    );

    const updatedIndex = await rebuildManagedAutoMemoryIndex(
      projectRoot,
      owner,
    );
    const updatedSnapshot = getAutoMemorySnapshot(
      history,
      buildAutoMemoryIndexContext(memoryRoot, updatedIndex),
    );
    expect(updatedSnapshot?.text).toContain('Revised alpha description');
  });
});

describe('legacy catalog request budget', () => {
  const rows = (scope: string) =>
    Array.from(
      { length: 100 },
      (_, i) => `- [${scope} ${i}](${i}.md) — ${'保存的检查步骤'.repeat(10)}`,
    );
  const pinned = '- [Rule](pinned/rule.md) — always check';
  const render = (project: string[]) =>
    buildAutoMemoryIndexContext(
      '/project',
      [...project, pinned].join('\n'),
      { memoryDir: '/user', indexContent: rows('user').join('\n') },
      { memoryDir: '/team', indexContent: rows('team').join('\n') },
    );

  it('shares one snapshot across scopes and keeps the same selection through reorder and resume', () => {
    const project = rows('project');
    const source = render(project);
    const snapshot = getAutoMemorySnapshot([], source)!;
    expect(estimateTextTokens(snapshot.text!)).toBeLessThanOrEqual(4096);
    expect(snapshot.text).toContain('Partial catalog');
    expect(snapshot.text).toContain(pinned);
    for (const name of ['user', 'project', 'team']) {
      expect(snapshot.text).toContain(rows(name)[0]);
      expect(snapshot.text).not.toContain(rows(name)[99]);
    }
    const history = [{ role: 'user', parts: [{ text: 'question' }, snapshot] }];
    const restored = restoreMemoryCatalogs(structuredClone(history));
    expect(
      getAutoMemorySnapshot(restored, render([...project].reverse())),
    ).toBeUndefined();
    project[0] = project[0].replace('project 0', 'updated');
    const current = render(project);
    const update = getAutoMemorySnapshot(restored, current)!;
    expect(update.text).toContain('update v1');
    expect(update.text).toContain('[updated]');
    appendAutoMemorySnapshot(restored, update);
    expect(
      getAutoMemorySnapshot(restored, render([...project].reverse())),
    ).toBeUndefined();
    const oneShot = appendAutoMemoryContext(history, source);
    expect(oneShot[0].parts).toEqual([
      { text: 'question' },
      catalogPart(
        snapshot.text!.slice(snapshot.text!.indexOf('<system-reminder>')),
      ),
    ]);
    expect(
      projectMemoryCatalogHistory(
        { getLegacyMemoryCatalogRoots: () => ['/project', '/user'] },
        restored,
        buildAutoMemoryIndexContext('/project', project[0]),
      ),
    ).toEqual([{ role: 'user', parts: [{ text: 'question' }] }]);
  });

  it('suppresses a reorder after a hidden edit but still sends visible changes', () => {
    const project = rows('project');
    const history: Content[] = [];
    appendAutoMemorySnapshot(
      history,
      getAutoMemorySnapshot(history, render(project))!,
    );
    const block = history[0].parts![0].text!;
    expect(block).not.toContain(rows('project')[99]);

    // An edit the budget hides is never sent, so it must not stale the source
    // identity that a later reorder is recognized by.
    const edited = [...project];
    edited[99] = edited[99].replace('project 99', 'revised while hidden');
    expect(getAutoMemorySnapshot(history, render(edited))).toBeUndefined();

    const reordered = render([...edited].reverse());
    expect(getAutoMemorySnapshot(history, reordered)).toBeUndefined();
    expect(
      getAutoMemorySnapshot(
        restoreMemoryCatalogs(structuredClone(history)),
        reordered,
      ),
    ).toBeUndefined();

    // A rewrite of a row the recorded view does show still reaches the model...
    const visible = [...edited];
    visible[0] = visible[0].replace('project 0', 'revised while visible');
    expect(getAutoMemorySnapshot(history, render(visible))?.text).toContain(
      'revised while visible',
    );
    // ...and so does an entry whose path is new to the source.
    expect(
      getAutoMemorySnapshot(
        history,
        render(['- [Added](added.md) — new row', ...edited]),
      )?.text,
    ).toContain('added.md');
    // A warning the source gains reaches the model even though no path changed.
    expect(
      getAutoMemorySnapshot(
        history,
        buildAutoMemoryIndexContext(
          '/project',
          [...edited, pinned].join('\n'),
          {
            memoryDir: '/user',
            indexContent: [
              ...rows('user'),
              '',
              '> WARNING: MEMORY.md is 320 lines (limit 200). Only part of it was loaded.',
            ].join('\n'),
          },
          { memoryDir: '/team', indexContent: rows('team').join('\n') },
        ),
      )?.text,
    ).toContain('MEMORY.md is 320 lines');
    expect(block).toBe(history[0].parts![0].text);
  });

  it('bounds repeated edits and oversized legacy history without cutting chains or mutating the transcript', () => {
    const project = rows('project');
    const source = render(project);
    const legacy = {
      text: getAutoMemorySnapshot([], 'x')!.text!.slice(0, -1) + source,
      partMetadata: { [AUTO_MEMORY_SNAPSHOT_METADATA]: true },
    };
    const question = { text: legacy.text };
    const raw: Content[] = [
      { role: 'user', parts: [question, legacy, legacy] },
    ];
    expect(projectMemoryCatalogHistory({}, raw, source)).toEqual([
      { role: 'user', parts: [question] },
    ]);
    let anchors = 0;
    for (let i = 0; i < 40; i++) {
      project[0] = `- [Revision ${i}](0.md) — ${'新内容'.repeat(24)}`;
      const current = render(project);
      const pending = getProjectedMemoryCatalogSnapshot({}, raw, current)!;
      if (pending.text!.startsWith('Current memory catalog')) anchors++;
      expect(pending.text).toContain(`[Revision ${i}]`);
      raw.push({ role: 'user', parts: [{ text: `turn ${i}` }, pending] });
      const sent = projectMemoryCatalogHistory({}, raw, current);
      const blocks = sent
        .flatMap((entry) => entry.parts ?? [])
        .filter(
          (part) => part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true,
        );
      expect(blocks[0].text).toContain('full snapshot');
      expect(
        blocks.reduce((n, part) => n + estimateTextTokens(part.text!), 0),
      ).toBeLessThanOrEqual(8192);
      expect(restoreMemoryCatalogs(sent)).toBe(sent);
      expect(getAutoMemorySnapshot(sent, current)).toBeUndefined();
      expect(withoutAutoMemorySnapshots(sent)).toEqual(
        withoutAutoMemorySnapshots(raw),
      );
    }
    expect(anchors).toBeGreaterThan(1);
    expect(anchors).toBeLessThan(4);
    expect(raw[0].parts).toEqual([question, legacy, legacy]);
  });
});

describe('appendAutoMemoryContext', () => {
  it('keeps input history unchanged across catalog revisions and repeated requests', () => {
    const contents: Content[] = [
      { role: 'user', parts: [{ text: 'earlier question' }] },
      { role: 'model', parts: [{ text: 'earlier answer' }] },
      { role: 'user', parts: [{ text: 'current question' }] },
    ];
    const original = structuredClone(contents);
    const first = appendAutoMemoryContext(contents, catalog);
    const updated = appendAutoMemoryContext(contents, 'updated catalog');
    expect(contents).toEqual(original);
    expect(first.slice(0, -1)).toEqual(original.slice(0, -1));
    expect(first.at(-1)?.parts).toEqual([
      { text: 'current question' },
      catalogPart(catalog),
    ]);
    expect(updated.at(-1)?.parts).toEqual([
      { text: 'current question' },
      catalogPart('updated catalog'),
    ]);
    expect(appendAutoMemoryContext(contents, catalog)).toEqual(first);
    expect(appendAutoMemoryContext(contents, '')).toBe(contents);
    expect(appendAutoMemoryContext(contents, EMPTY_AUTO_MEMORY_CATALOG)).toBe(
      contents,
    );
  });

  it('places catalog data after tool responses without changing the tool pair', () => {
    const contents: Content[] = [
      {
        role: 'model',
        parts: [{ functionCall: { id: 'a', name: 'read_file', args: {} } }],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'a',
              name: 'read_file',
              response: { output: 'ok' },
            },
          },
        ],
      },
    ];
    const result = appendAutoMemoryContext(contents, catalog);
    expect(result[0]).toBe(contents[0]);
    expect(result[1].parts?.[0]).toBe(contents[1].parts?.[0]);
    expect(result[1].parts?.at(-1)).toEqual(catalogPart(catalog));
    expect(contents[1].parts).toHaveLength(1);
  });

  it('uses a trailing user entry for empty history and a model tail', () => {
    const tail = { role: 'user', parts: [catalogPart(catalog)] };
    expect(appendAutoMemoryContext([], catalog)).toEqual([tail]);
    const contents: Content[] = [
      { role: 'model', parts: [{ text: 'answer' }] },
    ];
    expect(appendAutoMemoryContext(contents, catalog)).toEqual([
      ...contents,
      tail,
    ]);
    expect(contents).toHaveLength(1);
  });
});
