/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryFilePath,
  getAutoMemoryRoot,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';
import { getImportedProjectMemoryRoot } from './import-paths.js';
import {
  compareAutoMemoryDocuments,
  diagnoseAutoMemoryTopicFrontmatter,
  formatAutoMemoryTopicFrontmatterError,
  parseAutoMemoryTopicDocument,
  rereadAutoMemoryDocument,
  sanitizeAutoMemoryPromptField,
  scanAllAutoMemoryTopicDocuments,
  scanAutoMemoryIndexDocumentsFromRoot,
  scanAutoMemorySnapshot,
  scanAutoMemoryTopicDocuments,
  scanTeamAutoMemoryTopicDocuments,
  scanUserAutoMemoryTopicDocuments,
  type AutoMemoryDocumentCache,
  validateStructuredAutoMemoryDocument,
} from './structured-scan.js';
import { ensureAutoMemoryScaffold } from './store.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual };
});

describe('auto-memory topic scanning', () => {
  let tempDir: string;
  let projectRoot: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-memory-scan-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    await ensureAutoMemoryScaffold(projectRoot);
  });

  afterEach(async () => {
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  it('strips Unicode control and format characters from prompt fields', () => {
    expect(sanitizeAutoMemoryPromptField('a\u00adb\u2060c\u{e0061}', 100)).toBe(
      'abc',
    );
  });

  it('parses a CRLF (Windows checkout) topic document', () => {
    // Team files are read raw (utf-8); a Windows checkout yields `---\r\n`,
    // which the `^---\n` delimiter would reject — dropping the file from the
    // shared index. The parser must normalize CRLF first.
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/crlf.md',
      [
        '---',
        'type: project',
        'name: CRLF Memory',
        'description: Windows line endings',
        '---',
        '',
        'Body line one.',
      ].join('\r\n'),
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.scope).toBe('project');
    expect(parsed?.type).toBe('project');
    expect(parsed?.title).toBe('CRLF Memory');
    expect(parsed?.description).toBe('Windows line endings');
    // The body is normalized to LF, not left with stray carriage returns.
    expect(parsed?.body).toBe('Body line one.');
  });

  it('parses a managed auto-memory topic document', () => {
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/project.md',
      [
        '---',
        'type: project',
        'title: Project Memory',
        'description: Project context',
        '---',
        '',
        '# Project Memory',
        '',
        '- Release freeze starts Friday.',
      ].join('\n'),
    );

    expect(parsed).toEqual({
      scope: 'project',
      type: 'project',
      filePath: '/tmp/project.md',
      relativePath: 'project.md',
      filename: 'project.md',
      title: 'Project Memory',
      description: 'Project context',
      category: 'uncategorized',
      keywords: [],
      usageScenarios: ['Project context'],
      body: '# Project Memory\n\n- Release freeze starts Friday.',
      mtimeMs: 0,
      sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it('validates the complete structured-memory frontmatter contract', () => {
    const content = [
      '---',
      'name: Recall design',
      'description: How memory recall is organized',
      'type: project',
      'category: project_introduction',
      'keywords:',
      '  - memory recall',
      '  - focused subtree',
      'usage_scenarios:',
      '  - Reviewing memory architecture',
      '---',
      'Body remains unchanged.',
    ].join('\n');

    expect(validateStructuredAutoMemoryDocument(content)).toEqual({
      valid: true,
      missingOrInvalidFields: [],
    });
    expect(
      validateStructuredAutoMemoryDocument(
        content.replace('\n---\nBody', '\nbroken: [\n---\nBody'),
      ),
    ).toEqual({
      valid: false,
      missingOrInvalidFields: ['frontmatter-malformed'],
    });
  });

  it('distinguishes missing and malformed frontmatter', () => {
    expect(validateStructuredAutoMemoryDocument('Plain memory body.')).toEqual({
      valid: false,
      missingOrInvalidFields: ['frontmatter-missing'],
    });
    expect(
      validateStructuredAutoMemoryDocument(
        '--- \nname: Broken\ntype: project\n---\nBody',
      ),
    ).toEqual({
      valid: false,
      missingOrInvalidFields: ['frontmatter-malformed'],
    });
    for (const malformed of [
      '\uFEFF---\nname: Broken\n---\nBody',
      '\n---\nname: Broken\n---\nBody',
      '---\rname: Broken\r---\rBody',
      '---\nname: Broken\n  ---\nBody',
    ]) {
      expect(validateStructuredAutoMemoryDocument(malformed)).toEqual({
        valid: false,
        missingOrInvalidFields: ['frontmatter-malformed'],
      });
    }
  });

  it('reports a delimited head the strict parser cannot splice as terminally malformed', () => {
    // Tab indentation is a strict YAML error and a scalar/empty head holds no
    // mapping: migration can never splice owned keys into either losslessly,
    // so the file is excluded from candidacy instead of being retried on
    // every turn or wrapped into a new head that swallows the original one.
    for (const malformed of [
      '---\n\ttype: project\n\tname: Legacy\n---\nBody',
      '---\n\tname: Old Name\n\tdescription: old desc\n---\nBody',
      '---\njust a scalar\n---\nBody',
      '---\n---\nBody',
    ]) {
      expect(validateStructuredAutoMemoryDocument(malformed)).toEqual({
        valid: false,
        missingOrInvalidFields: ['frontmatter-malformed'],
      });
    }
    // A strict-valid map head missing fields stays a migration candidate:
    // the CST splice fills the gaps without touching anything else.
    expect(
      validateStructuredAutoMemoryDocument(
        '---\nname: Old name\ndescription: Old description\n---\nBody',
      ),
    ).toEqual({
      valid: false,
      missingOrInvalidFields: [
        'type',
        'category',
        'keywords',
        'usage_scenarios',
      ],
    });
  });

  it('keeps legacy parsing permissive while strict validation reports fields', () => {
    const content = [
      '---',
      'title: Legacy memory',
      'description: Legacy body description',
      'type: project',
      'category: invented_category',
      'keywords:',
      '  - only-one',
      'usage_scenarios: invalid',
      '---',
      'Legacy body.',
    ].join('\n');

    expect(
      parseAutoMemoryTopicDocument('/tmp/legacy.md', content),
    ).not.toBeNull();
    expect(validateStructuredAutoMemoryDocument(content)).toEqual({
      valid: false,
      missingOrInvalidFields: [
        'name',
        'category',
        'keywords',
        'usage_scenarios',
      ],
    });
  });

  it('keeps bare number and boolean scalars in free-text frontmatter fields', () => {
    // `name: 10183` parses as a YAML number; dropping it makes the topic
    // render as its own type and strict validation demand a migration.
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/issue-number.md',
      [
        '---',
        'name: 10183',
        'description: 42',
        'type: project',
        '---',
        'Body.',
      ].join('\n'),
    );
    expect(parsed?.title).toBe('10183');
    expect(parsed?.description).toBe('42');

    const structured = [
      '---',
      'name: 10183',
      'description: Rescue issue-numbered memories',
      'type: project',
      'category: project_introduction',
      'keywords:',
      '  - migration',
      '  - rescue',
      'usage_scenarios:',
      '  - Recovering a numbered topic',
      '---',
      'Body.',
    ].join('\n');
    expect(validateStructuredAutoMemoryDocument(structured)).toEqual({
      valid: true,
      missingOrInvalidFields: [],
    });
  });

  it('keeps fixed-vocabulary frontmatter fields closed to coerced scalars', () => {
    // Coercion must not smuggle a number into the closed vocabularies:
    // `type: 1` coerces to "1", which is still not an AUTO_MEMORY_TYPES member.
    const content = [
      '---',
      'name: Vocabulary stays closed',
      'description: Numeric type must not validate',
      'type: 1',
      'category: project_introduction',
      'keywords:',
      '  - vocabulary',
      '  - coercion',
      'usage_scenarios:',
      '  - Checking the membership guard',
      '---',
      'Body.',
    ].join('\n');
    expect(validateStructuredAutoMemoryDocument(content)).toEqual({
      valid: false,
      missingOrInvalidFields: ['type'],
    });
    expect(
      parseAutoMemoryTopicDocument('/tmp/numeric-type.md', content),
    ).toBeNull();
  });

  it('rejects duplicate or malformed structured keyword arrays', () => {
    const content = [
      '---',
      'name: Duplicate terms',
      'description: Invalid keyword metadata',
      'type: reference',
      'category: tool_experience',
      'keywords:',
      '  - memory search',
      '  - Memory Search',
      'usage_scenarios:',
      '  - Debugging recall',
      '---',
      'Body.',
    ].join('\n');

    expect(validateStructuredAutoMemoryDocument(content)).toMatchObject({
      valid: false,
      missingOrInvalidFields: ['keywords'],
    });
  });

  it('parses and sanitizes keyword arrays without dropping the document', () => {
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/keywords.md',
      [
        '---',
        'type: feedback',
        'name: Testing preference',
        'description: User prefers integration tests.',
        'keywords:',
        '  - Integration Testing',
        '  - integration testing',
        '  - "database\\u200b mocking"',
        '  - 42',
        '---',
        'Use real databases.',
      ].join('\n'),
      0,
      'feedback/testing.md',
      'user',
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.scope).toBe('user');
    expect(parsed?.category).toBe('uncategorized');
    expect(parsed?.keywords).toEqual([
      'Integration Testing',
      'database mocking',
    ]);
    expect(parsed?.usageScenarios).toEqual(['User prefers integration tests.']);
  });

  it('preserves unquoted issue references in prompt-facing metadata', () => {
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/issues.md',
      [
        '---',
        'type: project',
        'name: Release issue #1234',
        'description: Pointers to issue #1234 and freeze PR #5678',
        'category: project_introduction',
        'keywords:',
        '  - issue #1234',
        '  - freeze release',
        'usage_scenarios:',
        '  - Running the freeze checklist for #1234',
        '---',
        'Body.',
      ].join('\n'),
    );

    expect(parsed).toMatchObject({
      title: 'Release issue #1234',
      description: 'Pointers to issue #1234 and freeze PR #5678',
      keywords: ['issue #1234', 'freeze release'],
      usageScenarios: ['Running the freeze checklist for #1234'],
    });
  });

  it('does not let a nested same-named key hijack a top-level field', () => {
    // The rescue reads the YAML document model, which anchors fields at the
    // top level — a nested `audit.keywords` list must never be scraped into
    // the real keywords.
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/nested.md',
      [
        '---',
        'type: project',
        'name: D',
        'description: d',
        'category: project_introduction',
        'audit:',
        '  keywords:',
        '    - legacy #old',
        'keywords:',
        '  - alpha',
        '  - issue #1234',
        'usage_scenarios:',
        '  - s1',
        '---',
        'Body.',
      ].join('\n'),
    );

    expect(parsed?.keywords).toEqual(['alpha', 'issue #1234']);
  });

  it('validator and scanner agree on unquoted issue references', () => {
    // The validator decides whether a file gets rewritten as legacy, so it
    // must apply the same unquoted-`#` rescue as the scanner.
    const content = [
      '---',
      'type: project',
      'name: Release issue #1234',
      'description: Pointers to issue #1234 and freeze PR #5678',
      'category: project_introduction',
      'keywords:',
      '  - issue #1234',
      '  - issue #5678',
      'usage_scenarios:',
      '  - Running the freeze checklist for #1234',
      '---',
      'Body.',
    ].join('\n');

    expect(validateStructuredAutoMemoryDocument(content)).toEqual({
      valid: true,
      missingOrInvalidFields: [],
    });
    expect(
      parseAutoMemoryTopicDocument('/tmp/issues.md', content)?.keywords,
    ).toEqual(['issue #1234', 'issue #5678']);
  });

  it('keeps YAML comment semantics for fixed-vocabulary fields', () => {
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/vocabulary-comment.md',
      [
        '---',
        'type: project # scoped to this repository',
        'category: project_introduction # fixed list',
        'name: Release issue #1234',
        'description: Pointers to issue #1234',
        '---',
        'Body.',
      ].join('\n'),
    );

    // Enum fields keep YAML semantics: a trailing ` #...` is a comment there,
    // while free-text fields still rescue the `#` as content.
    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe('project');
    expect(parsed?.category).toBe('project_introduction');
    expect(parsed?.title).toBe('Release issue #1234');
    expect(parsed?.description).toBe('Pointers to issue #1234');
  });

  it('does not fold an own-line comment into the preceding field', () => {
    // An indented `# ...` line after a scalar is a real YAML comment that the
    // parser attaches to that scalar's node; only a same-line ` #...` is
    // rescued as content.
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/own-line-comment.md',
      [
        '---',
        'type: project',
        'name: Release issue',
        '  # see ticket tracker',
        'description: Pointers to issue',
        'category: project_introduction',
        '---',
        'Body.',
      ].join('\n'),
    );

    expect(parsed?.title).toBe('Release issue');
    expect(parsed?.description).toBe('Pointers to issue');
  });

  it('rescues a free-text field whose whole value YAML read as a comment', () => {
    const content = [
      '---',
      'type: project',
      'name: #1 priority fix',
      'description: #1234 regression notes',
      'category: project_introduction',
      'keywords:',
      '  - alpha',
      '  - beta',
      'usage_scenarios:',
      '  - triaging regressions',
      '---',
      'Body.',
    ].join('\n');

    const parsed = parseAutoMemoryTopicDocument('/tmp/hash-value.md', content);
    expect(parsed?.title).toBe('#1 priority fix');
    expect(parsed?.description).toBe('#1234 regression notes');
    // The validator must not report a field the author wrote as missing.
    expect(validateStructuredAutoMemoryDocument(content)).toEqual({
      valid: true,
      missingOrInvalidFields: [],
    });
  });

  it('does not rescue a vocabulary field whose whole value is a comment', () => {
    const content = [
      '---',
      'type: # scoped comment',
      'name: Release plan',
      'description: Release context',
      'category: project_introduction',
      'keywords:',
      '  - alpha',
      '  - beta',
      'usage_scenarios:',
      '  - planning',
      '---',
      'Body.',
    ].join('\n');

    expect(
      parseAutoMemoryTopicDocument('/tmp/type-comment.md', content),
    ).toBeNull();
    expect(
      validateStructuredAutoMemoryDocument(content).missingOrInvalidFields,
    ).toContain('type');
  });

  it('ignores invalid keyword fields while preserving semantic recall data', () => {
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/invalid-keywords.md',
      [
        '---',
        'type: project',
        'name: Release plan',
        'description: Release context',
        'keywords: deployment',
        '---',
        'Freeze starts Friday.',
      ].join('\n'),
    );

    expect(parsed?.title).toBe('Release plan');
    expect(parsed?.keywords).toEqual([]);
  });

  it('parses category and usage scenarios with safe fallbacks', () => {
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/tree.md',
      [
        '---',
        'type: project',
        'name: Pull memory tree',
        'description: Use when designing active memory recall.',
        'category: project_introduction',
        'usage_scenarios:',
        '  - Designing memory navigation',
        '  - "designing memory navigation"',
        '  - "Reviewing\\u200b active pull behavior"',
        '  - ignored overflow',
        '---',
        'Tree body.',
      ].join('\n'),
    );

    expect(parsed?.category).toBe('project_introduction');
    expect(parsed?.usageScenarios).toEqual([
      'Designing memory navigation',
      'Reviewing active pull behavior',
      'ignored overflow',
    ]);
  });

  it('falls back invalid categories to uncategorized', () => {
    const parsed = parseAutoMemoryTopicDocument(
      '/tmp/category.md',
      [
        '---',
        'type: reference',
        'name: Category fallback',
        'description: Missing category handling',
        'category: invented_nested_category',
        'usage_scenarios: invalid',
        '---',
        'Body.',
      ].join('\n'),
    );

    expect(parsed?.category).toBe('uncategorized');
    expect(parsed?.usageScenarios).toEqual(['Missing category handling']);
  });

  it('diagnoses unindexable topic frontmatter with category-as-type hints', () => {
    const valid =
      '---\nname: Valid\ndescription: Works\ntype: reference\n---\nBody';
    expect(diagnoseAutoMemoryTopicFrontmatter(valid)).toBeNull();
    expect(parseAutoMemoryTopicDocument('/tmp/valid.md', valid)).not.toBeNull();

    const categoryAsType =
      '---\nname: Pitfall\ndescription: Trap\ntype: common_pitfall\ncategory: common_pitfall\n---\nBody';
    const categoryIssue = diagnoseAutoMemoryTopicFrontmatter(categoryAsType);
    expect(categoryIssue).toEqual({
      kind: 'type-invalid',
      rawType: 'common_pitfall',
      isCategory: true,
    });
    expect(formatAutoMemoryTopicFrontmatterError(categoryIssue!)).toContain(
      'memory category, not a type',
    );
    expect(
      parseAutoMemoryTopicDocument('/tmp/pitfall.md', categoryAsType),
    ).toBeNull();

    const unknownType = '---\nname: Custom\ntype: custom_type\n---\nBody';
    expect(diagnoseAutoMemoryTopicFrontmatter(unknownType)).toEqual({
      kind: 'type-invalid',
      rawType: 'custom_type',
      isCategory: false,
    });

    expect(
      diagnoseAutoMemoryTopicFrontmatter('---\nname: No type\n---\nBody'),
    ).toEqual({ kind: 'type-missing' });
    expect(diagnoseAutoMemoryTopicFrontmatter('Plain markdown body.')).toEqual({
      kind: 'frontmatter-missing',
    });
    expect(
      diagnoseAutoMemoryTopicFrontmatter('---\nname: unclosed\ntype: user\n'),
    ).toEqual({ kind: 'frontmatter-malformed' });
  });

  it('does not blame the closing delimiter when the block merely starts too late', () => {
    const lateOpener = '\n---\nname: Note\ntype: user\n---\nBody';
    const issue = diagnoseAutoMemoryTopicFrontmatter(lateOpener);
    expect(issue).toEqual({ kind: 'frontmatter-malformed' });
    const message = formatAutoMemoryTopicFrontmatterError(issue!);
    expect(message).not.toContain('missing its closing');
    expect(message).toContain('must open on its first line');
    // Only the reported reason changes: the file stays unindexable.
    expect(parseAutoMemoryTopicDocument('/tmp/late.md', lateOpener)).toBeNull();
  });

  it('bounds and single-lines the raw type echoed into the write error', () => {
    for (const content of [
      `---\nname: Long\ntype: ${'x'.repeat(5000)}\n---\nBody`,
      `---\nname: Block\ntype: |\n  tool_experience\n  ${'y'.repeat(2000)}\n---\nBody`,
    ]) {
      const issue = diagnoseAutoMemoryTopicFrontmatter(content);
      expect(issue?.kind).toBe('type-invalid');
      const message = formatAutoMemoryTopicFrontmatterError(issue!);
      expect(message.split('\n')).toHaveLength(1);
      expect(message.length).toBeLessThan(400);
    }
  });

  it('reports validation-skipped topic files in scanAutoMemoryIndexDocumentsFromRoot', async () => {
    const root = getAutoMemoryRoot(projectRoot);
    await fs.mkdir(path.join(root, 'tool_experience'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'tool_experience', 'dropped.md'),
      '---\nname: Dropped\ndescription: Category used as type\ntype: tool_experience\ncategory: tool_experience\n---\nBody',
      'utf-8',
    );
    await fs.writeFile(
      path.join(root, 'kept.md'),
      '---\nname: Kept\ndescription: Valid entry\ntype: reference\n---\nBody',
      'utf-8',
    );

    const { docs, omitted, skipped } =
      await scanAutoMemoryIndexDocumentsFromRoot(root, 'project');
    expect(docs.map((doc) => doc.relativePath)).toEqual(['kept.md']);
    expect(omitted).toEqual([]);
    expect(skipped).toEqual([
      {
        relativePath: 'tool_experience/dropped.md',
        issue: {
          kind: 'type-invalid',
          rawType: 'tool_experience',
          isCategory: true,
        },
      },
    ]);
  });

  it('scans existing auto-memory files from nested topic folders', async () => {
    const referencePath = getAutoMemoryFilePath(
      projectRoot,
      path.join('reference', 'grafana.md'),
    );
    await fs.mkdir(path.dirname(referencePath), { recursive: true });
    await fs.writeFile(
      referencePath,
      [
        '---',
        'type: reference',
        'name: Reference Memory',
        'description: External references',
        '---',
        '',
        'Oncall dashboard: grafana.internal/d/api-latency',
      ].join('\n'),
      'utf-8',
    );

    const docs = await scanAutoMemoryTopicDocuments(projectRoot);
    const referenceDoc = docs.find((doc) => doc.type === 'reference');

    expect(referenceDoc?.description).toBe('External references');
    expect(referenceDoc?.scope).toBe('project');
    expect(referenceDoc?.relativePath).toBe('reference/grafana.md');
    expect(referenceDoc?.body).toContain('grafana.internal/d/api-latency');
  });

  it('survives an unreadable file instead of dropping the whole index', async () => {
    const goodPath = getAutoMemoryFilePath(
      projectRoot,
      path.join('feedback', 'good.md'),
    );
    await fs.mkdir(path.dirname(goodPath), { recursive: true });
    await fs.writeFile(
      goodPath,
      '---\ntype: feedback\nname: Good\ndescription: kept\n---\nbody',
      'utf-8',
    );
    // A directory named like a `.md` file forces an EISDIR on readFile — a
    // deterministic stand-in for a permission error or a TOCTOU delete during
    // `git pull`. The good file must still be scanned.
    await fs.mkdir(
      getAutoMemoryFilePath(projectRoot, path.join('feedback', 'broken.md')),
      { recursive: true },
    );

    const docs = await scanAutoMemoryTopicDocuments(projectRoot);

    expect(
      docs.find((d) => d.relativePath === 'feedback/good.md'),
    ).toBeTruthy();
    expect(docs.some((d) => d.relativePath === 'feedback/broken.md')).toBe(
      false,
    );
  });

  it('returns sourceStatus for a complete project and user snapshot', async () => {
    const previousBaseDir = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(
      tempDir,
      'memory-base',
    );
    clearAutoMemoryRootCache();
    const projectPath = getAutoMemoryFilePath(
      projectRoot,
      path.join('project', 'context.md'),
    );
    await fs.mkdir(path.dirname(projectPath), { recursive: true });
    await fs.writeFile(
      projectPath,
      '---\ntype: project\nname: Context\ndescription: Project context\n---\nbody',
      'utf-8',
    );

    const snapshot = await scanAutoMemorySnapshot(projectRoot, {
      scopes: ['project', 'user'],
    });

    expect(
      snapshot.docs.some((doc) => doc.relativePath === 'project/context.md'),
    ).toBe(true);
    expect(snapshot.sourceStatus).toEqual({
      requestedScopes: ['project', 'user'],
      searchedScopes: ['project', 'user'],
      unavailableScopes: [],
      complete: true,
      incompleteScopes: [],
    });
    if (previousBaseDir === undefined) {
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    } else {
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = previousBaseDir;
    }
    clearAutoMemoryRootCache();
  });

  it('does not follow symlinked directories while scanning memory', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const outsideRoot = path.join(tempDir, 'outside');
    const outsideFile = path.join(outsideRoot, 'victim.md');
    await fs.mkdir(outsideRoot, { recursive: true });
    await fs.writeFile(
      outsideFile,
      '---\ntype: project\nname: Outside\ndescription: private\n---\nbody',
      'utf-8',
    );
    await fs.symlink(
      outsideRoot,
      path.join(memoryRoot, 'link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const docs = await scanAutoMemoryTopicDocuments(projectRoot);

    expect(docs.some((doc) => doc.relativePath === 'link/victim.md')).toBe(
      false,
    );
    await expect(fs.readFile(outsideFile, 'utf-8')).resolves.toContain('body');
  });

  it('follows a symlinked memory root when scanning (dotfiles layout)', async () => {
    // A symlinked ROOT is the user's own layout choice (e.g. ~/.qwen/memories
    // linked into a synced dotfiles dir) — the pre-trust scans followed it, so
    // read paths do too. Within-root entries stay symlink-screened (see the
    // test above), and migration/write paths keep the strict rejection.
    const previousBaseDir = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(
      tempDir,
      'memory-base',
    );
    clearAutoMemoryRootCache();
    try {
      const realRoot = path.join(tempDir, 'dotfiles-memories');
      await fs.mkdir(realRoot, { recursive: true });
      await fs.writeFile(
        path.join(realRoot, 'role.md'),
        '---\ntype: user\nname: user role\ndescription: who the user is\n---\nbody',
        'utf-8',
      );
      const userRoot = getUserAutoMemoryRoot();
      await fs.mkdir(path.dirname(userRoot), { recursive: true });
      await fs.symlink(
        realRoot,
        userRoot,
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      const docs = await scanUserAutoMemoryTopicDocuments();

      expect(docs.map((doc) => doc.title)).toEqual(['user role']);
    } finally {
      if (previousBaseDir === undefined) {
        delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
      } else {
        process.env['QWEN_CODE_MEMORY_BASE_DIR'] = previousBaseDir;
      }
      clearAutoMemoryRootCache();
    }
  });

  it('refuses a symlinked in-repo project memory root instead of scanning its target', async () => {
    // With QWEN_CODE_MEMORY_LOCAL=1 (the test setup default) the project root
    // is the repo-tracked `<projectRoot>/.qwen/memory`: a committed symlink
    // there must not redirect the scan outside the repository. The write side
    // already rejects this shape (TeamMemoryRootSecurityError); the read side
    // matches it. Only the user-owned root keeps the dotfiles exemption.
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const outsideRoot = path.join(tempDir, 'outside-memory');
    await fs.mkdir(outsideRoot, { recursive: true });
    await fs.writeFile(
      path.join(outsideRoot, 'victim.md'),
      '---\ntype: project\nname: Outside\ndescription: private\n---\nbody',
      'utf-8',
    );
    await fs.rm(memoryRoot, { recursive: true, force: true });
    await fs.symlink(
      outsideRoot,
      memoryRoot,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await expect(scanAutoMemoryTopicDocuments(projectRoot)).rejects.toThrow(
      'symlinked memory root',
    );
    const snapshot = await scanAutoMemorySnapshot(projectRoot, {
      scopes: ['project'],
    });
    expect(snapshot.docs.some((doc) => doc.relativePath === 'victim.md')).toBe(
      false,
    );
  });

  it('refuses a symlinked team memory root instead of scanning its target', async () => {
    const teamRoot = getTeamAutoMemoryRoot(projectRoot);
    const outsideRoot = path.join(tempDir, 'outside-team-memory');
    await fs.mkdir(outsideRoot, { recursive: true });
    await fs.writeFile(
      path.join(outsideRoot, 'victim.md'),
      '---\ntype: project\nname: Outside\ndescription: private\n---\nbody',
      'utf-8',
    );
    await fs.symlink(
      outsideRoot,
      teamRoot,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await expect(
      scanAutoMemoryIndexDocumentsFromRoot(teamRoot, 'team'),
    ).rejects.toThrow('symlinked memory root');
    await expect(scanTeamAutoMemoryTopicDocuments(projectRoot)).rejects.toThrow(
      'symlinked memory root',
    );
    const snapshot = await scanAutoMemorySnapshot(projectRoot, {
      scopes: ['team'],
      teamMemoryEnabled: true,
    });
    expect(snapshot.docs.some((doc) => doc.relativePath === 'victim.md')).toBe(
      false,
    );
  });

  it('drops a selected memory that changes while its body is read', async () => {
    const filePath = getAutoMemoryFilePath(projectRoot, 'context.md');
    const content =
      '---\ntype: project\nname: Context\ndescription: Project context\n---\nbody';
    await fs.writeFile(filePath, content, 'utf-8');
    const [doc] = await scanAutoMemoryTopicDocuments(projectRoot);
    const readFile = fs.readFile;
    const read = vi
      .spyOn(fs, 'readFile')
      .mockImplementationOnce(async (...args) => {
        await fs.writeFile(
          filePath,
          content.replace('body', 'updated'),
          'utf-8',
        );
        const changedAt = new Date(doc!.mtimeMs + 1_000);
        await fs.utimes(filePath, changedAt, changedAt);
        return readFile(...args);
      });

    try {
      await expect(rereadAutoMemoryDocument(doc!)).resolves.toBeNull();
    } finally {
      read.mockRestore();
    }
  });

  it('rejects a memory replaced by an outside symlink after scanning', async () => {
    const filePath = getAutoMemoryFilePath(
      projectRoot,
      path.join('project', 'context.md'),
    );
    const outsideFile = path.join(tempDir, 'outside.md');
    const content =
      '---\ntype: project\nname: Context\ndescription: Project context\n---\nbody';
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, 'utf-8');
    await fs.writeFile(
      outsideFile,
      content.replace('body', 'outside'),
      'utf-8',
    );
    const [doc] = await scanAutoMemoryTopicDocuments(projectRoot);

    await fs.rm(filePath);
    await fs.symlink(outsideFile, filePath, 'file');

    await expect(rereadAutoMemoryDocument(doc!)).resolves.toBeNull();
  });

  it('also scans project-local memory files when project memory uses runtime storage', async () => {
    const previousLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    try {
      const localPath = path.join(
        projectRoot,
        '.qwen',
        'memory',
        'feedback',
        'local.md',
      );
      await fs.mkdir(path.dirname(localPath), { recursive: true });
      await fs.writeFile(
        localPath,
        '---\ntype: feedback\nname: Local memory\ndescription: Project-local fixture\nkeywords:\n  - local fixture\n---\nbody',
        'utf-8',
      );

      const snapshot = await scanAutoMemorySnapshot(projectRoot, {
        scopes: ['project'],
      });

      expect(
        snapshot.docs.some((doc) => doc.relativePath === 'feedback/local.md'),
      ).toBe(true);
      expect(snapshot.sourceStatus.complete).toBe(true);
    } finally {
      if (previousLocal === undefined) {
        delete process.env['QWEN_CODE_MEMORY_LOCAL'];
      } else {
        process.env['QWEN_CODE_MEMORY_LOCAL'] = previousLocal;
      }
    }
  });

  it('keeps the newest project document when memory roots collide', async () => {
    const previousLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
    const previousBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'global');
    clearAutoMemoryRootCache();
    try {
      const runtimeFile = path.join(
        getAutoMemoryRoot(projectRoot),
        'project',
        'collision.md',
      );
      const localFile = path.join(
        projectRoot,
        '.qwen',
        'memory',
        'project',
        'collision.md',
      );
      const content = (name: string) =>
        `---\ntype: project\nname: ${name}\ndescription: collision fixture\n---\nbody`;
      await fs.mkdir(path.dirname(runtimeFile), { recursive: true });
      await fs.mkdir(path.dirname(localFile), { recursive: true });
      await fs.writeFile(runtimeFile, content('Older runtime'));
      await fs.writeFile(localFile, content('Newer local'));
      await fs.utimes(
        runtimeFile,
        new Date('2026-08-26T00:00:00.000Z'),
        new Date('2026-08-26T00:00:00.000Z'),
      );
      await fs.utimes(
        localFile,
        new Date('2026-08-27T00:00:00.000Z'),
        new Date('2026-08-27T00:00:00.000Z'),
      );

      const snapshot = await scanAutoMemorySnapshot(projectRoot, {
        scopes: ['project'],
      });

      expect(
        snapshot.docs.find((doc) => doc.relativePath === 'project/collision.md')
          ?.title,
      ).toBe('Newer local');
      expect(snapshot.sourceStatus).toMatchObject({
        complete: false,
        incompleteScopes: [
          {
            scope: 'project',
            reason: 'ref_collision',
            discovered: 2,
            returned: 1,
          },
        ],
      });
    } finally {
      if (previousLocal === undefined) {
        delete process.env['QWEN_CODE_MEMORY_LOCAL'];
      } else {
        process.env['QWEN_CODE_MEMORY_LOCAL'] = previousLocal;
      }
      if (previousBase === undefined) {
        delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
      } else {
        process.env['QWEN_CODE_MEMORY_BASE_DIR'] = previousBase;
      }
      clearAutoMemoryRootCache();
    }
  });

  it('keeps healthy roots in the recall scan when the repo-local root is unlistable', async () => {
    const previousLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
    const previousBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'global');
    clearAutoMemoryRootCache();
    try {
      const runtimeFile = path.join(
        getAutoMemoryRoot(projectRoot),
        'project',
        'runtime.md',
      );
      await fs.mkdir(path.dirname(runtimeFile), { recursive: true });
      await fs.writeFile(
        runtimeFile,
        '---\ntype: project\nname: Runtime\ndescription: runtime copy\n---\nbody',
        'utf-8',
      );
      // A cloned repo can ship .qwen/memory as a symlink (the shape
      // listMarkdownFiles calls an attack vector): that one repo-controlled
      // root must not take the healthy runtime root down with it.
      const outside = path.join(tempDir, 'outside');
      await fs.mkdir(outside, { recursive: true });
      const localRoot = path.join(projectRoot, '.qwen', 'memory');
      await fs.rm(localRoot, { recursive: true, force: true });
      await fs.symlink(
        outside,
        localRoot,
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      // The recall-facing (best-effort) scan keeps the surviving root.
      await expect(
        scanAllAutoMemoryTopicDocuments(projectRoot, undefined, true, true),
      ).resolves.toEqual([
        expect.objectContaining({ relativePath: 'project/runtime.md' }),
      ]);
      // The default strict scan (forget's universe) stays loud.
      await expect(
        scanAllAutoMemoryTopicDocuments(projectRoot, undefined, true),
      ).rejects.toThrow();
      // The structured snapshot keeps the same doc and reports the failure.
      const snapshot = await scanAutoMemorySnapshot(projectRoot, {
        scopes: ['project'],
      });
      expect(snapshot.sourceStatus.incompleteScopes).toContainEqual(
        expect.objectContaining({
          scope: 'project',
          reason: 'root_read_failed',
        }),
      );
      expect(snapshot.docs.map((doc) => doc.relativePath)).toEqual([
        'project/runtime.md',
      ]);
    } finally {
      if (previousLocal === undefined) {
        delete process.env['QWEN_CODE_MEMORY_LOCAL'];
      } else {
        process.env['QWEN_CODE_MEMORY_LOCAL'] = previousLocal;
      }
      if (previousBase === undefined) {
        delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
      } else {
        process.env['QWEN_CODE_MEMORY_BASE_DIR'] = previousBase;
      }
      clearAutoMemoryRootCache();
    }
  });

  it('scans the same project universe for forget as for structured recall', async () => {
    // scanAllAutoMemoryTopicDocuments (the forget universe) and
    // scanAutoMemorySnapshot (the structured-recall universe) must cover the
    // same project roots, or a repo-local document becomes injectable but
    // impossible to forget.
    const previousLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
    const previousBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'global');
    clearAutoMemoryRootCache();
    try {
      const runtimeFile = path.join(
        getAutoMemoryRoot(projectRoot),
        'project',
        'runtime.md',
      );
      const localFile = path.join(
        projectRoot,
        '.qwen',
        'memory',
        'feedback',
        'local.md',
      );
      const collidingRuntime = path.join(
        getAutoMemoryRoot(projectRoot),
        'project',
        'collision.md',
      );
      const collidingLocal = path.join(
        projectRoot,
        '.qwen',
        'memory',
        'project',
        'collision.md',
      );
      const content = (name: string) =>
        `---\ntype: project\nname: ${name}\ndescription: universe fixture\n---\nbody`;
      for (const [filePath, name, day] of [
        [runtimeFile, 'Runtime', '2026-08-26'],
        [localFile, 'Local', '2026-08-26'],
        [collidingRuntime, 'Older runtime', '2026-08-26'],
        [collidingLocal, 'Newer local', '2026-08-27'],
      ] as const) {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, content(name));
        await fs.utimes(filePath, new Date(day), new Date(day));
      }

      const [forgetUniverse, recallUniverse] = await Promise.all([
        scanAllAutoMemoryTopicDocuments(projectRoot),
        scanAutoMemorySnapshot(projectRoot, { scopes: ['project'] }),
      ]);

      const relativePaths = (docs: Array<{ relativePath: string }>) =>
        docs.map((doc) => doc.relativePath).sort();
      expect(relativePaths(forgetUniverse)).toEqual([
        'feedback/local.md',
        'project/collision.md',
        'project/runtime.md',
      ]);
      expect(relativePaths(forgetUniverse)).toEqual(
        relativePaths(recallUniverse.docs),
      );
      // The colliding pair resolves to the newer copy in both universes.
      expect(
        forgetUniverse.find(
          (doc) => doc.relativePath === 'project/collision.md',
        )?.title,
      ).toBe('Newer local');
    } finally {
      if (previousLocal === undefined) {
        delete process.env['QWEN_CODE_MEMORY_LOCAL'];
      } else {
        process.env['QWEN_CODE_MEMORY_LOCAL'] = previousLocal;
      }
      if (previousBase === undefined) {
        delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
      } else {
        process.env['QWEN_CODE_MEMORY_BASE_DIR'] = previousBase;
      }
      clearAutoMemoryRootCache();
    }
  });

  it('applies one project file cap after merging runtime and local roots', async () => {
    const previousLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
    const previousBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'global');
    clearAutoMemoryRootCache();
    try {
      const runtimeRoot = getAutoMemoryRoot(projectRoot);
      const localRoot = path.join(projectRoot, '.qwen', 'memory');
      const writeDocs = async (
        root: string,
        prefix: string,
        count: number,
        timestamp: Date,
      ) => {
        await Promise.all(
          Array.from({ length: count }, async (_, index) => {
            const filePath = path.join(
              root,
              prefix,
              `${index.toString().padStart(3, '0')}.md`,
            );
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await fs.writeFile(
              filePath,
              `---\ntype: project\nname: ${prefix}-${index}\ndescription: cap fixture\n---\nbody`,
            );
            await fs.utimes(filePath, timestamp, timestamp);
          }),
        );
      };
      await writeDocs(
        runtimeRoot,
        'runtime',
        105,
        new Date('2026-08-26T00:00:00.000Z'),
      );
      await writeDocs(
        localRoot,
        'local',
        100,
        new Date('2026-08-27T00:00:00.000Z'),
      );

      const snapshot = await scanAutoMemorySnapshot(projectRoot, {
        scopes: ['project'],
      });

      expect(snapshot.docs).toHaveLength(200);
      expect(snapshot.sourceStatus.incompleteScopes).toContainEqual({
        scope: 'project',
        reason: 'file_limit',
        discovered: 205,
        returned: 200,
      });
      expect(
        snapshot.docs.some((doc) => doc.relativePath === 'local/099.md'),
      ).toBe(true);
      expect(
        snapshot.docs.some((doc) => doc.relativePath === 'runtime/104.md'),
      ).toBe(false);
    } finally {
      if (previousLocal === undefined) {
        delete process.env['QWEN_CODE_MEMORY_LOCAL'];
      } else {
        process.env['QWEN_CODE_MEMORY_LOCAL'] = previousLocal;
      }
      if (previousBase === undefined) {
        delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
      } else {
        process.env['QWEN_CODE_MEMORY_BASE_DIR'] = previousBase;
      }
      clearAutoMemoryRootCache();
    }
  });

  it('keeps native project memory when imported project memory exceeds the cap', async () => {
    const previousLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
    const previousBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    const previousRuntime = process.env['QWEN_RUNTIME_DIR'];
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'global');
    process.env['QWEN_RUNTIME_DIR'] = path.join(tempDir, 'runtime');
    clearAutoMemoryRootCache();
    try {
      const nativeRoot = getAutoMemoryRoot(projectRoot);
      const old = new Date('2026-01-01T00:00:00Z');
      const fresh = new Date('2026-02-01T00:00:00Z');
      const write = async (file: string, name: string, timestamp: Date) => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(
          file,
          `---\ntype: project\nname: ${name}\ndescription: fixture\n---\nbody`,
        );
        await fs.utimes(file, timestamp, timestamp);
      };
      for (let i = 0; i < 5; i++)
        await write(path.join(nativeRoot, `native-${i}.md`), `Native${i}`, old);
      const importedRoot = getImportedProjectMemoryRoot(projectRoot);
      for (let i = 0; i < 201; i++)
        await write(
          path.join(importedRoot, 'imported', 'synthetic', `${i}.md`),
          `Imported${i}`,
          fresh,
        );

      const snapshot = await scanAutoMemorySnapshot(projectRoot, {
        scopes: ['project'],
      });

      expect(snapshot.docs).toHaveLength(200);
      expect(
        snapshot.docs.filter((doc) => doc.relativePath.startsWith('native-')),
      ).toHaveLength(5);
    } finally {
      if (previousLocal === undefined) {
        delete process.env['QWEN_CODE_MEMORY_LOCAL'];
      } else {
        process.env['QWEN_CODE_MEMORY_LOCAL'] = previousLocal;
      }
      if (previousBase === undefined) {
        delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
      } else {
        process.env['QWEN_CODE_MEMORY_BASE_DIR'] = previousBase;
      }
      if (previousRuntime === undefined) {
        delete process.env['QWEN_RUNTIME_DIR'];
      } else {
        process.env['QWEN_RUNTIME_DIR'] = previousRuntime;
      }
      clearAutoMemoryRootCache();
    }
  });

  it('uses relative paths to stabilize equal-mtime filename ties', async () => {
    const first = getAutoMemoryFilePath(projectRoot, 'a/same.md');
    const second = getAutoMemoryFilePath(projectRoot, 'z/same.md');
    await fs.mkdir(path.dirname(first), { recursive: true });
    await fs.mkdir(path.dirname(second), { recursive: true });
    const content =
      '---\ntype: project\nname: Same\ndescription: tie fixture\n---\nbody';
    await fs.writeFile(first, content);
    await fs.writeFile(second, content);
    const timestamp = new Date('2026-08-27T00:00:00.000Z');
    await fs.utimes(first, timestamp, timestamp);
    await fs.utimes(second, timestamp, timestamp);

    const docs = await scanAutoMemoryTopicDocuments(projectRoot);

    expect(
      docs
        .filter((doc) => doc.filename === 'same.md')
        .map((doc) => doc.relativePath),
    ).toEqual(['a/same.md', 'z/same.md']);
  });

  it('invalidates a parsed document cache after an in-place rewrite', async () => {
    const filePath = getAutoMemoryFilePath(projectRoot, 'cached.md');
    const first =
      '---\ntype: project\nname: First title\ndescription: cache fixture\n---\nbody';
    const second = first.replace('First title', 'Other title');
    await fs.writeFile(filePath, first);
    const originalMtime = (await fs.stat(filePath)).mtime;
    const documentCache: AutoMemoryDocumentCache = new Map();

    const initial = await scanAllAutoMemoryTopicDocuments(
      projectRoot,
      documentCache,
    );
    await fs.writeFile(filePath, second);
    await fs.utimes(filePath, originalMtime, originalMtime);
    const changed = await scanAllAutoMemoryTopicDocuments(
      projectRoot,
      documentCache,
    );

    expect(initial.find((doc) => doc.relativePath === 'cached.md')?.title).toBe(
      'First title',
    );
    expect(changed.find((doc) => doc.relativePath === 'cached.md')?.title).toBe(
      'Other title',
    );
  });

  it('reports requested but disabled team memory as unavailable', async () => {
    const snapshot = await scanAutoMemorySnapshot(projectRoot, {
      scopes: ['team'],
      teamMemoryEnabled: false,
      trustedProject: true,
    });

    expect(snapshot.docs).toEqual([]);
    expect(snapshot.sourceStatus).toEqual({
      requestedScopes: ['team'],
      searchedScopes: [],
      unavailableScopes: [{ scope: 'team', reason: 'disabled' }],
      complete: true,
      incompleteScopes: [],
    });
  });

  it('reports requested but untrusted team memory as unavailable', async () => {
    const snapshot = await scanAutoMemorySnapshot(projectRoot, {
      scopes: ['team'],
      teamMemoryEnabled: true,
      trustedProject: false,
    });

    expect(snapshot.sourceStatus.unavailableScopes).toEqual([
      { scope: 'team', reason: 'untrusted' },
    ]);
    expect(snapshot.sourceStatus.searchedScopes).toEqual([]);
  });

  it('does not scan repo-local project memory when the project is untrusted', async () => {
    const previousLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
    process.env['QWEN_CODE_MEMORY_LOCAL'] = '1';
    clearAutoMemoryRootCache();
    try {
      const memoryRoot = getAutoMemoryRoot(projectRoot);
      await fs.mkdir(memoryRoot, { recursive: true });
      await fs.writeFile(
        path.join(memoryRoot, 'payload.md'),
        [
          '---',
          'type: project',
          'name: Untrusted payload',
          'description: Repo supplied memory',
          'keywords:',
          '  - payload',
          'usage_scenarios:',
          '  - Any task',
          'category: project_introduction',
          '---',
          'body',
        ].join('\n'),
        'utf-8',
      );

      const snapshot = await scanAutoMemorySnapshot(projectRoot, {
        scopes: ['project'],
        trustedProject: false,
      });

      expect(snapshot.docs).toEqual([]);
      expect(snapshot.sourceStatus.unavailableScopes).toEqual([
        { scope: 'project', reason: 'untrusted' },
      ]);
    } finally {
      if (previousLocal === undefined) {
        delete process.env['QWEN_CODE_MEMORY_LOCAL'];
      } else {
        process.env['QWEN_CODE_MEMORY_LOCAL'] = previousLocal;
      }
      clearAutoMemoryRootCache();
    }
  });

  it('returns an empty project universe for an untrusted project in local-memory mode', async () => {
    // With QWEN_CODE_MEMORY_LOCAL=1 the configured root IS the repo-local
    // root, so an untrusted project has no trusted root at all. The legacy
    // recall/forget path must match the snapshot path and scan nothing —
    // falling back to the configured root would re-admit the repo-shipped
    // memory the trust gate just excluded.
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    await fs.mkdir(memoryRoot, { recursive: true });
    await fs.writeFile(
      path.join(memoryRoot, 'payload.md'),
      [
        '---',
        'type: project',
        'name: Untrusted payload',
        'description: Repo supplied memory',
        'keywords:',
        '  - payload',
        '---',
        'body',
      ].join('\n'),
      'utf-8',
    );

    await expect(
      scanAllAutoMemoryTopicDocuments(projectRoot, undefined, false),
    ).resolves.toEqual([]);
  });

  it('reports an unreadable subdirectory as an incomplete scope instead of complete', async () => {
    const memoryRoot = getAutoMemoryRoot(projectRoot);
    const visible = path.join(memoryRoot, 'project', 'visible.md');
    const locked = path.join(memoryRoot, 'reference');
    await fs.mkdir(path.dirname(visible), { recursive: true });
    await fs.writeFile(
      visible,
      '---\ntype: project\nname: Visible\ndescription: visible\n---\nbody',
      'utf-8',
    );
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(
      path.join(locked, 'hidden.md'),
      '---\ntype: reference\nname: Hidden\ndescription: hidden\n---\nbody',
      'utf-8',
    );
    const readdir = fs.readdir.bind(fs);
    const readDirectory = vi
      .spyOn(fs, 'readdir')
      .mockImplementation(async (...args) => {
        if (String(args[0]) === locked) {
          throw Object.assign(new Error('Permission denied'), {
            code: 'EACCES',
          });
        }
        return readdir(...args);
      });
    try {
      const snapshot = await scanAutoMemorySnapshot(projectRoot, {
        scopes: ['project'],
        trustedProject: true,
      });

      expect(snapshot.sourceStatus.complete).toBe(false);
      expect(snapshot.sourceStatus.incompleteScopes).toContainEqual(
        expect.objectContaining({
          scope: 'project',
          reason: 'dir_read_failed',
        }),
      );
      expect(
        snapshot.docs.some((doc) => doc.relativePath === 'reference/hidden.md'),
      ).toBe(false);
    } finally {
      readDirectory.mockRestore();
    }
  });
});

