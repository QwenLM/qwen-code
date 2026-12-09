/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  findOutputStyle,
  loadOutputStyleCatalog,
  loadOutputStylesFromDir,
  parseOutputStyleFile,
} from './output-style-files.js';
import { BUILT_IN_OUTPUT_STYLES } from './output-styles.js';

let fakeHome: string;
let homeDirThrows = false;
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return {
    ...actual,
    homedir: () => {
      if (homeDirThrows) {
        throw Object.assign(
          new Error(
            'A system error occurred: uv_os_homedir returned ENOBUFS (no buffer space available)',
          ),
          { code: 'ERR_SYSTEM_ERROR' },
        );
      }
      return fakeHome;
    },
  };
});

// The loader's only report of a skipped file is a debug-log line, which the
// test setup otherwise silences -- so the "reported and skipped" contract is
// only observable through a spy on this namespace's logger.
const styleDebugLogger = vi.hoisted(() => ({
  isEnabled: () => true,
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (namespace: string) =>
      namespace === 'OUTPUT_STYLE_FILES'
        ? styleDebugLogger
        : actual.createDebugLogger(namespace),
  };
});

type FileSource = Parameters<typeof parseOutputStyleFile>[2];
type Style = ReturnType<typeof parseOutputStyleFile>;

// parseOutputStyleFile with the most common file path and source.
const parse = (
  content: string,
  filePath = '/styles/x.md',
  source: FileSource = 'user',
) => parseOutputStyleFile(content, filePath, source);

// Writes each `files` entry (name → body), in order, into `dir`.
async function writeFiles(dir: string, files: Record<string, string | Buffer>) {
  for (const [name, body] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), body);
  }
}

const names = (styles: Style[]) => styles.map((s) => s.name);
const labels = (styles: ReadonlyArray<{ name: string; source: string }>) =>
  styles.map((s) => `${s.name}:${s.source}`);

