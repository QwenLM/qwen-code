/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import selectorParser from 'postcss-selector-parser';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { CARE_MODE_MIN_FONT_SCALE } from './care-mode';

const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = resolve(clientDir, '..');
const distDir = resolve(packageDir, 'dist');
const careModeCss = readFileSync(
  resolve(clientDir, 'care-mode', 'care-mode.css'),
  'utf8',
);

const CARE_MODE_GATE = "[data-web-shell-care-mode='true']";

// Attributes that define the scope itself rather than a component hook.
const SCOPE_ATTRIBUTES = new Set([
  'data-web-shell-root',
  'data-web-shell-portal-root',
  'data-web-shell-shadcn',
  'data-web-shell-care-mode',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function walk(dir: string, match: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || entry === 'e2e') continue;
      out.push(...walk(full, match));
    } else if (match.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

function uniqueMatches(pattern: RegExp): string[] {
  return [
    ...new Set([...careModeCss.matchAll(pattern)].map((m) => m[1])),
  ].sort();
}

/**
 * Every top-level selector arm (comma-separated arm, not :is() branches) must
 * carry the Care Mode gate as a positive attribute node in its leading
 * compound: `:not(gate)`, `:is(gate, .other)` and `.foo gate` must all fail.
 * Rules nested inside at-rules (e.g. @media) are walked too.
 */
function ungatedSelectorArms(css: string): string[] {
  const root = postcss.parse(css);
  const ungated: string[] = [];
  root.walkRules((rule) => {
    let parent = rule.parent;
    while (parent) {
      if (parent.type === 'atrule' && /keyframes$/i.test(parent.name)) {
        return;
      }
      parent = parent.parent;
    }
    const parsed = selectorParser().astSync(rule.selector);
    for (const selector of parsed.nodes) {
      let hasGate = false;
      for (const node of selector.nodes) {
        if (node.type === 'combinator') break;
        if (
          node.type === 'attribute' &&
          node.attribute === 'data-web-shell-care-mode' &&
          node.operator === '=' &&
          node.value === 'true'
        ) {
          hasGate = true;
          break;
        }
      }
      if (!hasGate) {
        ungated.push(selector.toString().trim());
      }
    }
  });
  return ungated;
}

function extractDataHooks(css: string): string[] {
  return [
    ...new Set(
      [...css.matchAll(/\[(data-[a-z0-9-]+)(?:[~^$*|]?=|\])/g)].map(
        (match) => match[1],
      ),
    ),
  ].sort();
}

function jsxAttributeNames(fileName: string, source: string): Set<string> {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TSX,
  );
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name)) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return names;
}

function findDeadHooks(
  hooks: readonly string[],
  components: ReadonlyArray<{ file: string; source: string }>,
): string[] {
  const wired = new Set<string>();
  for (const { file, source } of components) {
    // A source that never mentions any hook name cannot carry one as a JSX
    // attribute; skip parsing the rest of the large TSX corpus.
    if (!hooks.some((hook) => source.includes(hook))) continue;
    for (const name of jsxAttributeNames(file, source)) {
      wired.add(name);
    }
  }
  return hooks.filter((hook) => !wired.has(hook));
}

function isProductionComponentSource(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  if (normalized.startsWith('test/') || normalized.startsWith('e2e/')) {
    return false;
  }
  return /\.tsx$/.test(normalized) && !/\.test\.tsx$/.test(normalized);
}

function hashedClassPattern(local: string): RegExp {
  return new RegExp(`_${escapeRegExp(local)}_[A-Za-z0-9]+_\\d+`);
}

