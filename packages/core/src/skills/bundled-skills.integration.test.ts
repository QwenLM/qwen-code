/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { MAX_SKILL_LISTING_CHARS } from '../core/environmentContext.js';
import {
  buildSkillLlmContent,
  renderAvailableSkillsBlock,
  searchSkillEntries,
  type AvailableSkillEntry,
} from '../tools/skill-utils.js';
import { parseSkillContent } from './skill-load.js';
import { SkillManager } from './skill-manager.js';
import { makeFakeConfig } from '../test-utils/config.js';

// Bundled skills are loaded from disk at runtime by SkillManager. A typo in
// frontmatter (missing `description`, malformed YAML, broken `---` delimiter,
// `allowedTools` written as a scalar instead of a list, ...) currently fails
// only when a user invokes the skill — `skill-manager.ts` swallows the parse
// error and emits a debug log, so CI stays green. This integration test parses
// every shipped SKILL.md against the real loader so any frontmatter regression
// fails CI immediately.

const bundledDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'bundled',
);

const projectDir = path.resolve(bundledDir, '../../../../../.qwen/skills');

const skillNames = fs
  .readdirSync(bundledDir, { withFileTypes: true })
  .filter(
    (d) =>
      d.isDirectory() &&
      fs.existsSync(path.join(bundledDir, d.name, 'SKILL.md')),
  )
  .map((d) => d.name);

describe('bundled SKILL.md files', () => {
  it('discovers at least one bundled skill', () => {
    expect(skillNames.length).toBeGreaterThan(0);
  });

  it.each(['browser-use', 'computer-use', 'new-app'])(
    'keeps retired %s documentation out of the bundled skill catalog',
    async (name) => {
      expect(skillNames).not.toContain(name);
      const manager = new SkillManager(makeFakeConfig());
      await expect(manager.loadSkill(name, 'bundled')).resolves.toBeNull();
    },
  );

  it.each(skillNames)('%s/SKILL.md parses with required fields', (name) => {
    const file = path.join(bundledDir, name, 'SKILL.md');
    const content = fs.readFileSync(file, 'utf8');
    const cfg = parseSkillContent(content, file);

    expect(cfg.name).toBe(name);
    expect(cfg.description).toBeTruthy();
    expect(cfg.body.length).toBeGreaterThan(0);
    if (cfg.allowedTools !== undefined) {
      expect(Array.isArray(cfg.allowedTools)).toBe(true);
    }
  });

  it.each([
    ['a relative QWEN_HOME', 'profile with spaces $&'],
    ['the default home', undefined],
  ])('gives qc-helper the user settings path for %s', async (_, qwenHome) => {
    vi.stubEnv('QWEN_HOME', qwenHome);
    try {
      const config = makeFakeConfig();
      const manager = new SkillManager(config);
      const skill = await manager.loadSkill('qc-helper', 'bundled');
      expect(skill).not.toBeNull();
      vi.stubEnv('QWEN_HOME', path.resolve('another profile'));
      const content = buildSkillLlmContent(
        path.dirname(skill!.filePath),
        skill!.body,
        skill!,
        config,
      );
      const userSettings = path.join(
        qwenHome === undefined
          ? path.join(os.homedir(), '.qwen')
          : path.resolve(qwenHome),
        'settings.json',
      );

      expect(content).toContain(JSON.stringify(userSettings));
      expect(content).not.toContain('{{userSettingsPath}}');
      expect(content).not.toContain('~/.qwen/settings.json');
      expect(content).toContain('`.qwen/settings.json`');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  function readCatalog(
    dir: string,
    level: 'bundled' | 'project',
    manager?: SkillManager,
  ) {
    const catalog: AvailableSkillEntry[] = [];
    for (const name of fs.readdirSync(dir)) {
      if (level === 'project' && /^(auto|learned)-skill-/.test(name)) {
        continue;
      }
      const file = path.join(dir, name, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      const cfg = parseSkillContent(fs.readFileSync(file, 'utf8'), file);
      if (cfg.disableModelInvocation) continue;
      if (manager && !manager.isSkillActive({ ...cfg, level })) continue;
      catalog.push({
        name: cfg.name,
        description: cfg.description,
        whenToUse: cfg.whenToUse,
        level,
      });
    }
    return catalog;
  }

  it('excludes only reserved generated prefixes from the project budget', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-budget-'));
    const keep = ['auto-skillset-keep', 'x-auto-skill-keep'];
    const names = ['auto-skill-tmp', 'learned-skill-tmp', ...keep];
    try {
      for (const name of names) {
        fs.mkdirSync(path.join(dir, name));
        fs.writeFileSync(
          path.join(dir, name, 'SKILL.md'),
          `---\nname: ${name}\ndescription: Test skill\n---\nTest body.\n`,
        );
      }
      expect(
        readCatalog(dir, 'project')
          .map((s) => s.name)
          .sort(),
      ).toEqual(keep);
      expect(
        readCatalog(dir, 'bundled')
          .map((s) => s.name)
          .sort(),
      ).toEqual(names.sort());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Measure before runtime trimming: bundled and single-line descriptions
  // survive it verbatim. Shorten frontmatter before raising either budget.
  it('fits both model-invocable catalogs in the startup listing', () => {
    const manager = new SkillManager(makeFakeConfig());
    const entries: AvailableSkillEntry[] = [];
    for (const [level, dir, budget] of [
      ['bundled', bundledDir, 2_900],
      ['project', projectDir, 4_440],
    ] as const) {
      const catalog = readCatalog(dir, level, manager);
      expect(catalog.length).toBeGreaterThan(0);
      expect
        .soft(renderAvailableSkillsBlock(catalog).length)
        .toBeLessThanOrEqual(budget);
      entries.push(...catalog);
    }
    expect(renderAvailableSkillsBlock(entries).length).toBeLessThanOrEqual(
      MAX_SKILL_LISTING_CHARS,
    );
  });

  it.each([
    ['verify-pr', '深度验证这个 PR'],
    ['verify-pr', '发布报告'],
    ['verify-pr', '重新验证 PR'],
    ['codegraph', 'hotspots'],
    ['codegraph', 'module coupling'],
    ['codegraph', 'class diagrams'],
  ])('keeps %s searchable by %s', (name, query) => {
    const file = path.join(projectDir, name, 'SKILL.md');
    const skill = parseSkillContent(fs.readFileSync(file, 'utf8'), file);
    expect(skill.disableModelInvocation).not.toBe(true);
    expect(searchSkillEntries([skill], query).matched).toContainEqual(
      expect.objectContaining({ name }),
    );
  });

  it('ships dataviz validator and references with the bundled skill', () => {
    const datavizDir = path.join(bundledDir, 'dataviz');

    expect(fs.existsSync(path.join(datavizDir, 'SKILL.md'))).toBe(true);
    expect(
      fs.existsSync(path.join(datavizDir, 'scripts', 'validate_palette.js')),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(datavizDir, 'references', 'palette.md')),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(datavizDir, 'references', 'choosing-a-form.md')),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(datavizDir, 'references', 'anti-patterns.md')),
    ).toBe(true);
  });

  it('ships the review verdict-gated reference files with the bundled skill', () => {
    const reviewDir = path.join(bundledDir, 'review');

    expect(fs.existsSync(path.join(reviewDir, 'SKILL.md'))).toBe(true);
    for (const name of ['posting.md', 'persistence.md', 'aone.md']) {
      expect(fs.existsSync(path.join(reviewDir, 'references', name))).toBe(
        true,
      );
    }
  });
});