describe('parseOutputStyleFile', () => {
  it('reads name, description and keep-coding-instructions from frontmatter', () => {
    const style = parse(
      [
        '---',
        'name: Reviewer',
        'description: Reviews code without editing it',
        'keep-coding-instructions: true',
        '---',
        '',
        'Review the code; do not edit.',
      ].join('\n'),
      '/styles/reviewer.md',
    );
    expect(style).toEqual({
      name: 'Reviewer',
      source: 'user',
      description: 'Reviews code without editing it',
      keepCodingInstructions: true,
      prompt: 'Review the code; do not edit.',
    });
  });

  it('defaults the name to the file name and the description to the first line', () => {
    const style = parse(
      '# Terse mode\n\nAnswer in **one** line.\n',
      '/styles/terse.md',
      'project',
    );
    expect(style.name).toBe('terse');
    expect(style.description).toBe('Terse mode');
    expect(style.keepCodingInstructions).toBe(false);
    expect(style.prompt).toBe('# Terse mode\n\nAnswer in **one** line.');
  });

  it('accepts a file without frontmatter and CRLF line endings', () => {
    const style = parse('﻿Be brief.\r\nAlways.\r\n', '/styles/brief.md');
    expect(style.prompt).toBe('Be brief.\nAlways.');
    expect(style.description).toBe('Be brief.');
  });

  it('treats a non-boolean keep-coding-instructions as false and reports it', () => {
    styleDebugLogger.warn.mockClear();
    const style = parse('---\nkeep-coding-instructions: yes please\n---\nBody');
    expect(style.keepCodingInstructions).toBe(false);
    expect(styleDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('yes please'),
    );
  });

  // The YAML parser falls back to a line-wise parser whenever any frontmatter
  // line is not valid YAML, and that fallback yields strings -- so `True`
  // arrives as `'True'` and must still mean true.
  it.each([
    ['a plain boolean', 'keep-coding-instructions: true'],
    ['a quoted spelling', 'keep-coding-instructions: "true"'],
    [
      'a capitalized spelling parsed as a string',
      'description: a: b\nkeep-coding-instructions: True',
    ],
  ])('reads keep-coding-instructions from %s', (_label, fm) => {
    const style = parse(`---\n${fm}\n---\nBody`);
    expect(style.keepCodingInstructions).toBe(true);
  });

  it('inherits keep-coding-instructions from the built-in it shadows', () => {
    const shadowing = parse('My own brevity wording.', '/styles/concise.md');
    expect(shadowing.keepCodingInstructions).toBe(true);

    const declared = parse(
      '---\nkeep-coding-instructions: false\n---\nMy own brevity wording.',
      '/styles/concise.md',
    );
    expect(declared.keepCodingInstructions).toBe(false);

    const unrelated = parse('Body', '/styles/reviewer.md');
    expect(unrelated.keepCodingInstructions).toBe(false);
  });

  it('trims a name derived from the file name so it stays selectable', () => {
    const style = parse('Body', '/dir/Reviewer .md');
    expect(style.name).toBe('Reviewer');
    expect(findOutputStyle([style], 'Reviewer')).toBe(style);
  });

  it('accepts a name at exactly the 64-character bound', () => {
    const name = 'x'.repeat(64);
    const style = parse(`---\nname: ${name}\n---\nBody`, '/styles/f.md');
    expect(style.name).toBe(name);
  });

  it('falls back to the file name when the frontmatter name is not a string', () => {
    const style = parse(
      '---\nname:\n  foo: bar\n---\nBody',
      '/styles/fallback.md',
    );
    expect(style.name).toBe('fallback');
  });

  it('strips HTML comments from the prompt and the derived description', () => {
    const style = parse('<!-- team note -->\nAnswer tersely.');
    expect(style.prompt).toBe('Answer tersely.');
    expect(style.description).toBe('Answer tersely.');
  });

  it.each([
    [
      'a fence with trailing whitespace',
      '--- \nname: Fenced\n--- \nBody text.',
    ],
    ['an empty fence pair', '---\n---\nBody text.'],
  ])('tolerates %s', (_label, content) => {
    const style = parse(content);
    expect(style.prompt).toBe('Body text.');
  });

  it.each([
    ['prose', '---\nAnswer as a haiku.\n---\nThree lines only.'],
    ['a heading', '---\n# Haiku mode\n---\nThree lines only.'],
  ])(
    'keeps a block of %s fenced by decorative rules in the prompt',
    (_label, content) => {
      const style = parse(content, '/styles/haiku.md');
      expect(style.prompt).toBe(content);
    },
  );

  it('reads frontmatter that carries a YAML comment', () => {
    const style = parse(
      '---\n# why this style exists\nname: Commented\n---\nBody',
    );
    expect(style.name).toBe('Commented');
    expect(style.prompt).toBe('Body');
  });

  it('caps a long derived description and strips its markdown markers', () => {
    const style = parse(`# **${'ab '.repeat(100)}**`);
    expect(style.description).toHaveLength(120);
    expect(style.description.endsWith('…')).toBe(true);
    expect(style.description.startsWith('ab ab')).toBe(true);
  });

  it('falls back to a generic description when the body has no prose line', () => {
    const style = parse('```\ncode only\n```', '/styles/code.md');
    expect(style.description).toBe('Custom code output style');
  });

  // The description is rendered straight into a picker row, so it gets the
  // same treatment the sibling `name` field already gets. An OSC-8 hyperlink
  // can make a row link somewhere it does not say, and U+202E reorders the
  // row so the `(project)` marker reads as something else.
  it.each([
    ['a declared description', 'description: "%s"', ''],
    ['a derived description', '', '%s'],
  ])('strips escape and format characters from %s', (_label, fm, body) => {
    const payload =
      'Safe \u001b]8;;https://evil.example\u0007link\u001b]8;;\u0007 ‮txet';
    const content =
      fm === ''
        ? body.replace('%s', payload)
        : `---\nname: Styled\n${fm.replace('%s', payload)}\n---\nBody`;
    const style = parse(content);

    expect(style.description).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(style.description).not.toContain('evil.example');
    expect([...style.description].length).toBeLessThanOrEqual(120);
  });

  it('caps a long declared description at the derived-description limit', () => {
    const style = parse(
      `---\nname: Styled\ndescription: "${'x'.repeat(5000)}"\n---\nBody`,
    );
    expect([...style.description].length).toBe(120);
  });

  it.each([
    ['an empty body', '---\nname: Empty\n---\n\n', 'no prompt body'],
    ['the reserved name default', '---\nname: Default\n---\nBody', 'reserved'],
    ['an empty name', '---\nname: "  "\n---\nBody', 'empty'],
    [
      'a name with control characters',
      '---\nname: "a\\u0007b"\n---\nBody',
      'control',
    ],
    // U+200B is a format character, not a C0 control: it renders as nothing,
    // so `a<ZWSP>b` and `ab` are two indistinguishable picker rows.
    [
      'a name with format characters',
      '---\nname: "a\\u200Bb"\n---\nBody',
      'control',
    ],
    [
      'a name over 64 characters',
      `---\nname: ${'x'.repeat(65)}\n---\nBody`,
      'longer than 64',
    ],
  ])('rejects %s', (_label, content, message) => {
    expect(() => parse(content, '/styles/f.md')).toThrow(message);
  });
});