describe('care-mode selector hooks stay wired to production source', () => {
  it('gates every stylesheet rule behind the care-mode attribute so disabled users are untouched', () => {
    let ruleCount = 0;
    postcss.parse(careModeCss).walkRules(() => {
      ruleCount += 1;
    });
    expect(ruleCount).toBeGreaterThan(30);
    expect(ungatedSelectorArms(careModeCss)).toEqual([]);

    // Inline fixtures prove the gate can actually fail for each reason named.
    expect(
      ungatedSelectorArms(`
        @media (min-width: 900px) {
          ${CARE_MODE_GATE} .ok { color: red; }
        }
      `),
    ).toEqual([]);
    expect(
      ungatedSelectorArms(`
        @media (min-width: 900px) {
          .bad { color: red; }
        }
      `),
    ).toEqual(['.bad']);
    expect(
      ungatedSelectorArms(`${CARE_MODE_GATE} .ok, .bad { color: red; }`),
    ).toEqual(['.bad']);
    expect(
      ungatedSelectorArms(`
        [data-web-shell-root]:not([data-web-shell-care-mode='true'])
          .composer-submit { min-height: 44px; }
      `),
    ).toHaveLength(1);
    expect(
      ungatedSelectorArms(`
        :is([data-web-shell-care-mode='true'], [data-compact-sidebar])
          .foo { color: red; }
      `),
    ).toHaveLength(1);
    expect(
      ungatedSelectorArms(`
        .foo [data-web-shell-care-mode='true'] { color: red; }
      `),
    ).toHaveLength(1);
    expect(
      ungatedSelectorArms(`
        ${CARE_MODE_GATE} .good { color: red; }
      `),
    ).toEqual([]);
  });

  it('every data-* hook the stylesheet targets is set by a production component', () => {
    const hooks = extractDataHooks(careModeCss).filter(
      (name) => !SCOPE_ATTRIBUTES.has(name),
    );
    expect(hooks.length).toBeGreaterThan(20);
    expect(hooks).toContain('data-pr-attention-pulse');
    expect(extractDataHooks("[data-operator-foo^='x']")).toEqual([
      'data-operator-foo',
    ]);

    const components = walk(clientDir, /\.tsx$/)
      .map((file) => ({
        file,
        relativePath: relative(clientDir, file),
        source: readFileSync(file, 'utf8'),
      }))
      .filter(({ relativePath }) => isProductionComponentSource(relativePath));
    expect(components.length).toBeGreaterThan(0);

    expect(findDeadHooks(hooks, components)).toEqual([]);

    // Inline fixtures: only JSX attribute positions count; comments, string
    // literals and longer attribute names cannot satisfy a hook.
    const fixture = (source: string) => [{ file: 'Fixture.tsx', source }];
    expect(
      findDeadHooks(
        ['data-web-shell-message-footer'],
        fixture('<div data-web-shell-message-footer-time="" />'),
      ),
    ).toEqual(['data-web-shell-message-footer']);
    expect(
      findDeadHooks(
        ['data-web-shell-message-footer'],
        fixture(`// data-web-shell-message-footer
const label = 'data-web-shell-message-footer';`),
      ),
    ).toEqual(['data-web-shell-message-footer']);
    expect(
      findDeadHooks(
        ['data-web-shell-message-footer'],
        fixture('<div data-web-shell-message-footer="" />'),
      ),
    ).toEqual([]);
    expect(
      findDeadHooks(
        ['data-web-shell-message-footer'],
        fixture('<div data-web-shell-message-footer />'),
      ),
    ).toEqual([]);
    expect(isProductionComponentSource('test/app-fixture.tsx')).toBe(false);
    expect(isProductionComponentSource('care-mode/CareMode.test.tsx')).toBe(
      false,
    );
    expect(
      isProductionComponentSource('care-mode/CareModeSettingsRow.tsx'),
    ).toBe(true);
  }, 20_000);

  it('every hashed CSS-Module substring the stylesheet still uses is defined and survives the build', () => {
    const locals = uniqueMatches(/\[class\*='([A-Za-z0-9_-]+)'\]/g);
    // The remaining composer hooks are owned by the voice modules; pin them
    // here so a rename fails loudly instead of silently dropping a Care Mode rule.
    expect(locals).toEqual(['iconBtn', 'trigger']);

    const moduleCss = walk(clientDir, /\.module\.css$/)
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    const indexBundle = readFileSync(resolve(distDir, 'index.js'), 'utf8');

    for (const local of locals) {
      // The substring may sit anywhere inside a hashed local name, so anchor on
      // a class selector that contains it rather than one that starts with it.
      expect(moduleCss, `${local} must be defined in a CSS Module`).toMatch(
        new RegExp(`\\.[A-Za-z0-9_-]*${local}[A-Za-z0-9_-]*[\\s,{:]`),
      );
      // Assert the generated CSS Modules class token, not the stylesheet text
      // that mentions the substring inside `[class*='...']`.
      expect(
        indexBundle,
        `${local} must survive Vite local naming as a hashed class`,
      ).toMatch(hashedClassPattern(local));
    }

    // Inline fixtures: a bare substring or a different local must not satisfy
    // the hashed-class check.
    expect('_iconBtn_1ulx1_14').toMatch(hashedClassPattern('iconBtn'));
    expect('iconBtn').not.toMatch(hashedClassPattern('iconBtn'));
    expect('_iconBtnish_1ulx1_14').not.toMatch(hashedClassPattern('iconBtn'));
  });

  it('care token blocks lift the secondary-text and streaming-label tokens', () => {
    expect(careModeCss).toMatch(/--agent-gray-500:\s*#2b313d/);
    expect(careModeCss).toMatch(/--streaming-label-color:\s*#4a1d80/);
    expect(careModeCss).toMatch(/--agent-gray-500:\s*#d6ddf2/);
    expect(careModeCss).toMatch(/--streaming-label-color:\s*#d6c1f5/);
  });
});

describe('care-mode build artifact scoping and transcript stub checks', () => {
  it('rewrites care-mode.css inside embedded library @scope without leaking global selectors', () => {
    const indexBundle = readFileSync(resolve(distDir, 'index.js'), 'utf8');

    // Embedded library must rewrite the root-scope prefix to :scope inside @scope.
    expect(indexBundle).toMatch(
      /@scope\s*\(\[data-web-shell-root\]\[data-web-shell-shadcn\],\s*\[data-web-shell-portal-root\]\[data-web-shell-shadcn\]\)/,
    );
    expect(indexBundle).toMatch(
      /:scope\[data-web-shell-care-mode=(?:['"])?true(?:['"])?\]/,
    );
    expect(indexBundle).toMatch(
      /:scope\.dark\[data-web-shell-care-mode=(?:['"])?true(?:['"])?\]/,
    );
    expect(indexBundle).toMatch(
      new RegExp(
        `--web-shell-care-font-scale:\\s*max\\(var\\(--web-shell-font-scale,\\s*1\\),\\s*${escapeRegExp(String(CARE_MODE_MIN_FONT_SCALE))}\\)`,
      ),
    );

    // Stable attribute hooks replaced the hashed-name coupling for message
    // footers, timestamps, thinking chevrons/translate and the expand toggle.
    expect(indexBundle).not.toContain("[class*='messageFooter']");

    // Dialog care tokens are also declared on the dialog panel itself so
    // DialogShell's own .themeLight/.themeDark token block cannot shadow them.
    expect(indexBundle).toContain(
      ':scope[data-web-shell-care-mode=true] :is([data-web-shell-dialog],[role=dialog],[role=alertdialog])',
    );
    expect(indexBundle).toContain(
      ':scope.dark[data-web-shell-care-mode=true] :is([data-web-shell-dialog],[role=dialog],[role=alertdialog])',
    );

    // No raw un-rewritten root selector prefix should survive into the library bundle.
    expect(indexBundle).not.toContain(
      ":is([data-web-shell-root]:where([data-web-shell-shadcn]),[data-web-shell-portal-root]:where([data-web-shell-shadcn]))[data-web-shell-care-mode='true']",
    );
  });

  it('ships scoped care-mode rules in standalone app CSS', () => {
    const assetsDir = resolve(distDir, 'assets');
    const cssFiles = readdirSync(assetsDir).filter((file) =>
      file.endsWith('.css'),
    );
    expect(cssFiles.length).toBeGreaterThan(0);

    const combinedCss = cssFiles
      .map((file) => readFileSync(resolve(assetsDir, file), 'utf8'))
      .join('\n');

    expect(combinedCss).toContain('data-web-shell-care-mode');
    expect(combinedCss).toContain('--web-shell-care-font-scale');
    expect(combinedCss).toContain('data-web-shell-composer-submit');
  });

  it('does not bundle Care Mode CSS or interactive copy into the transcript bundle', () => {
    const transcriptBundle = readFileSync(
      resolve(distDir, 'transcript.js'),
      'utf8',
    );
    expect(transcriptBundle).not.toContain('--web-shell-care-font-scale');
    expect(transcriptBundle).not.toContain('data-web-shell-care-mode');
    expect(transcriptBundle).not.toContain('One-click senior-friendly preset');
    expect(transcriptBundle).not.toContain('一键开启适老阅读与操作体验');
    expect(transcriptBundle).not.toContain('Режим заботы');
    expect(transcriptBundle).not.toContain('وضع الرعاية');
  });
});
