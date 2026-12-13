/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  renderAvailableSkillsBlock,
  searchSkillEntries,
  type AvailableSkillEntry,
} from './skill-utils.js';

const entries: AvailableSkillEntry[] = [
  { name: 'review', description: 'Review changed code.', level: 'bundled' },
  {
    name: 'e2e-testing',
    description: 'Run end-to-end tests.',
    whenToUse: 'When verifying CLI behavior.',
    level: 'project',
  },
  { name: 'pdf', description: 'Work with PDF files.', level: 'user' },
  { name: 'mcp-prompt', description: 'A model-invocable command.' },
];

describe('renderAvailableSkillsBlock names-only tier', () => {
  it('keeps the <skill><name> skeleton and drops description/location', () => {
    const block = renderAvailableSkillsBlock(entries, { namesOnly: true });
    expect(block).toContain('<skill>\n<name>\nreview\n</name>\n</skill>');
    expect(block).not.toContain('<description>');
    expect(block).not.toContain('<location>');
    expect(block).not.toContain('Review changed code.');
  });

  it('renders command entries (no level) as names only too', () => {
    const block = renderAvailableSkillsBlock(entries, { namesOnly: true });
    expect(block).toContain('<skill>\n<name>\nmcp-prompt\n</name>\n</skill>');
    expect(block).not.toContain('A model-invocable command.');
  });

  it('XML-escapes names and keeps the stable sort', () => {
    const block = renderAvailableSkillsBlock(
      [{ name: 'a<b>&"c', description: 'x', level: 'project' }],
      { namesOnly: true },
    );
    expect(block).toContain('a&lt;b&gt;&amp;&quot;c');
    expect(block).not.toContain('a<b>');
    // File skills (with level) sort before commands; alphabetical within group.
    const sorted = renderAvailableSkillsBlock(entries, { namesOnly: true });
    const names = [...sorted.matchAll(/<name>\n([\s\S]*?)\n<\/name>/g)].map(
      (m) => m[1],
    );
    expect(names).toEqual(['e2e-testing', 'pdf', 'review', 'mcp-prompt']);
  });

  it('full mode is unchanged when namesOnly is omitted', () => {
    const block = renderAvailableSkillsBlock(entries);
    expect(block).toContain('Review changed code.');
    expect(block).toContain('<description>');
    expect(block).toContain('<location>');
  });
});