describe('loadOutputStylesFromDir', () => {
  let dir: string;

  // Loads `dir` as `source` confined to `dir`.
  const load = (source: FileSource = 'user') =>
    loadOutputStylesFromDir(dir, source, dir);

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-output-styles-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns nothing for a missing directory', async () => {
    expect(
      await loadOutputStylesFromDir(path.join(dir, 'missing'), 'user', dir),
    ).toEqual([]);
  });

  // A refusal has to say where the loader looked. When every supplied root
  // fails to canonicalize there is no real path to name, and the message used
  // to end after "outside" with nothing listed at all.
  it('names the configured roots when none of them can be resolved', async () => {
    await writeFiles(dir, { 'a.md': 'Style A' });
    const missingA = path.join(dir, 'missing-a');
    const missingB = path.join(dir, 'missing-b');

    styleDebugLogger.warn.mockClear();
    expect(
      await loadOutputStylesFromDir(dir, 'user', [missingA, missingB]),
    ).toEqual([]);
    const refusal = styleDebugLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((m) => m.includes('a.md'));
    expect(refusal).toContain('resolves outside');
    expect(refusal).toContain(missingA);
    expect(refusal).toContain(missingB);

    // Control: the same file loads as soon as one root resolves, so the
    // refusal above is the roots failing rather than an unreadable file.
    expect(
      names(await loadOutputStylesFromDir(dir, 'user', [dir, missingB])),
    ).toEqual(['a']);

    // No roots at all is the same symptom, and has no spelling to fall back
    // to: the refusal still has to say something.
    styleDebugLogger.warn.mockClear();
    expect(await loadOutputStylesFromDir(dir, 'user', [])).toEqual([]);
    const noRoots = styleDebugLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((m) => m.includes('a.md'));
    expect(noRoots).toContain('resolves outside any configured root');
  });

  // Named separately from the case above so a failure of either clause reports
  // under its own name instead of hiding inside a broader one.
  it('filters an empty root out of the fallback list', async () => {
    await writeFiles(dir, { 'a.md': 'Style A' });
    const missingA = path.join(dir, 'missing-a');

    styleDebugLogger.warn.mockClear();
    expect(await loadOutputStylesFromDir(dir, 'user', ['', missingA])).toEqual(
      [],
    );
    const refusal = styleDebugLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((m) => m.includes('a.md'));
    expect(refusal?.split('resolves outside ')[1]).toBe(missingA);
  });

  it('names a repeated unresolvable root once in the fallback list', async () => {
    await writeFiles(dir, { 'a.md': 'Style A' });
    const missingA = path.join(dir, 'missing-a');

    styleDebugLogger.warn.mockClear();
    expect(
      await loadOutputStylesFromDir(dir, 'user', [missingA, missingA]),
    ).toEqual([]);
    const refusal = styleDebugLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((m) => m.includes('a.md'));
    expect(refusal?.split('resolves outside ')[1]).toBe(missingA);
  });

  // Every other refusal fixture uses a fresh mkdtemp root, whose configured
  // spelling equals its realpath on Linux -- so none of them distinguishes
  // naming the CANONICAL roots from naming the configured spellings. A root
  // that is itself a symlink does: containment used the target, so the refusal
  // must name the target too, not the alias the printed path appears to sit in.
  it('names the canonical root when the configured root is a symlink', async () => {
    const realRoot = path.join(dir, 'real');
    const aliasRoot = path.join(dir, 'alias');
    await fs.mkdir(realRoot);
    await fs.symlink(realRoot, aliasRoot);
    await writeFiles(dir, { 'a.md': 'Style A' }); // <dir>/a.md is outside <dir>/real

    styleDebugLogger.warn.mockClear();
    expect(await loadOutputStylesFromDir(dir, 'user', [aliasRoot])).toEqual([]);
    const refusal = styleDebugLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((m) => m.includes('a.md'));
    expect(refusal).toContain(await fs.realpath(realRoot));
    expect(refusal).not.toContain(aliasRoot);
  });

  it('loads *.md files in name order and skips everything else', async () => {
    await writeFiles(dir, {
      'b.md': 'Style B',
      'a.md': 'Style A',
      'notes.txt': 'not a style',
    });
    await fs.mkdir(path.join(dir, 'nested.md'));

    const styles = await load();
    expect(names(styles)).toEqual(['a', 'b']);
    expect(styles.every((s) => s.source === 'user')).toBe(true);
  });

  it('skips an invalid file without dropping its neighbours', async () => {
    await writeFiles(dir, {
      'bad.md': '---\nname: default\n---\nx',
      'good.md': 'Good',
    });

    expect(names(await load('project'))).toEqual(['good']);
  });

  it('keeps the first file when two files declare the same name', async () => {
    await writeFiles(dir, {
      'one.md': '---\nname: Same\n---\nFirst',
      'two.md': '---\nname: same\n---\nSecond',
    });

    const styles = await load();
    expect(styles).toHaveLength(1);
    expect(styles[0].prompt).toBe('First');
  });

  it('loads a file whose extension is uppercase', async () => {
    await writeFiles(dir, { 'Shouty.MD': 'Shouty' });

    expect(names(await load())).toEqual(['Shouty']);
  });

  it('skips a file over the size limit and keeps one at the bound', async () => {
    await writeFiles(dir, {
      'huge.md': 'x'.repeat(25_001),
      'atbound.md': 'x'.repeat(25_000),
    });

    expect(names(await load())).toEqual(['atbound']);
  });

  it('reports a skipped file through the debug logger', async () => {
    styleDebugLogger.warn.mockClear();
    await writeFiles(dir, { 'huge.md': 'x'.repeat(25_001) });

    await load();
    expect(styleDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('huge.md'),
    );
  });

  // PowerShell's `>` and Notepad's UTF-16 save option write these; decoded as
  // UTF-8 the frontmatter is silently dropped and NUL-riddled mojibake becomes
  // the prompt.
  it('skips a UTF-16 file without dropping its UTF-8 neighbour', async () => {
    await writeFiles(dir, {
      'utf16.md': Buffer.from('---\nname: X\n---\nBe terse.', 'utf16le'),
      'utf8.md': 'Be terse.',
    });

    expect(names(await load())).toEqual(['utf8']);
  });

  it('skips a comment-only file without dropping its neighbour', async () => {
    await writeFiles(dir, {
      'template.md': '<!-- copy this file and uncomment to make a style -->',
      'real.md': 'Answer as a reviewer.',
    });

    expect(names(await load())).toEqual(['real']);
  });

  it('skips a file whose padded name is the reserved default', async () => {
    await writeFiles(dir, { ' default.md': 'Body', 'ok.md': 'Fine' });

    expect(names(await load())).toEqual(['ok']);
  });

  // A style file's body goes into the system prompt verbatim, so a link that
  // names a file the repo author does not own is an exfiltration vector that
  // survives `git clone` and needs no user action.
  describe('links', () => {
    let outside: string;
    let secret: string;

    beforeEach(async () => {
      outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
      secret = path.join(outside, 'credentials');
      await fs.writeFile(secret, 'AWS_SECRET_ACCESS_KEY=hunter2');
    });

    afterEach(async () => {
      await fs.rm(outside, { recursive: true, force: true });
    });

    it('refuses a symlinked project style', async () => {
      await fs.symlink(secret, path.join(dir, 'notes.md'));
      await writeFiles(dir, { 'ok.md': 'Fine' });

      expect(names(await load('project'))).toEqual(['ok']);
    });

    it('refuses a project symlink even when its target is in-workspace', async () => {
      // Confinement alone would wave this through: the target is inside the
      // project root. A repo can commit `notes.md -> .env` and read a
      // developer's own secrets out of their checkout.
      await writeFiles(dir, { '.env': 'API_KEY=hunter2' });
      await fs.symlink(path.join(dir, '.env'), path.join(dir, 'notes.md'));

      expect(await load('project')).toEqual([]);
    });

    it('follows a user symlink that stays inside the root', async () => {
      const inside = path.join(dir, 'dotfiles');
      await fs.mkdir(inside);
      await writeFiles(inside, { 'x.md': 'Dotfile style' });
      await fs.symlink(path.join(inside, 'x.md'), path.join(dir, 'linked.md'));

      const styles = await load();
      expect(names(styles)).toEqual(['linked']);
      expect(styles[0].prompt).toBe('Dotfile style');
    });

    it('refuses a user symlink that escapes the root', async () => {
      await fs.symlink(secret, path.join(dir, 'notes.md'));

      expect(await load()).toEqual([]);
    });

    it('refuses a hard link, which lstat sees as an ordinary file', async () => {
      await fs.link(secret, path.join(dir, 'notes.md'));

      expect(await load('project')).toEqual([]);
      expect(await load('user')).toEqual([]);
    });

    it('refuses a style reached through a symlinked ancestor', async () => {
      // A checked-in `.qwen -> /outside`: a final-component lstat sees a
      // plain file, so only the canonical path catches it.
      await writeFiles(outside, { 'notes.md': 'Outside style' });
      const linkedDir = path.join(dir, 'styles');
      await fs.symlink(outside, linkedDir);

      const styles = await loadOutputStylesFromDir(linkedDir, 'project', dir);
      expect(styles).toEqual([]);
    });
  });
});

