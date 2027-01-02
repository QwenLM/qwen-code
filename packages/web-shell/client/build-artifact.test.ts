import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import postcss, { type ChildNode, type Rule } from 'postcss';
import ts from 'typescript';
import packageJson from '../package.json';
import { FILES_MESSAGES_EN } from './components/artifacts/files-messages';
import { LIVE_MESSAGES_EN } from './live/messages';
import { COLLAB_MESSAGES_EN } from './components/workspace-agents/messages';
import { AR_INTERACTIVE_MESSAGES } from './i18n/ar-interactive';
import { AR_TRANSCRIPT_MESSAGES } from './i18n/ar-transcript';
import { getTranslator } from './i18n';
import { ZH } from './i18n-zh-cn';

const DIST_DIR = resolve(__dirname, '../dist');
const DIST_PATH = resolve(DIST_DIR, 'index.js');
const TRANSCRIPT_DIST_PATH = resolve(DIST_DIR, 'transcript.js');
const SERVICE_WORKER_DIST_PATH = resolve(DIST_DIR, 'sw.js');

function readBundle(): string {
  return readFileSync(DIST_PATH, 'utf8');
}

function readTranscriptBundle(): string {
  return readFileSync(TRANSCRIPT_DIST_PATH, 'utf8');
}

function readPackageJavascript(): string {
  return readdirSync(DIST_DIR)
    .filter((fileName) => fileName.endsWith('.js'))
    .map((fileName) => readFileSync(resolve(DIST_DIR, fileName), 'utf8'))
    .join('\n');
}

function readStaticJavascript(entry: string): string {
  const files = new Set([entry]);
  const sources: string[] = [];
  for (const file of files) {
    const javascript = readFileSync(file, 'utf8');
    sources.push(javascript);
    const source = ts.createSourceFile(
      file,
      javascript,
      ts.ScriptTarget.ESNext,
    );
    for (const statement of source.statements) {
      if (
        ts.isImportDeclaration(statement) ||
        ts.isExportDeclaration(statement)
      ) {
        const specifier = statement.moduleSpecifier;
        if (
          specifier &&
          ts.isStringLiteral(specifier) &&
          specifier.text.startsWith('.')
        ) {
          files.add(resolve(dirname(file), specifier.text));
        }
      }
    }
  }
  return sources.join('\n');
}

function readInjectedCss(bundle = readBundle()): string {
  const match = bundle.match(/^const __qwenWebShellCss=("(?:[^"\\]|\\.)*");/);
  if (!match?.[1]) throw new Error('Injected component CSS not found');
  return JSON.parse(match[1]) as string;
}

function enclosingLayer(rule: Rule): string | undefined {
  let parent = rule.parent;
  while (parent) {
    if (parent.type === 'atrule' && parent.name.toLowerCase() === 'layer') {
      return parent.params;
    }
    parent = parent.parent;
  }
  return undefined;
}

function enclosingScope(node: ChildNode): string | undefined {
  let parent = node.parent;
  while (parent) {
    if (parent.type === 'atrule' && parent.name.toLowerCase() === 'scope') {
      return parent.params;
    }
    parent = parent.parent;
  }
  return undefined;
}

function hasDescendantWildcardAfterHas(selector: string): boolean {
  let index = selector.indexOf(':has(');
  while (index !== -1) {
    let depth = 1;
    let cursor = index + ':has('.length;
    while (cursor < selector.length && depth > 0) {
      if (selector[cursor] === '(') depth += 1;
      else if (selector[cursor] === ')') depth -= 1;
      cursor += 1;
    }
    // A bare :not(...) filters a universal subject. Both it and > * can
    // invalidate an entire subtree in hosts with their own :has() rules.
    const tail = selector.slice(cursor);
    if (
      depth === 0 &&
      (/^\s*\*/.test(tail) ||
        /^[^,]*>\s*(?:\*|:not\([^()]+\))(?=,|$)/.test(tail))
    ) {
      return true;
    }
    index = selector.indexOf(':has(', index + 1);
  }
  return false;
}

function findLastTopLevelCombinator(selector: string): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let last = -1;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      (ch === ' ' || ch === '>' || ch === '+' || ch === '~')
    ) {
      last = i;
    }
  }
  return last;
}

function hasBroadHasInvalidation(selector: string): string | null {
  if (!selector.includes(':has(')) return null;
  if (/:not\(\s*:has\(/.test(selector)) return 'negated :has()';
  if (/:has\(\s*\+\s*\*/.test(selector)) return 'universal sibling :has(+ *)';
  if (/(?:^|[\s>+~])(?:\*|:where\(:scope\))?:has\(/.test(selector)) {
    return 'universal subject :has()';
  }
  if (/(?:^|[\s>+~])(?:div|button)(?::where\(:scope\))?:has\(/.test(selector)) {
    return 'bare tag subject :has()';
  }
  const lastCombinator = findLastTopLevelCombinator(selector);
  if (
    lastCombinator !== -1 &&
    selector.lastIndexOf(':has(', lastCombinator) !== -1
  ) {
    const subject = selector.slice(lastCombinator + 1).trim();
    if (
      /^(?:(?:svg|span|button|div|a)\b|:where\([^)]*\b(?:svg|span|button|div|a)\b[^)]*\)|:is\([^)]*\b(?:svg|span|button|div|a)\b[^)]*\)|\[data-slot=[^\]]+\]|\[role=[^\]]+\])(?:$|:|\[)/.test(
        subject,
      ) &&
      !subject.replace(/:not\([^)]*\)/g, '').includes('.')
    ) {
      return 'non-subject :has() ending in broad tag/attr';
    }
  }
  return null;
}

const EXPECTED_SCOPE_ROOTS = [
  '[data-web-shell-root][data-web-shell-shadcn]',
  '[data-web-shell-portal-root][data-web-shell-shadcn]',
] as const;

function hasWebShellScope(scopeParams: string | undefined): boolean {
  return (
    typeof scopeParams === 'string' &&
    EXPECTED_SCOPE_ROOTS.every((root) => scopeParams.includes(root))
  );
}

