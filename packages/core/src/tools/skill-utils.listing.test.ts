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
  it('select: returns exact entries (case-insensitive), in requested order, with empty dropped', () => {
    const exact = searchSkillEntries(entries, 'select:pdf,review');
    expect(exact.matched).toEqual([entries[2], entries[0]]);
    expect(exact.dropped).toEqual([]);

    // Case-insensitive fallback must not report the resolved name as dropped or notFound.
    const ci = searchSkillEntries(entries, 'select:PDF');
    expect(ci.matched).toEqual([entries[2]]);
    expect(ci.dropped).toEqual([]);
    expect(ci.notFound).toEqual([]);

    // Mixed-case duplicates of the same entry dedup without dropping the alias.
    const dup = searchSkillEntries(entries, 'select:pdf,PDF');
    expect(dup.matched).toEqual([entries[2]]);
    expect(dup.dropped).toEqual([]);
    expect(dup.notFound).toEqual([]);

    // Lowercase habit against an uppercase catalog entry resolves cleanly.
    const upper: AvailableSkillEntry = {
      name: 'Deploy',
      description: 'Deploy app',
      level: 'project',
    };
    const lowerHit = searchSkillEntries([upper], 'select:deploy');
    expect(lowerHit.matched).toEqual([upper]);
    expect(lowerHit.dropped).toEqual([]);
    expect(lowerHit.notFound).toEqual([]);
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
    expect(all.notFound).toEqual([]);
  });

  it('select: dedups repeated names and reports unknown ones in notFound (not dropped)', () => {
    const r = searchSkillEntries(entries, 'select:pdf,pdf,nope,nope');
    expect(r.matched).toEqual([entries[2]]);
    expect(r.dropped).toEqual([]);
    expect(r.notFound).toEqual(['nope']);
  });

  it('select: caps the list at 20 and reports over-cap names without hiding case-variants', () => {
    const many: AvailableSkillEntry[] = Array.from({ length: 30 }, (_, i) => ({
      name: `s${i}`,
      description: 'd',
      level: 'project' as const,
    }));
    // select:* is exempt from the 20-entry cap and returns the full catalog.
    const allMany = searchSkillEntries(many, 'select:*');
    expect(allMany.matched).toHaveLength(30);
    expect(allMany.dropped).toEqual([]);
    expect(allMany.notFound).toEqual([]);

    const query = `select:${many.map((e) => e.name).join(',')}`;
    const r = searchSkillEntries(many, query);
    expect(r.matched).toHaveLength(20);
    expect(r.dropped).toEqual(many.slice(20).map((e) => e.name));

    // When both Deploy (#20, returned) and deploy (#21, past cap) exist,
    // deploy must still be reported dropped (lowercased set diff would hide it).
    const capCatalog: AvailableSkillEntry[] = [
      ...Array.from({ length: 19 }, (_, i) => ({
        name: `k${i}`,
        description: 'd',
        level: 'project' as const,
      })),
      { name: 'Deploy', description: 'upper', level: 'project' },
      { name: 'deploy', description: 'lower' },
    ];
    const capRes = searchSkillEntries(
      capCatalog,
      `select:${capCatalog.map((e) => e.name).join(',')}`,
    );
    expect(capRes.matched).toHaveLength(20);
    expect(capRes.matched[19].name).toBe('Deploy');
    expect(capRes.dropped).toEqual(['deploy']);

    // Two case-variants pointing to the same over-cap entry dedup to canonical.
    const overDup = searchSkillEntries(
      many,
      `select:${many
        .slice(0, 20)
        .map((e) => e.name)
        .join(',')},S20,s20`,
    );
    expect(overDup.dropped).toEqual(['s20']);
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
    expect(ambiguous.dropped).toEqual([]);
    expect(ambiguous.notFound).toEqual(['DEPLOY']);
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
    const ci = searchSkillEntries(entries, 'Select:PDF');
    expect(ci.matched).toEqual([entries[2]]);
    expect(ci.dropped).toEqual([]);
    const quoted = searchSkillEntries(entries, 'select:"pdf",\'review\'');
    expect(quoted.matched).toEqual([entries[2], entries[0]]);
    expect(quoted.dropped).toEqual([]);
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
    expect(
      searchSkillEntries(fixture, 'pull, request (review)').matched.map(
        (e) => e.name,
      ),
    ).toEqual(['pr-review']);
    expect(searchSkillEntries(fixture, "'pdf'").matched).toEqual([entries[2]]);
    expect(searchSkillEntries(fixture, 'pdf.').matched).toEqual([entries[2]]);
    // Astral Unicode letter (surrogate pair) survives edge trimming & case folding cleanly.
    const astral: AvailableSkillEntry = {
      name: 'deseret',
      description: 'Symbol 𐐨 marker',
      level: 'project',
    };
    expect(searchSkillEntries([astral], '«𐐀»').matched).toEqual([astral]);
  });

  it('handles long punctuation runs in linear time without regex backtracking', () => {
    const start = performance.now();
    const res = searchSkillEntries(entries, `a${'!'.repeat(50_000)}b`);
    const elapsedMs = performance.now() - start;
    expect(res.matched).toEqual([]);
    expect(elapsedMs).toBeLessThan(200);
    const punctOnly = searchSkillEntries(entries, '!'.repeat(50_000));
    expect(punctOnly.matched).toEqual([]);
  });

  it('surfaces a skill named by a query with trailing punctuation even when another entry raw-matches the prose', () => {
    const catalog: AvailableSkillEntry[] = [
      {
        name: 'git-commit',
        description: 'Commit helper. Pairs with review.',
        level: 'bundled',
      },
      {
        name: 'review',
        description: 'Code review for pending changes',
        level: 'bundled',
      },
    ];
    const res = searchSkillEntries(catalog, 'review.');
    expect(res.matched.map((e) => e.name)).toEqual(['review', 'git-commit']);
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