describe('searchSkillEntries', () => {
  it('select: returns exact entries (case-insensitive), in requested order', () => {
    expect(searchSkillEntries(entries, 'select:pdf,review').matched).toEqual([
      entries[2],
      entries[0],
    ]);
    expect(searchSkillEntries(entries, 'select:PDF').matched).toEqual([
      entries[2],
    ]);
  });

  it('select:* returns the full catalog in stable sort order', () => {
    const all = searchSkillEntries(entries, 'select:*');
    expect(all.matched.map((e) => e.name)).toEqual([
      'e2e-testing',
      'pdf',
      'review',
      'mcp-prompt',
    ]);
    expect(all.dropped).toEqual([]);
  });

  it('select: dedups repeated names and reports unknown ones as dropped', () => {
    const r = searchSkillEntries(entries, 'select:pdf,pdf,nope');
    expect(r.matched).toEqual([entries[2]]);
    expect(r.dropped).toEqual(['nope']);
  });

  it('select: caps the list at 20 and reports the dropped names', () => {
    const many: AvailableSkillEntry[] = Array.from({ length: 30 }, (_, i) => ({
      name: `s${i}`,
      description: 'd',
      level: 'project' as const,
    }));
    const query = `select:${many.map((e) => e.name).join(',')}`;
    const r = searchSkillEntries(many, query);
    expect(r.matched).toHaveLength(20);
    expect(r.dropped).toEqual(many.slice(20).map((e) => e.name));
  });

  it('select: resolves exact spelling before case-insensitive fallback', () => {
    const deploy: AvailableSkillEntry = {
      name: 'Deploy',
      description: 'Project deploy skill',
      level: 'project',
    };
    const deployCmd: AvailableSkillEntry = {
      name: 'deploy',
      description: 'Command deploy',
    };
    const fixture = [deploy, deployCmd];
    expect(searchSkillEntries(fixture, 'select:Deploy').matched).toEqual([
      deploy,
    ]);
    expect(searchSkillEntries(fixture, 'select:deploy').matched).toEqual([
      deployCmd,
    ]);
    // No exact spelling and two case-variants: ambiguous, do not guess.
    const ambiguous = searchSkillEntries(fixture, 'select:DEPLOY');
    expect(ambiguous.matched).toEqual([]);
    expect(ambiguous.dropped).toEqual(['DEPLOY']);
  });

  it('select: honors a whole comma-bearing name before splitting', () => {
    const comma: AvailableSkillEntry = {
      name: 'a,b',
      description: 'Comma command',
    };
    const r = searchSkillEntries([comma, ...entries], 'select:a,b');
    expect(r.matched).toEqual([comma]);
    expect(r.dropped).toEqual([]);
  });

  it('keywords rank name matches before description matches', () => {
    // doc-tools matches only via description and sorts alphabetically BEFORE
    // pdf, so deleting the rank-0/rank-1 ordering would put it first and fail.
    const fixture: AvailableSkillEntry[] = [
      ...entries,
      {
        name: 'doc-tools',
        description: 'Convert pdf and office files.',
        level: 'user',
      },
    ];
    const result = searchSkillEntries(fixture, 'pdf');
    expect(result.matched.map((e) => e.name)).toEqual(['pdf', 'doc-tools']);
  });

  it('select: is case-insensitive and strips surrounding quotes per name', () => {
    expect(searchSkillEntries(entries, 'Select:PDF').matched).toEqual([
      entries[2],
    ]);
    expect(
      searchSkillEntries(entries, 'select:"pdf",\'review\'').matched,
    ).toEqual([entries[2], entries[0]]);
  });

  it('keywords match description and whenToUse', () => {
    expect(
      searchSkillEntries(entries, 'end-to-end').matched.map((e) => e.name),
    ).toEqual(['e2e-testing']);
    expect(
      searchSkillEntries(entries, 'verifying CLI').matched.map((e) => e.name),
    ).toEqual(['e2e-testing']);
  });

  it('keywords tokenize multi-word queries and normalize quotes/punctuation', () => {
    const pr: AvailableSkillEntry = {
      name: 'pr-review',
      description: 'Review a GitHub pull request before merging',
      level: 'project',
    };
    const fixture = [pr, ...entries];
    expect(
      searchSkillEntries(fixture, 'pull request review').matched.map(
        (e) => e.name,
      ),
    ).toEqual(['pr-review']);
    expect(searchSkillEntries(fixture, "'pdf'").matched).toEqual([entries[2]]);
    expect(searchSkillEntries(fixture, 'pdf.').matched).toEqual([entries[2]]);
  });

  it('keywords cap at 20 and return empty for no match / empty query', () => {
    const many: AvailableSkillEntry[] = Array.from({ length: 30 }, (_, i) => ({
      name: `skill-${i}`,
      description: 'common needle',
      level: 'project' as const,
    }));
    const r = searchSkillEntries(many, 'needle');
    expect(r.matched).toHaveLength(20);
    expect(r.dropped).toHaveLength(10);
    expect(searchSkillEntries(entries, 'zzz-no-match').matched).toEqual([]);
    expect(searchSkillEntries(entries, '   ').matched).toEqual([]);
  });
});

describe('renderAvailableSkillsBlock preserveOrder', () => {
  it('keeps query relevance order when preserveOrder, sorts otherwise', () => {
    const pdf: AvailableSkillEntry = {
      name: 'pdf',
      description: 'x',
      level: 'user',
    };
    const doc: AvailableSkillEntry = {
      name: 'doc-tools',
      description: 'pdf',
      level: 'user',
    };
    const names = (block: string) =>
      [...block.matchAll(/<name>\n([\s\S]*?)\n<\/name>/g)].map((m) => m[1]);
    expect(
      names(renderAvailableSkillsBlock([pdf, doc], { preserveOrder: true })),
    ).toEqual(['pdf', 'doc-tools']);
    expect(names(renderAvailableSkillsBlock([pdf, doc]))).toEqual([
      'doc-tools',
      'pdf',
    ]);
  });
});