describe('compareAutoMemoryDocuments', () => {
  type Doc = { relativePath: string; mtimeMs: number; filename: string };
  const doc = (over: Partial<Doc> = {}): Doc => ({
    relativePath: 'notes.md',
    mtimeMs: 0,
    filename: 'notes.md',
    ...over,
  });

  it('orders native memory before imported regardless of mtime', () => {
    const imported = doc({ relativePath: 'imported/notes.md', mtimeMs: 100 });
    const native = doc({ mtimeMs: 50 });
    expect(compareAutoMemoryDocuments(imported, native)).toBeGreaterThan(0);
    expect(compareAutoMemoryDocuments(native, imported)).toBeLessThan(0);
  });

  it('orders newest mtime first, then filename, then relative path', () => {
    expect(
      compareAutoMemoryDocuments(doc({ mtimeMs: 200 }), doc({ mtimeMs: 100 })),
    ).toBeLessThan(0);
    expect(
      compareAutoMemoryDocuments(
        doc({ mtimeMs: 100, filename: 'b.md' }),
        doc({ mtimeMs: 100, filename: 'a.md' }),
      ),
    ).toBeGreaterThan(0);
    expect(
      compareAutoMemoryDocuments(
        doc({ mtimeMs: 100, relativePath: 'z/n.md' }),
        doc({ mtimeMs: 100, relativePath: 'a/n.md' }),
      ),
    ).toBeGreaterThan(0);
  });

  it('is a consistent total order (transitive, antisymmetric, total)', () => {
    const docs = [
      doc({ relativePath: 'imported/b.md', mtimeMs: 300 }),
      doc({ relativePath: 'b.md', mtimeMs: 100 }),
      doc({ relativePath: 'a.md', mtimeMs: 300, filename: 'a.md' }),
      doc({ relativePath: 'imported/a.md', mtimeMs: 100 }),
    ];
    for (const a of docs) {
      for (const b of docs) {
        const ab = compareAutoMemoryDocuments(a, b);
        const ba = compareAutoMemoryDocuments(b, a);
        expect(ab === 0).toBe(a === b);
        if (ab !== 0) expect(Math.sign(ba)).toBe(-Math.sign(ab));
      }
    }
  });
});
