import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = resolve(clientDir, '..');
const distDir = resolve(packageDir, 'dist');
const careModeCss = readFileSync(
  resolve(clientDir, 'care-mode', 'care-mode.css'),
  'utf8',
);

// Attributes that define the scope itself rather than a component hook.
const SCOPE_ATTRIBUTES = new Set([
  'data-web-shell-root',
  'data-web-shell-portal-root',
  'data-web-shell-shadcn',
  'data-web-shell-care-mode',
]);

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

describe('care-mode selector hooks stay wired to production source', () => {
  it('gates every stylesheet rule behind the care-mode attribute so disabled users are untouched', () => {
    // Walk top-level blocks; each rule's selector must carry the attribute gate.
    const withoutComments = careModeCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors: string[] = [];
    let depth = 0;
    let buffer = '';
    for (const char of withoutComments) {
      if (char === '{') {
        if (depth === 0) selectors.push(buffer.trim());
        depth += 1;
        buffer = '';
        continue;
      }
      if (char === '}') {
        depth -= 1;
        buffer = '';
        continue;
      }
      if (depth === 0) buffer += char;
    }
    expect(depth).toBe(0);
    expect(selectors.length).toBeGreaterThan(30);
    const ungated = selectors.filter(
      (selector) =>
        selector.length > 0 &&
        !selector.includes("[data-web-shell-care-mode='true']"),
    );
    expect(ungated).toEqual([]);
  });

  it('every data-* hook the stylesheet targets is set by a production component', () => {
    const hooks = uniqueMatches(/\[(data-[a-z0-9-]+)[\]=]/g).filter(
      (name) => !SCOPE_ATTRIBUTES.has(name),
    );
    expect(hooks.length).toBeGreaterThan(20);
    expect(hooks).toContain('data-pr-attention-pulse');

    const sources = walk(clientDir, /\.tsx$/)
      .filter((file) => !/\.test\.tsx$/.test(file))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');

    const dead = hooks.filter((name) => !sources.includes(name));
    expect(dead).toEqual([]);
  });

  it('every hashed CSS-Module substring the stylesheet still uses is defined and survives the build', () => {
    const locals = uniqueMatches(/\[class\*='([A-Za-z0-9_-]+)'\]/g);
    // ChatEditor.tsx is owned by another slice, so its two composer hooks stay
    // substring-based; pin them here so a rename fails loudly instead of
    // silently dropping a Care Mode rule.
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
      expect(indexBundle, `${local} must survive Vite local naming`).toContain(
        local,
      );
    }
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
      /--web-shell-care-font-scale:\s*max\(var\(--web-shell-font-scale,\s*1\),\s*1\.2857\)/,
    );

    // Stable attribute hooks replaced the hashed-name coupling for message
    // footers, timestamps, thinking chevrons/translate and the expand toggle.
    for (const hook of [
      'data-web-shell-message-footer',
      'data-web-shell-message-footer-time',
      'data-web-shell-thinking-chevron',
      'data-web-shell-thinking-translate',
      'data-web-shell-expand-toggle',
      'data-web-shell-user-bubble',
    ]) {
      expect(indexBundle).toContain(hook);
    }
    expect(indexBundle).not.toContain("[class*='messageFooter']");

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

  it('stubs interactive Care Mode copy out of the transcript bundle', () => {
    const transcriptBundle = readFileSync(
      resolve(distDir, 'transcript.js'),
      'utf8',
    );
    expect(transcriptBundle).not.toContain('One-click senior-friendly preset');
    expect(transcriptBundle).not.toContain('一键开启适老阅读与操作体验');
    expect(transcriptBundle).not.toContain('Режим заботы');
    expect(transcriptBundle).not.toContain('وضع الرعاية');
  });
});