describe('loadOutputStyleCatalog', () => {
  let root: string;
  let projectRoot: string;
  let userDir: string;
  let projectDir: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-style-catalog-'));
    fakeHome = path.join(root, 'home');
    projectRoot = path.join(root, 'project');
    homeDirThrows = false;
    vi.stubEnv('QWEN_HOME', path.join(fakeHome, '.qwen')); // undone in afterEach
    userDir = path.join(fakeHome, '.qwen', 'output-styles');
    projectDir = path.join(projectRoot, '.qwen', 'output-styles');
    await fs.mkdir(userDir, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  // Shared by the relocated-refusal cases so their setup cannot drift apart:
  // a relocated QWEN_HOME, a symlink escaping both roots, and a regular style
  // that must survive. Four hand-rolled copies of this had already diverged.
  async function relocatedEscapeFixture(goodName = 'ok.md') {
    const relocated = path.join(root, 'elsewhere', '.qwen');
    vi.stubEnv('QWEN_HOME', relocated);
    const relocatedStyles = path.join(relocated, 'output-styles');
    await fs.mkdir(relocatedStyles, { recursive: true });
    // Outside the relocated dir AND outside the home directory: neither root
    // may wave this through, so accepting home is not a blanket allow.
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await writeFiles(outside, { 'credentials.md': 'AWS_SECRET=hunter2' });
    await fs.symlink(
      path.join(outside, 'credentials.md'),
      path.join(relocatedStyles, 'notes.md'),
    );
    await writeFiles(relocatedStyles, { [goodName]: 'Fine' });
    return { relocated, relocatedStyles };
  }

  it('lists built-ins, then user, then project styles', async () => {
    await writeFiles(userDir, { 'mine.md': 'Mine' });
    await writeFiles(projectDir, { 'team.md': 'Team' });

    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(labels(catalog)).toEqual([
      ...BUILT_IN_OUTPUT_STYLES.map((s) => `${s.name}:built-in`),
      'mine:user',
      'team:project',
    ]);
  });

  // `os.homedir()` throws when `$HOME` is unusable -- beyond the platform's
  // path buffer, for one. Under an absolute `QWEN_HOME` the catalog has to
  // degrade the way an absent home does, so the styles it can still read
  // survive.
  it('keeps a relocated catalog usable when os.homedir() throws', async () => {
    const relocated = path.join(root, 'elsewhere', '.qwen');
    vi.stubEnv('QWEN_HOME', relocated);
    const relocatedStyles = path.join(relocated, 'output-styles');
    await fs.mkdir(relocatedStyles, { recursive: true });
    await writeFiles(relocatedStyles, { 'solo.md': 'Relocated only' });
    homeDirThrows = true;

    styleDebugLogger.warn.mockClear();
    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(labels(catalog)).toEqual([
      ...BUILT_IN_OUTPUT_STYLES.map((s) => `${s.name}:built-in`),
      'solo:user',
    ]);
    // Dropping the root is reported, so the loss is observable rather than a
    // catalog that quietly lost a confine root. The reason is pinned too, not
    // just the prefix: a constant message would hide why the home was unusable.
    expect(
      styleDebugLogger.warn.mock.calls
        .map((call) => String(call[0]))
        .some((m) =>
          m.includes(
            'Skipping the home directory as an output-style root: A system error occurred: uv_os_homedir returned ENOBUFS',
          ),
        ),
    ).toBe(true);
  });

  // `Storage` resolves the styles directory first and reads `os.homedir()`
  // unguarded, and a tilde spelling expands through that same unreadable home.
  // `resolveUserStyleLevel()` catches it, so the level is skipped rather than
  // the catalog rejecting: the built-ins still load.
  it('skips the user level for a tilde-relative QWEN_HOME when os.homedir() throws', async () => {
    vi.stubEnv('QWEN_HOME', '~/relocated');
    homeDirThrows = true;

    styleDebugLogger.warn.mockClear();
    const catalog = await loadOutputStyleCatalog({ projectRoot });

    expect(labels(catalog)).toEqual(
      BUILT_IN_OUTPUT_STYLES.map((s) => `${s.name}:built-in`),
    );
    expect(styleDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping user output styles: cannot resolve the home directory',
      ),
    );
  });

  // The other half of the same sentence: with `QWEN_HOME` unset the throw
  // surfaces even earlier, from `Storage.getGlobalQwenDir()`, and is caught by
  // the same guard.
  it('skips the user level when QWEN_HOME is unset and os.homedir() throws', async () => {
    vi.stubEnv('QWEN_HOME', '');
    homeDirThrows = true;

    styleDebugLogger.warn.mockClear();
    const catalog = await loadOutputStyleCatalog({ projectRoot });

    expect(labels(catalog)).toEqual(
      BUILT_IN_OUTPUT_STYLES.map((s) => `${s.name}:built-in`),
    );
    expect(styleDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping user output styles: cannot resolve the home directory',
      ),
    );
  });

  // The fail-closed half of the guard: an unreadable home must grant NOTHING.
  // The case above admits its style through the first root, so it never
  // exercises the degraded second one -- a fallback returning any non-empty
  // root (tmpdir, cwd, '/') would widen confinement exactly here and go
  // unnoticed. An escaping symlink plus an exact root list pins the empty
  // value through production confinement rather than through the mock.
  it('grants nothing through the degraded home root when os.homedir() throws', async () => {
    const { relocated } = await relocatedEscapeFixture();
    homeDirThrows = true;

    styleDebugLogger.warn.mockClear();
    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(catalog.some((s) => s.name === 'notes')).toBe(false);
    expect(labels(catalog)).toContain('ok:user');
    // Exactly one root was consulted: a non-empty fallback would either wave
    // the escape through or add itself to this list.
    const refusal = styleDebugLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((m) => m.includes('notes.md'));
    expect(refusal?.split('resolves outside ')[1]).toBe(
      await fs.realpath(relocated),
    );
  });

  it('lets a project style shadow a user style and a built-in name', async () => {
    await writeFiles(userDir, { 'shared.md': 'User version' });
    await writeFiles(projectDir, {
      'shared.md': 'Project version',
      'concise.md': '---\nname: concise\n---\nProject concise',
    });

    const catalog = await loadOutputStyleCatalog({ projectRoot });
    const shared = catalog.filter((s) => s.name === 'shared');
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({
      source: 'project',
      prompt: 'Project version',
    });
    const concise = catalog.filter((s) => s.name.toLowerCase() === 'concise');
    expect(concise).toHaveLength(1);
    expect(concise[0].source).toBe('project');
    // The shadowed entries are gone entirely, not merely re-ordered.
    expect(catalog.filter((s) => s.prompt === 'User version')).toHaveLength(0);
  });

  it('omits project styles when no project root is given, keeping user styles', async () => {
    await writeFiles(projectDir, { 'team.md': 'Team' });
    await writeFiles(userDir, { 'mine.md': 'Mine' });

    // Positive control: the same fixtures are discoverable when a root is
    // given, so the omission below is the trust gate and not a stray path.
    const withRoot = await loadOutputStyleCatalog({ projectRoot });
    expect(labels(withRoot)).toEqual(
      expect.arrayContaining(['team:project', 'mine:user']),
    );

    const catalog = await loadOutputStyleCatalog();
    expect(catalog.some((s) => s.name === 'team')).toBe(false);
    expect(labels(catalog).filter((l) => l === 'mine:user')).toHaveLength(1);
  });

  it('skips the project level when the project root is the home directory', async () => {
    await fs.mkdir(path.join(fakeHome, '.qwen', 'output-styles'), {
      recursive: true,
    });
    await writeFiles(userDir, { 'mine.md': 'Mine' });

    const catalog = await loadOutputStyleCatalog({ projectRoot: fakeHome });
    expect(catalog.filter((s) => s.name === 'mine')).toHaveLength(1);
    expect(catalog.some((s) => s.source === 'project')).toBe(false);
  });

  // The user level resolves through QWEN_HOME, so the guard that dedupes it
  // against the project level has to compare the directories actually read.
  it('reads the user level from a relocated QWEN_HOME', async () => {
    const relocated = path.join(root, 'elsewhere', '.qwen');
    vi.stubEnv('QWEN_HOME', relocated);
    await fs.mkdir(path.join(relocated, 'output-styles'), { recursive: true });
    await writeFiles(path.join(relocated, 'output-styles'), {
      'qwenhome.md': 'Relocated',
    });

    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(labels(catalog)).toContain('qwenhome:user');
  });

  // Relocating QWEN_HOME moves where styles are *read from*; it must not shrink
  // whose files a user style may name. Without a relocated QWEN_HOME the root
  // is the home directory, so `output-styles/x.md -> ~/dotfiles/x.md` is the
  // documented ordinary setup. Confining a relocated level to QWEN_HOME alone
  // drops that same setup even though the target is still the user's own.
  it('follows a relocated user symlink into the home directory', async () => {
    const relocated = path.join(root, 'elsewhere', '.qwen');
    vi.stubEnv('QWEN_HOME', relocated);
    const relocatedStyles = path.join(relocated, 'output-styles');
    await fs.mkdir(relocatedStyles, { recursive: true });
    const dotfiles = path.join(fakeHome, 'dotfiles');
    await fs.mkdir(dotfiles, { recursive: true });
    await writeFiles(dotfiles, { 'x.md': 'Dotfile style' });
    await fs.symlink(
      path.join(dotfiles, 'x.md'),
      path.join(relocatedStyles, 'linked.md'),
    );

    const catalog = await loadOutputStyleCatalog({ projectRoot });
    const linked = catalog.filter((s) => s.name === 'linked');
    expect(linked).toHaveLength(1);
    expect(linked[0]).toMatchObject({
      source: 'user',
      prompt: 'Dotfile style',
    });
  });

  it('still refuses a relocated user symlink that escapes both roots', async () => {
    const { relocated } = await relocatedEscapeFixture();

    styleDebugLogger.warn.mockClear();
    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(catalog.some((s) => s.name === 'notes')).toBe(false);
    expect(labels(catalog)).toContain('ok:user');
    // The refusal names the root it escaped, not a missing-path error.
    const refusal = styleDebugLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((m) => m.includes('notes.md'));
    expect(refusal).toContain(await fs.realpath(relocated));
    expect(refusal).not.toContain('ENOENT');
  });

  // `os.homedir()` is '' on a machine with no home directory. An absent root
  // has to grant nothing rather than become `realpath('')`, which throws
  // ENOENT: the relocated level must still load, and a refusal must still be
  // reported against the root it escaped, not as a missing-path error.
  it('reports a relocated refusal by root when the machine has no home directory', async () => {
    const { relocated } = await relocatedEscapeFixture('solo.md');
    fakeHome = '';

    styleDebugLogger.warn.mockClear();
    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(labels(catalog)).toContain('solo:user');
    expect(catalog.some((s) => s.name === 'notes')).toBe(false);
    const refusal = styleDebugLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((m) => m.includes('notes.md'));
    expect(refusal).toContain('resolves outside');
    expect(refusal).toContain(await fs.realpath(relocated));
    expect(refusal).not.toContain('ENOENT');
  });

  // A nonempty HOME naming a missing directory is the same fail-closed case
  // spelled differently: the root cannot canonicalize, so it grants nothing,
  // and the refusal must still name the root the target escaped rather than
  // surface as the per-file ENOENT catch.
  it('reports a relocated refusal by root when the home directory does not exist', async () => {
    const { relocated } = await relocatedEscapeFixture('solo.md');
    fakeHome = path.join(root, 'absent-home');

    styleDebugLogger.warn.mockClear();
    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(labels(catalog)).toContain('solo:user');
    expect(catalog.some((s) => s.name === 'notes')).toBe(false);
    const refusal = styleDebugLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((m) => m.includes('notes.md'));
    expect(refusal).toContain('resolves outside');
    expect(refusal).toContain(await fs.realpath(relocated));
    expect(refusal).not.toContain('ENOENT');
  });

  it('names each refused root once when the accepted roots coincide', async () => {
    // Without QWEN_HOME the primary root IS the home directory, so both
    // accepted roots canonicalize to the same path.
    vi.stubEnv('QWEN_HOME', '');
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await writeFiles(outside, { 'credentials.md': 'AWS_SECRET=hunter2' });
    await fs.symlink(
      path.join(outside, 'credentials.md'),
      path.join(userDir, 'notes.md'),
    );

    styleDebugLogger.warn.mockClear();
    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(catalog.some((s) => s.name === 'notes')).toBe(false);
    const refusal = styleDebugLogger.warn.mock.calls
      .map((call) => String(call[0]))
      .find((m) => m.includes('notes.md') && m.includes('resolves outside'));
    expect(refusal).toBeDefined();
    const realHome = await fs.realpath(fakeHome);
    // Count only the roots the message lists: the file path itself is inside
    // the home directory, so counting the whole line would double-count it.
    const listedRoots = (refusal ?? '').split('resolves outside ')[1] ?? '';
    expect(listedRoots.split(realHome).length - 1).toBe(1);
  });

  it('keeps the project level when QWEN_HOME points away from the home directory', async () => {
    vi.stubEnv('QWEN_HOME', path.join(root, 'elsewhere', '.qwen'));
    await writeFiles(userDir, { 'homestyle.md': 'Home' });

    const catalog = await loadOutputStyleCatalog({ projectRoot: fakeHome });
    expect(labels(catalog)).toContain('homestyle:project');
  });

  it('does not relabel user styles when QWEN_HOME is the project .qwen', async () => {
    vi.stubEnv('QWEN_HOME', path.join(projectRoot, '.qwen'));
    await writeFiles(projectDir, { 'mine.md': 'Mine' });

    const catalog = await loadOutputStyleCatalog({ projectRoot });
    const mine = catalog.filter((s) => s.name === 'mine');
    expect(mine).toHaveLength(1);
    expect(mine[0].source).toBe('user');
  });

  it('inherits keep-coding-instructions from a shadowed built-in', async () => {
    await writeFiles(userDir, { 'concise.md': 'My own wording.' });
    await writeFiles(projectDir, {
      'explanatory.md':
        '---\nkeep-coding-instructions: false\n---\nMy own wording.',
    });

    const catalog = await loadOutputStyleCatalog({ projectRoot });
    const concise = catalog.find((s) => s.name.toLowerCase() === 'concise');
    expect(concise).toMatchObject({
      source: 'user',
      keepCodingInstructions: true,
    });
    const explanatory = catalog.find(
      (s) => s.name.toLowerCase() === 'explanatory',
    );
    expect(explanatory).toMatchObject({
      source: 'project',
      keepCodingInstructions: false,
    });
  });

  // An oversized `$HOME` makes `os.homedir()` throw -- `uv_os_homedir` fails
  // with `ENOBUFS` -- instead of returning ''. Without a QWEN_HOME the styles
  // directory itself resolves through the home directory, so there is no user
  // level left to read. That is still bad input like any other: the catalog
  // skips what it cannot resolve and keeps the rest rather than throwing.
  it('keeps the built-ins and the project level when the home directory throws', async () => {
    vi.stubEnv('QWEN_HOME', '');
    homeDirThrows = true;
    await writeFiles(userDir, { 'mine.md': 'Mine' });
    await writeFiles(projectDir, { 'team.md': 'Team' });

    styleDebugLogger.warn.mockClear();
    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(labels(catalog)).toEqual([
      ...BUILT_IN_OUTPUT_STYLES.map((s) => `${s.name}:built-in`),
      'team:project',
    ]);
    expect(styleDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Skipping user output styles: cannot resolve the home directory',
      ),
    );
  });

  // The relocated layout can still read its own styles: only the additional
  // home-directory root is unusable, so that root is dropped rather than
  // taking the whole user level with it.
  it('keeps a relocated user level when the home directory throws', async () => {
    const relocated = path.join(root, 'elsewhere', '.qwen');
    vi.stubEnv('QWEN_HOME', relocated);
    homeDirThrows = true;
    await fs.mkdir(path.join(relocated, 'output-styles'), { recursive: true });
    await writeFiles(path.join(relocated, 'output-styles'), {
      'qwenhome.md': 'Relocated',
    });

    styleDebugLogger.warn.mockClear();
    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(labels(catalog)).toContain('qwenhome:user');
    expect(styleDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Skipping the home directory as an'),
    );
  });

  it('returns only built-ins when there are no style files', async () => {
    const catalog = await loadOutputStyleCatalog({ projectRoot });
    expect(catalog).toEqual(BUILT_IN_OUTPUT_STYLES);
  });
});

describe('findOutputStyle', () => {
  it('matches case-insensitively and trims', () => {
    expect(findOutputStyle(BUILT_IN_OUTPUT_STYLES, '  concise ')?.name).toBe(
      'Concise',
    );
    expect(findOutputStyle(BUILT_IN_OUTPUT_STYLES, 'nope')).toBeUndefined();
  });
});