describe('build artifact — package boundary', () => {
  it('emits public declarations without test helpers', () => {
    const publicEntries = Object.values(packageJson.exports).map(
      ({ types }) => types,
    );
    expect(
      publicEntries.filter(
        (file) => !existsSync(resolve(DIST_DIR, '..', file)),
      ),
    ).toEqual([]);

    const testHelpers = [
      'voice/useVoiceCapture.test-helpers',
      'components/overview/overview-monitor-view.harness',
    ];
    expect(
      testHelpers.filter((file) =>
        existsSync(resolve(DIST_DIR, `types/${file}.d.ts`)),
      ),
    ).toEqual([]);
  });

  it('keeps Generated UI retention out of the read-only transcript runtime', () => {
    const withoutCss = (javascript: string) =>
      javascript.replace(/^const __qwenWebShellCss=.*\n/gm, '');
    expect(withoutCss(readTranscriptBundle())).not.toContain(
      'data-generated-ui-slot',
    );
    expect(withoutCss(readPackageJavascript())).toContain(
      'data-generated-ui-slot',
    );
  });

  it('keeps deletion-only copy out of the read-only transcript', () => {
    for (const copy of [
      'Delete permanently',
      '所选原始消息将从历史中永久删除。已有摘要、命令执行效果和项目文件保持不变。已进入摘要的信息仍可能影响后续回复。',
      'Session history changed. Select the messages again before deleting.',
    ]) {
      expect(
        readPackageJavascript().includes(copy),
        `Interactive copy: ${copy}`,
      ).toBe(true);
      expect(
        readTranscriptBundle().includes(copy),
        `Read-only copy: ${copy}`,
      ).toBe(false);
    }
  });

  it.each(['.', 'assets'])(
    'ships the xterm runtime and stylesheet in a lazy chunk in dist/%s',
    (directory) => {
      const dir = resolve(DIST_DIR, directory);
      const files = readdirSync(dir).filter((name) => /\.(js|css)$/.test(name));
      const runtime = files.find((name) =>
        /^terminal-runtime-.*\.js$/.test(name),
      );
      expect(runtime).toBeDefined();
      const code = readFileSync(resolve(dir, runtime!), 'utf8');
      expect(code).toContain('"xterm-helper-textarea"');
      expect(code).toContain('.xterm-helper-textarea{');
      if (directory === '.') {
        expect(code).toMatch(
          /@scope\s*\(\[data-web-shell-root\]\[data-web-shell-shadcn\],\s*\[data-web-shell-portal-root\]\[data-web-shell-shadcn\]\)/,
        );
        expect(code).toMatch(
          /:where\(:scope\)\.xterm \.xterm-helper-textarea,\s*\.xterm \.xterm-helper-textarea\{/,
        );
      } else {
        expect(
          readFileSync(resolve(DIST_DIR, 'index.html'), 'utf8'),
        ).not.toContain(runtime);
      }
      const otherChunks = files
        .filter((name) => name !== runtime)
        .map((name) => readFileSync(resolve(dir, name), 'utf8'))
        .join('\n');
      expect(otherChunks).toContain(`import("./${runtime}")`);
      expect(otherChunks).not.toMatch(
        /(?:from|import)\s*["']\.\/terminal-runtime-[^"']+\.js["']/,
      );
      expect(otherChunks.includes('xterm-helper-textarea')).toBe(false);
    },
  );

  it.each(['.', 'assets'])(
    'ships the spreadsheet worker in a lazy chunk in dist/%s',
    (directory) => {
      const chunkDir = resolve(DIST_DIR, directory);
      const files = readdirSync(chunkDir).filter((name) =>
        name.endsWith('.js'),
      );
      const previewName = files.find((name) =>
        /^SpreadsheetPreview-.*\.js$/.test(name),
      );
      expect(previewName).toBeDefined();
      const preview = readFileSync(resolve(chunkDir, previewName!), 'utf8');
      expect(preview).toContain('data-web-shell-excel-preview');
      expect(preview).toContain('new Worker(');
      expect(preview).toContain('createObjectURL');
      const otherChunks = files
        .filter((name) => name !== previewName)
        .map((name) => readFileSync(resolve(chunkDir, name), 'utf8'))
        .join('\n');
      expect(otherChunks.includes(`import("./${previewName}")`)).toBe(true);
      expect(
        /(?:from|import)\s*["']\.\/SpreadsheetPreview-[^"']+\.js["']/.test(
          otherChunks,
        ),
      ).toBe(false);
      expect(otherChunks.includes('data-web-shell-excel-preview')).toBe(false);
      const workerCode = preview.match(/["']([A-Za-z0-9+/=]{1000,})["']/)?.[1];
      expect(workerCode).toBeDefined();
      const decodedWorker = Buffer.from(workerCode!, 'base64').toString();
      // Parser code must stay inside the worker, even if the UI remains lazy.
      for (const marker of [
        'Worksheet index is outside the preview range.',
        'Cannot merge already merged cells',
      ]) {
        expect(
          decodedWorker.includes(marker),
          `Worker contains ${marker}`,
        ).toBe(true);
        expect(
          preview.includes(marker),
          `Parser leaked into preview: ${marker}`,
        ).toBe(false);
        expect(
          otherChunks.includes(marker),
          `Parser leaked outside worker: ${marker}`,
        ).toBe(false);
      }
      expect(otherChunks.includes(workerCode!)).toBe(false);
      // Embedded hosts must not resolve external ExcelJS/SSF packages themselves.
      expect(
        /(?:from|import)\s*["'](?:exceljs|ssf)["']/.test(
          `${preview}\n${otherChunks}\n${decodedWorker}`,
        ),
      ).toBe(false);
    },
  );

  it('does not depend on @qwen-code/webui', () => {
    const bundle = readPackageJavascript();
    expect(bundle).not.toContain('@qwen-code/webui');
  });

  it('keeps standalone service-worker registration out of embedded bundles', () => {
    expect(readPackageJavascript()).not.toContain(
      'service worker registration failed',
    );
  });

  it('owns the DaemonSessionProvider source code', () => {
    const bundle = readPackageJavascript();
    expect(bundle).toContain(
      'useDaemonSessionNotices must be used within DaemonSessionProvider',
    );
  });

  it('externalizes react and react-dom', () => {
    const bundle = readPackageJavascript();
    expect(bundle).toContain('from "react"');
    expect(bundle).toContain('from "react/jsx-runtime"');
    expect(bundle).not.toContain('react/jsx-dev-runtime');
    expect(bundle).not.toContain('jsxDEV');
    expect(bundle).not.toContain('fileName:');
  });

  it('uses the host React DOM server renderer for conversation exports', () => {
    expect(readPackageJavascript()).toContain('from "react-dom/server"');
  });

  it('externalizes @qwen-code/sdk subpaths', () => {
    const bundle = readPackageJavascript();
    // Should not contain raw SDK implementation
    expect(bundle).not.toMatch(/DaemonSessionClient\s*\{/);
  });

  it('bundles Pierre highlighter dependencies instead of resolving the host Shiki major', () => {
    const notices = readFileSync(resolve(DIST_DIR, '../NOTICES.txt'), 'utf8');
    for (const name of ['diffs', 'trees', 'theming', 'theme']) {
      expect(notices).toContain(`@pierre/${name}@`);
    }
    const treeAttribution = notices
      .split('@pierre/trees@')[1]!
      .split(
        '============================================================',
      )[0]!;
    // This is the bundled tree's NOTICE credit, not a separate dependency entry.
    expect(treeAttribution).toContain('Original license for');
    expect(treeAttribution).toContain('headless-tree/core');
    expect(notices).toContain('shiki@4.');
    expect(readPackageJavascript()).not.toMatch(
      /(?:from\s*|import\s*\()\s*["']@pierre\//,
    );
    const previews = readdirSync(DIST_DIR).filter((name) =>
      /^PierreFilePreview-.*\.js$/.test(name),
    );
    expect(previews).toHaveLength(1);
    const preview = readFileSync(resolve(DIST_DIR, previews[0]!), 'utf8');
    expect(preview).not.toMatch(/from\s+["']shiki["']/);
    expect(preview).toContain('createJavaScriptRegexEngine');
    const hostHighlighter = readdirSync(DIST_DIR).find((name) =>
      /^codeHighlighter-.*\.js$/.test(name),
    );
    expect(hostHighlighter).toBeDefined();
    expect(readFileSync(resolve(DIST_DIR, hostHighlighter!), 'utf8')).toContain(
      'from "shiki"',
    );
  });

  it('scopes every component CSS rule to a WebShell root via native @scope', () => {
    for (const bundle of [readBundle(), readTranscriptBundle()]) {
      const root = postcss.parse(readInjectedCss(bundle));
      const unscoped: string[] = [];
      const legacyWhereScoped: string[] = [];
      const descendantHasWildcards: string[] = [];
      const broadHasInvalidations: string[] = [];
      const nestedGlobals: string[] = [];

      root.walkRules((rule) => {
        let parent = rule.parent;
        while (parent) {
          if (
            parent.type === 'atrule' &&
            parent.name.toLowerCase().endsWith('keyframes')
          ) {
            return;
          }
          parent = parent.parent;
        }
        if (!hasWebShellScope(enclosingScope(rule))) {
          unscoped.push(rule.selector);
        }
        if (
          rule.selector.includes(
            ':where([data-web-shell-root][data-web-shell-shadcn]',
          )
        ) {
          legacyWhereScoped.push(rule.selector);
        }
        if (hasDescendantWildcardAfterHas(rule.selector)) {
          descendantHasWildcards.push(rule.selector);
        }
        for (const sel of rule.selectors) {
          const broadHasReason = hasBroadHasInvalidation(sel);
          if (broadHasReason) {
            broadHasInvalidations.push(`${broadHasReason}: ${sel}`);
          }
        }
      });

      root.walkAtRules((atRule) => {
        const name = atRule.name.toLowerCase();
        if (
          (name === 'font-face' ||
            name === 'property' ||
            name.endsWith('keyframes')) &&
          enclosingScope(atRule) !== undefined
        ) {
          nestedGlobals.push(`@${atRule.name} ${atRule.params}`);
        }
      });

      expect(unscoped).toEqual([]);
      expect(legacyWhereScoped).toEqual([]);
      expect(descendantHasWildcards).toEqual([]);
      expect(broadHasInvalidations).toEqual([]);
      expect(nestedGlobals).toEqual([]);
    }
  });

  it('applies Tailwind theme variables to WebShell roots', () => {
    const themeRules: Array<{ selector: string; scope: string | undefined }> =
      [];
    postcss.parse(readInjectedCss()).walkRules((rule) => {
      if (
        rule.nodes.some(
          (node) => node.type === 'decl' && node.prop === '--spacing',
        )
      ) {
        themeRules.push({
          selector: rule.selector,
          scope: enclosingScope(rule),
        });
      }
    });

    expect(
      themeRules.some(
        (entry) => entry.selector === ':scope' && hasWebShellScope(entry.scope),
      ),
    ).toBe(true);
    expect(themeRules.map((entry) => entry.selector)).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining(':root'),
        expect.stringContaining(':host'),
      ]),
    );
  });

  it('resolves every Tailwind text-size token through the scoped font scale', () => {
    const themeTextSizes = new Set<string>();
    const scaleOverrides = new Map<string, string>();
    postcss.parse(readInjectedCss()).walkRules((rule) => {
      if (
        rule.selector !== ':scope' ||
        !hasWebShellScope(enclosingScope(rule))
      ) {
        return;
      }
      for (const node of rule.nodes) {
        if (
          node.type !== 'decl' ||
          !/^--text-[a-z0-9]+$/.test(node.prop) ||
          node.prop.endsWith('--line-height')
        ) {
          continue;
        }
        if (node.value.includes('var(--web-shell-text-')) {
          scaleOverrides.set(node.prop, node.value);
        } else {
          themeTextSizes.add(node.prop);
        }
      }
    });

    // The theme provides the ladder; the scoped block must bind every rung of
    // it with the exact baseline token, or a larger preset leaves `text-xl`
    // smaller than `text-base` or silently aliases a rung to the wrong token.
    expect([...themeTextSizes]).toEqual(
      expect.arrayContaining([
        '--text-xs',
        '--text-sm',
        '--text-base',
        '--text-lg',
        '--text-xl',
        '--text-2xl',
      ]),
    );
    const expectedScaleOverrides: Record<string, string> = {
      '--text-xs': 'var(--web-shell-text-xs, 12px)',
      '--text-sm': 'var(--web-shell-text-base, 14px)',
      '--text-base': 'var(--web-shell-text-lg, 16px)',
      '--text-lg': 'calc(var(--web-shell-text-lg, 16px) * 1.125)',
      '--text-xl': 'calc(var(--web-shell-text-lg, 16px) * 1.25)',
      '--text-2xl': 'calc(var(--web-shell-text-lg, 16px) * 1.5)',
      '--text-3xl': 'calc(var(--web-shell-text-lg, 16px) * 1.875)',
    };
    const compact = (value: string | undefined) =>
      (value ?? '').replace(/\s+/g, '');
    for (const token of themeTextSizes) {
      expect(
        scaleOverrides.has(token),
        `${token} must bind to the shell typography scale`,
      ).toBe(true);
      expect(
        compact(scaleOverrides.get(token)),
        `${token} must bind to its exact shell typography token`,
      ).toBe(compact(expectedScaleOverrides[token]));
    }
  });

  it('keeps scrollbar styles available inside component and portal roots', () => {
    let scrollbarRootRule: Rule | undefined;
    postcss.parse(readInjectedCss()).walkRules((rule) => {
      if (
        rule.nodes.some(
          (node) =>
            node.type === 'decl' &&
            node.prop === 'scrollbar-color' &&
            node.value === 'var(--scrollbar-thumb) var(--scrollbar-track)',
        )
      ) {
        scrollbarRootRule = rule;
      }
    });

    expect(scrollbarRootRule?.selectors).toEqual([':scope', ':scope *']);
    expect(hasWebShellScope(enclosingScope(scrollbarRootRule!))).toBe(true);
  });

  it('keeps component resets and utilities above plain host selectors', () => {
    const root = postcss.parse(readInjectedCss());
    const rules: Rule[] = [];
    root.walkRules((rule) => rules.push(rule));

    const headingIndex = rules.findIndex(
      (rule) =>
        rule.selector.includes(':where(h1,h2,h3,h4,h5,h6)') &&
        rule.nodes.some(
          (node) =>
            node.type === 'decl' &&
            node.prop === 'font' &&
            node.value === 'inherit',
        ),
    );
    const formControlIndex = rules.findIndex(
      (rule) =>
        rule.selector.includes(
          ':where(button,input,optgroup,select,textarea)',
        ) &&
        rule.nodes.some(
          (node) =>
            node.type === 'decl' &&
            node.prop === 'font' &&
            node.value === 'inherit',
        ),
    );
    const utilityIndex = rules.findIndex((rule) =>
      rule.selector.includes('.px-2\\.5'),
    );
    const fontSansIndex = rules.findIndex((rule) =>
      rule.selector.includes('.font-sans'),
    );
    const approvalMenuIndex = rules.findIndex((rule) =>
      rule.selector.includes('approvalMenu'),
    );
    const cssModuleIndex = rules.findIndex((rule) =>
      rule.nodes.some(
        (node) => node.type === 'decl' && node.prop === '--chat-content-width',
      ),
    );

    expect(headingIndex).toBeGreaterThanOrEqual(0);
    expect(formControlIndex).toBeGreaterThanOrEqual(0);
    expect(utilityIndex).toBeGreaterThan(headingIndex);
    expect(utilityIndex).toBeGreaterThan(formControlIndex);
    expect(fontSansIndex).toBeGreaterThan(headingIndex);
    expect(approvalMenuIndex).toBeGreaterThan(utilityIndex);
    expect(approvalMenuIndex).toBeGreaterThan(fontSansIndex);
    expect(cssModuleIndex).toBeGreaterThan(utilityIndex);

    const headingRule = rules[headingIndex]!;
    const formControlRule = rules[formControlIndex]!;
    const utilityRule = rules[utilityIndex]!;
    const cssModuleRule = rules[cssModuleIndex]!;

    expect(enclosingLayer(headingRule)).toBeUndefined();
    expect(enclosingLayer(formControlRule)).toBeUndefined();
    expect(enclosingLayer(utilityRule)).toBeUndefined();
    expect(headingRule.selector).toContain(':scope');
    expect(hasWebShellScope(enclosingScope(headingRule))).toBe(true);
    expect(hasWebShellScope(enclosingScope(cssModuleRule))).toBe(true);
    expect(cssModuleRule.selector).toContain(':where(:scope).');
    expect(cssModuleRule.selector).not.toContain(
      ':where([data-web-shell-root][data-web-shell-shadcn]',
    );
    expect(cssModuleRule.selector).not.toContain(':is([data-web-shell-root]');

    const conflictingLayers: string[] = [];
    root.walkAtRules('layer', (atRule) => {
      if (
        ['theme', 'base', 'components', 'utilities'].includes(atRule.params)
      ) {
        conflictingLayers.push(atRule.params);
      }
    });
    expect(conflictingLayers).toEqual([]);
  });

  it('keeps the iOS input size rule scoped and unlayered in shared CSS', () => {
    const css = postcss.parse(readInjectedCss(readTranscriptBundle()));
    const rules: Rule[] = [];
    css.walkAtRules('supports', (supports) => {
      if (!/^\(-webkit-touch-callout:\s*none\)$/.test(supports.params)) return;
      supports.walkAtRules('media', (media) => {
        expect(media.params.replace(/\s+/g, '')).toBe(
          '(hover:none)and(pointer:coarse)',
        );
        media.walkRules((rule) => rules.push(rule));
      });
    });

    expect(rules).toHaveLength(1);
    const rule = rules[0]!;
    expect(enclosingLayer(rule)).toBeUndefined();
    expect(rule.selector).toContain(':scope');
    expect(hasWebShellScope(enclosingScope(rule))).toBe(true);
    for (const field of [
      'input:is(:not([type])',
      'textarea',
      '[contenteditable',
      '[data-composer] .cm-content',
      '[data-composer] .cm-line',
    ]) {
      expect(rule.selector).toContain(field);
    }
    expect(
      rule.nodes.some(
        (node) =>
          node.type === 'decl' &&
          node.prop === 'font-size' &&
          node.value.replace(/\s+/g, '') ===
            'max(16px,var(--web-shell-text-base,14px))',
      ),
    ).toBe(true);
  });

  it('removes the transcript width cap from fullscreen panels', () => {
    let fullscreenRule: Rule | undefined;
    postcss.parse(readInjectedCss()).walkRules((rule) => {
      if (
        rule.selector.includes('panelFullscreen') &&
        rule.nodes.some(
          (node) =>
            node.type === 'decl' &&
            node.prop === '--chat-content-width' &&
            node.value === '100%',
        )
      ) {
        fullscreenRule = rule;
      }
    });

    expect(fullscreenRule).toBeDefined();
    expect(fullscreenRule?.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'decl',
          prop: '--chat-responsive-content-width',
          value: '100%',
        }),
      ]),
    );
    expect(fullscreenRule?.selector).toMatch(
      /\._panelFullscreen_[A-Za-z0-9_]+$/,
    );
    expect(fullscreenRule?.selector).not.toContain('panelDrawer');
    expect(fullscreenRule?.selector).not.toContain(':not(');
  });

  it('prefixes global CSS registrations and animations', () => {
    const unscoped: string[] = [];
    postcss.parse(readInjectedCss()).walkAtRules((atRule) => {
      const name = atRule.name.toLowerCase();
      if (
        name.endsWith('keyframes') &&
        !atRule.params.startsWith('qwen-web-shell-')
      ) {
        unscoped.push(`@${atRule.name} ${atRule.params}`);
      }
      if (
        name === 'property' &&
        !atRule.params.startsWith('--qwen-web-shell-')
      ) {
        unscoped.push(`@property ${atRule.params}`);
      }
    });
    expect(unscoped).toEqual([]);
  });

  it('disables vaul drawer and overlay animations under prefers-reduced-motion inside the Web Shell scope', () => {
    const matched: Rule[] = [];
    postcss.parse(readInjectedCss()).walkAtRules('media', (atRule) => {
      if (!/prefers-reduced-motion:\s*reduce/.test(atRule.params)) return;
      atRule.walkRules((rule) => {
        if (
          hasWebShellScope(enclosingScope(rule)) &&
          rule.selector.includes('[data-vaul-drawer]') &&
          rule.selector.includes('[data-vaul-overlay]')
        ) {
          matched.push(rule);
        }
      });
    });

    expect(matched.length).toBeGreaterThan(0);
    expect(
      matched.some(
        (rule) =>
          rule.nodes.some(
            (node) =>
              node.type === 'decl' &&
              node.prop === 'animation' &&
              node.value === 'none' &&
              node.important,
          ) &&
          rule.nodes.some(
            (node) =>
              node.type === 'decl' &&
              node.prop === 'transition' &&
              node.value === 'none' &&
              node.important,
          ),
      ),
    ).toBe(true);
  });

  it('disables animations, transitions, and smooth scrolling under prefers-reduced-motion inside the Web Shell scope', () => {
    const matched: Rule[] = [];
    postcss.parse(readInjectedCss()).walkAtRules('media', (atRule) => {
      if (!/prefers-reduced-motion:\s*reduce/.test(atRule.params)) return;
      atRule.walkRules((rule) => {
        if (
          hasWebShellScope(enclosingScope(rule)) &&
          rule.selector.includes(':scope *') &&
          /:?:before/.test(rule.selector) &&
          /:?:after/.test(rule.selector)
        ) {
          matched.push(rule);
        }
      });
    });

    expect(matched.length).toBeGreaterThan(0);
    expect(
      matched.some(
        (rule) =>
          rule.nodes.some(
            (node) =>
              node.type === 'decl' &&
              node.prop === 'animation' &&
              node.value === 'none' &&
              node.important,
          ) &&
          rule.nodes.some(
            (node) =>
              node.type === 'decl' &&
              node.prop === 'transition' &&
              node.value === 'none' &&
              node.important,
          ) &&
          rule.nodes.some(
            (node) =>
              node.type === 'decl' &&
              node.prop === 'scroll-behavior' &&
              node.value === 'auto' &&
              node.important,
          ),
      ),
    ).toBe(true);
  });

  it('ships the ::selection highlight for message content in the lib bundle (#8214)', () => {
    // The defensive ::selection rule must reach embedded deployments -
    // i.e. it must be in the component-scoped CSS injected into dist/index.js,
    // not only the standalone app's standalone.css. Asserting the rule is
    // present and scoped under the WebShell root pins the lib-bundle fix.
    let matched: Rule | undefined;
    postcss.parse(readInjectedCss()).walkRules((rule) => {
      // Match the effect (selectable rows get a ::selection rule scoped to
      // the WebShell root), not the exact notation - a maintainer changing
      // `background` to `background-color` (the CSS Pseudo-Elements-4 name)
      // should not break this pin while the e2e one stays green.
      if (
        rule.selector.includes('[data-user-selectable]') &&
        rule.selector.includes('::selection')
      ) {
        matched = rule;
      }
    });
    expect(
      matched,
      '::selection rule for [data-user-selectable] missing from lib bundle',
    ).toBeDefined();
    expect(hasWebShellScope(enclosingScope(matched!))).toBe(true);
    expect(
      matched?.nodes.some(
        (n) =>
          n.type === 'decl' &&
          (n.prop === 'background' || n.prop === 'background-color'),
      ),
    ).toBe(true);
  });

  it('ships self-contained KaTeX styles and fonts for embedded transcripts', () => {
    const css = readInjectedCss();
    const root = postcss.parse(css);
    let mathmlRule: Rule | undefined;
    let hasInlineFont = false;

    root.walkRules((rule) => {
      if (rule.selector.includes('.katex-mathml')) {
        mathmlRule = rule;
      }
    });
    root.walkAtRules('font-face', (atRule) => {
      if (
        atRule.nodes?.some(
          (node) =>
            node.type === 'decl' &&
            node.prop === 'src' &&
            node.value.includes('data:font/woff2;base64,'),
        )
      ) {
        hasInlineFont = true;
      }
    });

    expect(hasWebShellScope(enclosingScope(mathmlRule!))).toBe(true);
    expect(hasInlineFont).toBe(true);
  });
});

describe('build artifact — Live Voice capture worklet', () => {
  // audioWorklet.addModule() is subject to the Web Shell CSP (`script-src
  // 'self'`, no `data:` or `blob:`). At ~2 KB the worklet is under Vite's
  // inline limit, and an inlined module fails to load — silently, because the
  // client then falls back to the deprecated main-thread capture node. No
  // unit test can see that; only the emitted files can.
  const ASSETS_DIR = resolve(DIST_DIR, 'assets');

  it('ships the worklet as a same-origin file in the app build', () => {
    const emitted = readdirSync(ASSETS_DIR).filter((fileName) =>
      /^capture-worklet-.+\.js$/.test(fileName),
    );
    expect(emitted).toHaveLength(1);
    const source = readFileSync(resolve(ASSETS_DIR, emitted[0]!), 'utf8');
    expect(source).toContain("registerProcessor('qwen-live-capture'");
    // Loaded as a classic module by the audio thread: nothing to resolve.
    expect(source).not.toMatch(/^\s*import\s/m);
  });

  it('references that file from the app bundle, not an inlined data: URL', () => {
    const appJavascript = readdirSync(ASSETS_DIR)
      .filter((fileName) => fileName.endsWith('.js'))
      .map((fileName) => readFileSync(resolve(ASSETS_DIR, fileName), 'utf8'))
      .join('\n');
    expect(appJavascript).toMatch(/assets\/capture-worklet-[^"'`]+\.js/);
    expect(appJavascript).not.toContain(
      // base64 of the worklet's licence header, i.e. the module inlined
      'data:text/javascript;base64,LyoqCiAqIEBsaWNlbnNl',
    );
  });
});

describe('build artifact — standalone PWA', () => {
  it('emits a classic root service worker tied to the package version', () => {
    const worker = readFileSync(SERVICE_WORKER_DIST_PATH, 'utf8');
    const packageJson = JSON.parse(
      readFileSync(resolve(__dirname, '../package.json'), 'utf8'),
    ) as { version: string };

    expect(worker).not.toMatch(/^\s*(?:import|export)\b/m);
    expect(worker).not.toContain('import.meta');
    expect(worker).toContain('qwen-code-shell-v1-');
    expect(worker).toContain(JSON.stringify(packageJson.version));
  });
});

describe('build artifact — transcript entry (#11031)', () => {
  // `@qwen-code/web-shell/transcript` exists so the self-contained
  // `/export html` document renderer can bundle the read-only transcript
  // without the interactive shell. Nothing here is enforced by tree shaking:
  // the package root injects its stylesheet as a top-level side effect, which
  // no bundler can drop, so the boundary has to be a real entry point.
  it('excludes strict daemon hooks from the transcript', () => {
    const bundle = readTranscriptBundle();
    expect(bundle).not.toContain('useDaemonActions must be used within');
    expect(bundle).not.toContain('useDaemonConnection must be used within');
    expect(bundle).not.toContain('useDaemonWorkspace must be used within');
  });

  it('does not pull the editor stack into the transcript entry', () => {
    // Import specifiers of externals survive minification verbatim, so their
    // absence is a reliable signal that the module never entered the graph.
    // The signal lives in the JS only: injectCssModules (vite.lib.config.ts)
    // prepends the stylesheet as a single-line `__qwenWebShellCss` constant,
    // and Tailwind v4 compiles classes from every scanned source file rather
    // than this entry's graph, so the CSS carries e.g. drawer.tsx's
    // `data-[vaul-drawer-direction=…]` selectors even though no transcript JS
    // imports vaul. Guard the JS remainder; if the injection shape changes
    // the replace() is a no-op and these checks fail loudly, not falsely.
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toContain('@codemirror/');
    expect(js).not.toContain('"codemirror"');
    expect(js).not.toContain('vaul');
  });

  it('keeps Managed tool-detail transport out of the transcript entry', () => {
    expect(readPackageJavascript()).toContain('/tool-details/get');
    expect(readPackageJavascript()).toContain('/tool-details/batch-get');
    expect(readTranscriptBundle()).not.toContain('/tool-details/get');
    expect(readTranscriptBundle()).not.toContain('/tool-details/batch-get');
  });

  it('keeps Managed MCP management transport and copy out of the transcript entry', () => {
    const transcript = readTranscriptBundle();
    const packaged = readPackageJavascript();
    for (const content of [
      '/session-mcp/management/submit',
      'Choose an exact definition published for this Runtime and Workspace.',
      '原命令仍需确认，请先查询该命令，再开始其他修改。',
    ]) {
      expect(packaged).toContain(content);
      expect(transcript).not.toContain(content);
    }
  });

  it('keeps artifact-library copy and lookups in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toMatch(/["'`]managed\.artifactLibrary\./);
    expect(js).not.toMatch(/["'`]workspaceArtifactLibrary\./);
    expect(js).not.toContain(
      'No artifacts have been produced in this workspace yet.',
    );
    expect(js).not.toContain('此工作区还没有产出产物。');
    expect(js).not.toContain('В этом Workspace ещё нет артефактов.');
    const interactive = readPackageJavascript();
    expect(interactive).toContain('managed.artifactLibrary.title');
    expect(interactive).toContain('workspaceArtifactLibrary.title');
    expect(interactive).toContain('Artifact library');
    expect(interactive).toContain('产物库');
    expect(interactive).toContain('Библиотека артефактов');
  });

  it('keeps workspace mutations out of the read-only transcript entry', () => {
    const transcript = readTranscriptBundle();
    const packaged = readPackageJavascript();
    for (const method of [
      'writeWorkspaceFile',
      'createWorkspaceDirectory',
      'deleteWorkspaceDirectory',
      'deleteWorkspaceFile',
      'uploadWorkspaceFile',
    ]) {
      expect(packaged).toContain(method);
      expect(transcript).not.toContain(method);
    }
    expect(transcript).toContain('dirList');
  });

  it('keeps selection copying and its converter out of the transcript entry', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toContain('data-selection-copy-math');
    expect(js).not.toContain('selectionCopyListWrapper');
  });

  it('excludes Files-only messages from the transcript entry', () => {
    const bundle = readTranscriptBundle();
    for (const key of [
      'files.description',
      'files.reloadUnavailable',
      'files.sourceTooLarge',
    ] as const)
      expect(bundle).not.toContain(FILES_MESSAGES_EN[key]);
    for (const key of Object.keys(FILES_MESSAGES_EN)) {
      expect(bundle).not.toContain(`"${key}"`);
      expect(bundle).not.toContain(`'${key}'`);
    }
  });

  it('keeps Channel events page messages in the interactive entry only', () => {
    expect(readTranscriptBundle()).not.toMatch(/["'`]channelEvents\./);
    const interactive = readPackageJavascript();
    expect(interactive).toContain('channelEvents.emptyDescription');
    expect(interactive).toContain(
      'Events appear as soon as a Channel polls, receives a message, or publishes a reply.',
    );
  });

  it('keeps sidebar Activity messages in the interactive entry only', () => {
    expect(readTranscriptBundle()).not.toMatch(/["'`]activity\./);
    const interactive = readPackageJavascript();
    expect(interactive).toContain('activity.archiveRunning');
    expect(interactive).toContain(
      'Running work in these conversations will stop. Undo restores conversations but does not restart work.',
    );
  });

  it('keeps AUTO approval, mobile composer and local-files blocker copy in the interactive entry only', () => {
    const transcript = readTranscriptBundle();
    const interactive = readPackageJavascript();
    const en = getTranslator('en');
    expect(transcript).not.toContain('approval.autoMode.');
    for (const key of [
      'approval.autoMode.external_read',
      'composerMobile.tapOrHold',
      'localFiles.blocker.mobileUnsupported',
      'localFiles.blocker.mobileInsecureContext',
    ] as const) {
      expect(transcript).not.toContain(`"${key}"`);
      expect(transcript).not.toContain(`'${key}'`);
      expect(interactive).toContain(key);
      const values = [en(key), ZH[key]].filter(
        (value): value is string => typeof value === 'string',
      );
      expect(values).toHaveLength(2);
      for (const value of values) {
        expect(value).not.toBe(key);
        expect(transcript).not.toContain(value);
        expect(interactive).toContain(value);
      }
    }
    // The desktop insecure-context entry shares the catalog, so its presence
    // shows the absence above is the transcript prune rather than a missing
    // local-files dictionary.
    expect(transcript).toContain('localFiles.blocker.insecureContext');
  });

  it('keeps first-task welcome copy in the interactive entry only', () => {
    const transcript = readTranscriptBundle();
    const interactive = readPackageJavascript();
    const en = getTranslator('en');
    for (const key of [
      'welcome.explore',
      'welcome.explorePrompt',
      'welcome.run',
      'welcome.runPrompt',
    ] as const) {
      expect(transcript).not.toContain(`"${key}"`);
      expect(transcript).not.toContain(`'${key}'`);
      expect(interactive).toContain(key);
      const values = [en(key), ZH[key]].filter(
        (value): value is string => typeof value === 'string',
      );
      expect(values).toHaveLength(2);
      for (const value of values) {
        expect(value).not.toBe(key);
        expect(transcript).not.toContain(value);
        expect(interactive).toContain(value);
      }
    }
    // Sibling welcome keys stay: only the first-task suggestions are pruned.
    expect(transcript).toContain('welcome.taskSuggestions');
  });

  it('keeps Usage & Time copy and lookups in the interactive entry only', () => {
    expect(readTranscriptBundle()).not.toMatch(/["'`]tokenUsage\./);
    const interactive = readPackageJavascript();
    expect(interactive).toContain('tokenUsage.inputWithCacheRate');
    expect(interactive).toContain('Failed to load usage.');
    expect(interactive).toContain('用量加载失败。');
    expect(interactive).toContain('الاستخدام والوقت');
    expect(interactive).toContain('نسبة التخزين المؤقت:');
  });

  it('keeps context compression mode copy and slash hints in the interactive entry only', () => {
    const transcript = readTranscriptBundle();
    expect(transcript).not.toMatch(/["'`]contextCompressionModes\./);
    expect(transcript).not.toContain('local.compressArgumentHint');
    const interactive = readPackageJavascript();
    expect(interactive).toContain('contextCompressionModes.addInstructions');
    expect(interactive).toContain('+ Add focus instructions (optional)');
    expect(interactive).toContain('+ 添加保留说明（可选）');
    expect(interactive).toContain('[保留重点说明]');
    expect(interactive).toContain(
      'contextCompressionModes.compressWithInstructions',
    );
  });

  it('carries no Live Voice strings and looks none up', () => {
    // vite.lib.config.ts swaps client/live/messages.ts for an empty stub in
    // this build, which keeps ~200 entries out of every exported document. It
    // is only safe while nothing in the bundle asks for one: a lookup here
    // would render as its key name. Key literals survive minification, so
    // their absence shows that no Live surface entered the graph — the app
    // itself may use them anywhere (the composer's add menu does).
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    const keys = Object.keys(LIVE_MESSAGES_EN);
    expect(keys.length).toBeGreaterThan(50);
    const present = keys.filter(
      (key) => js.includes(`"${key}"`) || js.includes(`'${key}'`),
    );
    expect(present).toEqual([]);
    expect(js).not.toContain('Talk in this browser');
  });

  it('keeps dictation strings in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toMatch(/["'`]voice\./);
    const interactive = readPackageJavascript();
    expect(interactive).toContain('voice.error.noModel');
    expect(interactive).toContain('Dismiss voice message');
    expect(interactive).toContain('当前工作区未配置语音模型。');
    expect(interactive).toContain('لم يتم تهيئة نموذج صوتي لمساحة العمل هذه.');
  });

  it('carries no collaboration strings and looks none up', () => {
    // Same arrangement as Live Voice: the collaboration dictionary is stubbed
    // in this build, which is only safe while no transcript surface asks for
    // one of its keys.
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    const keys = Object.keys(COLLAB_MESSAGES_EN);
    expect(keys.length).toBeGreaterThan(50);
    expect(
      keys.filter((key) => js.includes(`"${key}"`) || js.includes(`'${key}'`)),
    ).toEqual([]);
  });

  it('carries no Managed task-panel strings or lookups', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js.includes('managed.tasks.')).toBe(false);
  });

  it('keeps Managed deliverable panel copy in the interactive entry', () => {
    expect(readPackageJavascript()).toContain(
      'managed.deliverables.turnHistory',
    );
    expect(readTranscriptBundle()).not.toContain('managed.deliverables.');
  });

  it('keeps browser notification strings and lookups in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toContain('browserNotifications.');
    const interactive = readPackageJavascript();
    expect(interactive).toContain('browserNotifications.helpMac');
    expect(interactive).toContain('browserNotifications.approval');
    expect(interactive).toContain('Open System Settings → Notifications.');
    expect(interactive).toContain('浏览器（Chrome');
    expect(interactive).toContain('افتح إعدادات النظام ← الإشعارات.');
  });

  it('keeps read-aloud strings and controls in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toContain('readAloud.');
    const interactive = readPackageJavascript();
    expect(interactive).toContain('readAloud.play');
    expect(interactive).toContain('readAloud.settings.localOnly');
    expect(interactive).toContain('Прочитать вслух');
  });

  it('keeps interactive-only Arabic copy out of the transcript entry', () => {
    const transcript = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    const interactive = readPackageJavascript();
    // Transcript-reachable Arabic must survive the split: stubbing
    // ar-transcript.ts would strip the exported document's UI copy while
    // the absence assertions below still pass.
    expect(transcript).toContain(AR_TRANSCRIPT_MESSAGES['footnotes.preview']);
    const transcriptCatalog: Record<string, unknown> = AR_TRANSCRIPT_MESSAGES;
    const interactiveCatalog: Record<string, unknown> = AR_INTERACTIVE_MESSAGES;
    for (const key of [
      'shell.card.aborted',
      'shell.card.timedOut',
      'shell.card.failed',
      'shell.card.exitCode',
      'shell.card.rerun',
      'shell.card.edit',
      'shell.card.stop',
      'shell.card.openTerminal',
      'shell.card.expand',
      'shell.card.collapse',
      'shell.card.copyOutput',
    ]) {
      expect(transcriptCatalog[key]).toBeDefined();
      expect(interactiveCatalog[key]).toBeUndefined();
    }
    for (const value of [
      AR_TRANSCRIPT_MESSAGES['shell.card.rerun'],
      AR_TRANSCRIPT_MESSAGES['shell.card.edit'],
      AR_TRANSCRIPT_MESSAGES['shell.card.stop'],
      AR_TRANSCRIPT_MESSAGES['shell.card.openTerminal'],
      AR_TRANSCRIPT_MESSAGES['shell.card.expand'],
      AR_TRANSCRIPT_MESSAGES['shell.card.collapse'],
      AR_TRANSCRIPT_MESSAGES['shell.card.copyOutput'],
    ]) {
      expect(typeof value).toBe('string');
      expect(transcript).toContain(value as string);
    }
    expect(Object.keys(AR_INTERACTIVE_MESSAGES).length).toBeGreaterThan(500);
    for (const key of [
      'subscription.entryDescription',
      'goals.subtitle',
    ] as const) {
      const value = AR_INTERACTIVE_MESSAGES[key];
      expect(typeof value).toBe('string');
      expect(transcript).not.toContain(value as string);
      expect(interactive).toContain(value as string);
    }
  });

  it('keeps remote Workspace registration copy in the interactive entry', () => {
    expect(readPackageJavascript()).toContain('managed.remoteWorkspaceAdd');
    expect(readTranscriptBundle()).not.toContain('managed.remoteWorkspace');
  });

  it('carries no settings strings and looks none up', () => {
    // Same contract as the Live Voice stub above, for
    // client/settings/messages.ts: a settings.* lookup here would render as
    // its key name, and a settings.* entry left in i18n.tsx would ship in
    // every exported document.
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toMatch(/["'`]settings\./);
  });

  it('keeps hooks-management copy in the interactive entry only', () => {
    const transcript = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    const interactive = readPackageJavascript();
    expect(interactive).toContain('workspaceHooks.deleteConfirm');
    expect(interactive).toContain('Manage hooks');
    expect(transcript).not.toContain('workspaceHooks.');
    expect(transcript).not.toContain('hooks.manage');
    expect(transcript).not.toContain('Manage hooks');
  });

  it('keeps MCP App message review strings in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toMatch(/["'`]mcpApp\.message\./);
    const interactive = readPackageJavascript();
    expect(interactive).toContain('mcpApp.message.title');
    expect(interactive).toContain('Review App message');
    expect(interactive).toContain('审阅 App 消息');
  });

  it('keeps font-scale control strings in the interactive entry only', () => {
    const transcript = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(transcript).not.toMatch(/["'`]fontScale\./);
    expect(transcript).not.toContain('Readable conversation headings');
    expect(transcript).not.toContain('清晰易读的对话标题');
    const interactive = readPackageJavascript();
    expect(interactive).toContain('fontScale.preview.heading');
    expect(interactive).toContain('Readable conversation headings');
    expect(interactive).toContain('清晰易读的对话标题');
  });

  it('keeps trajectory chrome strings in the interactive entry only', () => {
    const js = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    expect(js).not.toMatch(
      /["'`]trajectory\.(filter|window|summary|pill|boundary|about)\./,
    );
    expect(readPackageJavascript()).toContain('trajectory.window.return');
    expect(readPackageJavascript()).toContain('trajectory.pill.live');
    expect(readPackageJavascript()).toContain('trajectory.filter.search');
    expect(readPackageJavascript()).toContain('Search loaded records');
  });

  it('keeps the Russian and Traditional Chinese catalogs in the interactive entry only', () => {
    const transcript = readTranscriptBundle().replace(
      /^const __qwenWebShellCss=[^\n]*\n/,
      '',
    );
    const interactive = readPackageJavascript();
    expect(interactive).toContain('Что вы хотите сделать?');
    expect(interactive).toContain('Недельный лимит кредитов исчерпан');
    expect(interactive).toContain('Вас @упомянули в комментарии');
    expect(interactive).toContain('週額度已用完');
    expect(transcript).not.toContain('Что вы хотите сделать?');
    expect(transcript).not.toContain('Недельный лимит кредитов исчерпан');
    expect(transcript).not.toContain('Вас @упомянули в комментарии');
    expect(transcript).not.toContain('週額度已用完');
  });

  it('loads translated catalogs outside the interactive entry static import graph', () => {
    const interactive = readPackageJavascript();
    const startup = readStaticJavascript(DIST_PATH);
    const translations = [
      '周额度已用完',
      '週額度已用完',
      'Недельный лимит кредитов исчерпан',
      'ما الذي تود فعله؟',
      'معاينة المرجع',
    ];
    expect(translations.filter((copy) => !interactive.includes(copy))).toEqual(
      [],
    );
    expect(translations.filter((copy) => startup.includes(copy))).toEqual([]);
  });

  it('still carries what a transcript actually renders', () => {
    const bundle = readTranscriptBundle();
    expect(bundle).toContain('react-markdown');
    expect(bundle).toContain('WebShellTranscript');
  });

  it('injects its stylesheet under its own entry key', () => {
    // Separate rollup runs produce different stylesheets per entry, so the
    // injection guard is keyed per entry — a shared key would let whichever
    // entry loaded first suppress the other's rules.
    expect(readBundle()).toContain('data-qwen-web-shell-entry="index"');
    expect(readTranscriptBundle()).toContain(
      'data-qwen-web-shell-entry="transcript"',
    );
    // Both keep the shared marker that shadow-root style adoption reads.
    expect(readTranscriptBundle()).toContain(
      's.dataset.qwenWebShell="component"',
    );
  });

  it('keeps KaTeX border overrides after Tailwind preflight', () => {
    for (const bundle of [readBundle(), readTranscriptBundle()]) {
      const rules: Rule[] = [];
      postcss
        .parse(readInjectedCss(bundle))
        .walkRules((rule) => rules.push(rule));
      const preflightIndex = rules.findIndex(
        (rule) =>
          hasWebShellScope(enclosingScope(rule)) &&
          rule.selector.includes(':scope') &&
          rule.selector.includes('::backdrop') &&
          rule.nodes.some(
            (node) =>
              node.type === 'decl' &&
              node.prop === 'border-color' &&
              node.value === 'var(--border)',
          ),
      );
      const katexIndex = rules.findIndex(
        (rule) =>
          rule.selector.includes('.katex *') &&
          rule.nodes.some(
            (node) =>
              node.type === 'decl' &&
              node.prop === 'border-color' &&
              node.value === 'currentColor',
          ),
      );

      expect(preflightIndex).toBeGreaterThanOrEqual(0);
      expect(rules[preflightIndex]?.selectors).toContain(':scope ::backdrop');
      expect(katexIndex).toBeGreaterThan(preflightIndex);
    }
  });

  it('keeps the table-controls transcript stub mapped and its English lookups resolvable', () => {
    // EnhancedMarkdownTable stays in the transcript bundle, so emptying the
    // English catalog too would render `markdownTable.controls.*` literally.
    const config = readFileSync(
      resolve(__dirname, '../vite.lib.config.ts'),
      'utf8',
    );
    expect(config).toContain(
      "'./client/components/messages/markdown-table-controls-messages.ts'",
    );
    expect(config).toContain(
      "'./client/components/messages/markdown-table-controls-messages.transcript-stub.ts'",
    );

    const transcript = readTranscriptBundle();
    for (const value of [
      'Search table',
      'No rows match the search.',
      'Clear all filters',
    ]) {
      expect(transcript).toContain(value);
    }
    // The other locales stay out of every exported document.
    expect(transcript).not.toContain('搜索表格…');
    expect(transcript).not.toContain('沒有符合搜尋條件的行。');
    expect(transcript).not.toContain('ابحث في الجدول…');
    // Each stub pair needs its own two-item array: a merged entry destructures
    // only the first pair and silently leaves the other module unstubbed.
    expect(transcript).not.toContain(
      'Fold sub-sessions under their parent session within each workspace',
    );

    const interactive = readPackageJavascript();
    expect(interactive).toContain('搜索表格…');
    expect(interactive).toContain('Нет строк, соответствующих поиску.');
  });

  it('keeps the active side-task list error out of the transcript bundle', () => {
    const transcript = readTranscriptBundle();
    expect(transcript).not.toContain('Could not load active side tasks');
    expect(transcript).not.toContain('活动侧边任务加载失败');
    const interactive = readPackageJavascript();
    expect(interactive).toContain('Could not load active side tasks');
    expect(interactive).toContain('活动侧边任务加载失败');
  });

  it('keeps image-proxy-auth stubbed in the transcript bundle so tldts stays in interactive only', () => {
    const transcript = readTranscriptBundle();
    expect(transcript).not.toContain('evervault');
    expect(transcript).not.toContain('allowPrivateDomains');

    const interactive = readPackageJavascript();
    expect(interactive).toContain('allowPrivateDomains');
  });

  it('keeps all eight CI zero-daemon bundle-gate markers alive in the built daemon package', () => {
    const daemonBundle = readPackageJavascript();
    for (const marker of [
      'DaemonSessionProvider',
      'DaemonWorkspaceProvider',
      'useDaemonWorkspace must be used within',
      'The daemon is unavailable. Automatic refresh is paused.',
      '__qwenWebShellDaemonWorkspaceProviderCopies',
      'DaemonUnavailableError',
      'web-shell:mcp-status:v1:',
      'web-shell:tasks-status:v1:',
    ]) {
      expect(daemonBundle).toContain(marker);
    }
  });
});
