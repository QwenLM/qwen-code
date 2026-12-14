import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = resolve(clientDir, '..');
const distDir = resolve(packageDir, 'dist');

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

    // Ensure CSS Module local class names targeted by fallback rules remain present in dist.
    expect(indexBundle).toContain('messageFooter');
    expect(indexBundle).toContain('expandToggle');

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
