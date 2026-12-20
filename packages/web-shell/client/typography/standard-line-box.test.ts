import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';
import { computeTypographyTokens, type TypographyTokens } from './font-scale';

/**
 * §3.4 of docs/design/web-shell-font-scale-core.md promises every converted
 * line box stays within 0.001px of its original height at the standard preset.
 * Fixed `px` line heights had to become unitless ratios so they scale; each
 * ratio is derived as `original line box / font size`, and this table pins the
 * two inputs and the original height together so a later retune of either
 * operand cannot move the standard-preset line box unnoticed.
 */
const COMPONENTS_DIR = new URL('../components/', import.meta.url);
const GLOBALS_CSS = fileURLToPath(
  new URL('../styles/globals.css', import.meta.url),
);
const STANDARD_TOKENS = computeTypographyTokens(1);

const TOKEN_FIELD_BY_CSS_VAR: Record<string, keyof TypographyTokens> = {
  '--web-shell-text-3xs': 'text3xs',
  '--web-shell-text-2xs': 'text2xs',
  '--web-shell-text-xs': 'textXs',
  '--web-shell-text-sm': 'textSm',
  '--web-shell-text-base': 'textBase',
  '--web-shell-text-md': 'textMd',
  '--web-shell-text-lg': 'textLg',
  '--web-shell-text-code': 'textCode',
};

type RatioEntry = [
  selector: string,
  fontPx: number,
  ratio: number,
  originalPx: number,
  declaresFontSize?: boolean,
];

const RATIO_ENTRIES: Array<[string, RatioEntry[]]> = [
  [
    'ChatEditor.module.css',
    [
      [
        ':global([data-web-shell-toolbar-popover][data-web-shell-mode-popover]) .dropdownItem',
        13,
        1.38462,
        18,
      ],
      [
        ':global([data-web-shell-toolbar-popover][data-web-shell-mode-popover]) .dropdownItemLabel',
        13,
        1.38462,
        18,
      ],
      ['.atItemLabel, .atItemSubtitle', 13, 1.38462, 18],
      ['.dropdownEmpty', 13, 1.38462, 18],
      [
        ':global([data-web-shell-slash-menu][data-web-shell-mobile-slash-menu]) .slashDescription',
        11,
        1.45455,
        16,
      ],
      ['.slashDetailExtensionLabel', 11, 1.45455, 16],
      ['.slashDetailExtensionName', 11, 1.45455, 16],
      ['.slashDetailText', 12, 1.58334, 19],
      ['.slashDescription', 12, 1.66667, 20],
      ['.atItemDescription', 12, 1.33334, 16],
      ['.modelSectionTitle', 12, 1.66667, 20],
      ['.slashDetailCommand', 14, 1.42858, 20],
      ['.slashCommand', 14, 1.57143, 22],
      ['.dropdownItem', 14, 1.57143, 22],
      ['.dropdownItemLabel', 14, 1.57143, 22],
      ['.fileChipTitle', 14, 1.42858, 20],
      [
        ':global([data-web-shell-toolbar-popover][data-web-shell-mode-popover]) .dropdownItemDesc',
        13,
        1.23077,
        16,
      ],
      ['.atTab, .atTabScrollButton', 12, 1.5, 18],
      ['.atSearchInput', 12, 1.5, 18],
      ['.fileChipMeta', 12, 1.5, 18],
      ['.fileChipExpand', 12, 1.5, 18],
      [
        '.modelPickerContent :global([data-web-shell-model-new])',
        12,
        1.83334,
        22,
        false,
      ],
      [
        ":global([data-web-shell-model-pricing] [aria-current='time']) em",
        12,
        1.66667,
        20,
        false,
      ],
      [':global([data-web-shell-model-pricing])', 14, 1.42858, 20],
      ['.shellPrefix', 14, 1.6, 22.4],
      ['.editorArea .cm-content', 14, 1.6, 22.4],
      ['.mobileTextarea', 16, 1.6, 25.6],
      ['.mobileExpandedTextarea', 16, 1.5, 24],
    ],
  ],
  [
    'WebShellSidebar.module.css',
    [
      ['.groupColorError', 11, 1.45455, 16],
      ['.workspacePickerLabel', 12, 1.33334, 16],
      ['.sessionDetailsTooltip', 12, 1.66667, 20],
      ['.sessionSearchSnippet', 12, 1.33334, 16],
      ['.sessionAttention', 11, 1.5, 16.5],
      ['.sessionContinuation', 11, 1.5, 16.5],
      [
        '.sessionSecondaryMeta .sessionAttention, .sessionSecondaryMeta .sessionContinuation',
        11,
        1.63637,
        18,
      ],
      ['.sessionWorktreeBadge', 11, 1.63637, 18],
      ['.secondaryButton, .dangerButton', 12, 1.66667, 20],
      ['.archivedCardTime', 12, 1.33334, 16],
      ['.brandName, .sectionHeader', 18, 1.11112, 20],
      ['.sectionTitle', 14, 1.42858, 20],
      ['.projectRow', 14, 1.57143, 22],
      ['.sessionGroupHeader', 13, 1.53847, 20],
      ['.sessionText', 13, 1.53847, 20],
      ['.detailedRow .sessionText', 13, 1.38462, 18, false],
      [
        '.sidebar[data-action-sheet] .detailedRow:not(:has(.sessionTreeToggle)) .sessionText',
        13,
        1.23077,
        16,
        false,
      ],
      ['.searchInput', 13, 1.53847, 20],
      ['.groupMenuItem', 13, 1.53847, 20],
      ['.confirmDescription', 14, 1.57143, 22],
      ['.dialogInput', 13, 1.53847, 20],
      ['.actionMenuItem', 13, 1.53847, 20],
      ['.archivedCardTitle', 14, 1.42858, 20],
      ['.showAllSessions', 12, 1.5, 18],
      ['.dialogSelect', 12, 1.5, 18],
      ['.notice, .retry', 12, 1.5, 18],
      ['.fieldStack', 12, 1.5, 18],
      ['.groupHexField', 12, 1.5, 18],
    ],
  ],
  [
    'UserMessage.module.css',
    [
      ['.chatBubble', 14, 1.5, 21],
      ['.scheduledTaskPrompt', 14, 1.55, 21.7],
    ],
  ],
  [
    'AssistantMessage.module.css',
    [
      ['.thinkingBody', 13, 1.5, 19.5],
      ['.translationContent', 14, 1.55, 21.7],
      ['.contentBody pre', 14, 1.6, 22.4],
    ],
  ],
  ['Markdown.module.css', [['.content', 14, 1.6, 22.4]]],
  [
    'ShellHistoryQuickStrip.module.css',
    [
      ['.item', 12, 1.5, 18],
      [':global([data-web-shell-mobile-composer]) .item', 13, 1.38462, 18],
    ],
  ],
];

const TOLERANCE_PX = 0.001;

const FILE_PATHS: Record<string, string> = {
  'ChatEditor.module.css': 'ChatEditor.module.css',
  'WebShellSidebar.module.css': 'sidebar/WebShellSidebar.module.css',
  'WorkspaceSection.module.css': 'sidebar/WorkspaceSection.module.css',
  'UserMessage.module.css': 'messages/UserMessage.module.css',
  'AssistantMessage.module.css': 'messages/AssistantMessage.module.css',
  'Markdown.module.css': 'messages/Markdown.module.css',
  'EnhancedMarkdownTable.module.css':
    'messages/EnhancedMarkdownTable.module.css',
  'ShellHistoryQuickStrip.module.css':
    'composer/ShellHistoryQuickStrip.module.css',
};

function readRules(
  fileName: string,
): Map<string, Array<Record<string, string>>> {
  const relativePath = FILE_PATHS[fileName] ?? fileName;
  const css = readFileSync(
    fileURLToPath(new URL(relativePath, COMPONENTS_DIR)),
    'utf8',
  );
  const rules = new Map<string, Array<Record<string, string>>>();
  postcss.parse(css).walkRules((rule) => {
    const sel = rule.selectors
      .map((selector) => selector.replace(/\s+/g, ' ').trim())
      .join(', ');
    const decls: Record<string, string> = {};
    rule.each((node) => {
      if (node.type === 'decl') {
        decls[node.prop] = node.value.replace(/\s+/g, ' ').trim();
      }
    });
    rules.set(sel, [...(rules.get(sel) ?? []), decls]);
  });
  return rules;
}

function tokenStandardPx(token: string): number | null {
  const field = TOKEN_FIELD_BY_CSS_VAR[token];
  if (!field) return null;
  const value = STANDARD_TOKENS[field];
  return typeof value === 'string' ? Number.parseFloat(value) : null;
}

function baselinePx(value: string | undefined): number | null {
  if (!value) return null;
  const viaToken = value.match(
    /^var\(\s*(--web-shell-text-[\w-]+)\s*,\s*(?:[\d.]+px|calc\(\s*[\d.]+px\s*\*\s*var\(\s*--web-shell-font-scale\s*,\s*1\s*\)\s*\))\s*\)$/,
  );
  if (viaToken) return tokenStandardPx(viaToken[1]!);
  const viaCalcToken = value.match(
    /^calc\(var\((--web-shell-text-[\w-]+),\s*[\d.]+px\)\s*\*\s*([\d.]+)\)$/,
  );
  if (viaCalcToken) {
    const base = tokenStandardPx(viaCalcToken[1]!);
    return base === null ? null : base * Number(viaCalcToken[2]);
  }
  const viaMax = value.match(/^max\(([\d.]+)px,\s*(.+)\)$/);
  if (viaMax) {
    const inner = baselinePx(viaMax[2]);
    return inner === null ? null : Math.max(Number(viaMax[1]), inner);
  }
  const viaPx = value.match(/^([\d.]+)px$/);
  return viaPx ? Number(viaPx[1]) : null;
}

function standardRatio(value: string | undefined): number | null {
  if (!value) return null;
  const bare = value.match(/^([\d.]+)$/);
  if (bare) return Number(bare[1]);
  const scaled = value.match(
    /^calc\(([\d.]+)\s*\*\s*var\(--web-shell-leading-scale,\s*1\)\)$/,
  );
  if (scaled) return Number(scaled[1]);
  const leadingBody = value.match(
    /^var\(--web-shell-leading-body,\s*([\d.]+)\)$/,
  );
  return leadingBody ? Number(leadingBody[1]) : null;
}

describe('standard preset line-box baseline', () => {
  it.each(RATIO_ENTRIES)(
    'keeps %s line boxes within 0.001px of their original height',
    (fileName, entries) => {
      const rules = readRules(fileName);
      for (const [
        selector,
        fontPx,
        ratio,
        originalPx,
        declaresFontSize = true,
      ] of entries) {
        const candidates = (rules.get(selector) ?? []).filter((decls) => {
          const fontMatches = declaresFontSize
            ? baselinePx(decls['font-size']) === fontPx
            : decls['font-size'] === undefined;
          return fontMatches && standardRatio(decls['line-height']) === ratio;
        });
        expect(
          candidates.length,
          `${fileName} ${selector}: expected a rule declaring font-size ${fontPx}px and standard-preset leading ${ratio}`,
        ).toBeGreaterThan(0);
        const lineBox = fontPx * ratio;
        const delta = Number((lineBox - originalPx).toFixed(4));
        expect(
          delta,
          `${fileName} ${selector}: ${fontPx}px x ${ratio} = ${lineBox.toFixed(5)}px must not fall below original ${originalPx}px`,
        ).toBeGreaterThanOrEqual(0);
        expect(
          delta,
          `${fileName} ${selector}: ${fontPx}px x ${ratio} = ${lineBox.toFixed(5)}px vs original ${originalPx}px`,
        ).toBeLessThanOrEqual(TOLERANCE_PX);
      }
    },
  );

  it.each(Object.keys(FILE_PATHS))(
    'keeps every %s font-size token fallback equal to computeTypographyTokens(1)',
    (fileName) => {
      const rules = readRules(fileName);
      let checked = 0;
      for (const declarations of rules.values()) {
        for (const decls of declarations) {
          const value = decls['font-size'];
          if (!value) continue;
          const tokenPattern =
            /var\(\s*(--web-shell-text-[\w-]+)\s*,\s*(?:([\d.]+)px|calc\(\s*([\d.]+)px\s*\*\s*var\(--web-shell-font-scale,\s*1\)\s*\))\s*\)/g;
          for (const match of value.matchAll(tokenPattern)) {
            const expected = tokenStandardPx(match[1]!);
            expect(
              expected,
              `${fileName}: unknown typography token ${match[1]}`,
            ).not.toBeNull();
            expect(
              Number(match[2] ?? match[3]),
              `${fileName}: fallback for ${match[1]} drifted from computeTypographyTokens(1)`,
            ).toBe(expected);
            checked += 1;
          }
        }
      }
      expect(checked, `${fileName}: no token font-size found`).toBeGreaterThan(
        0,
      );
    },
  );

  it('keeps ShellHistoryQuickStrip chip line boxes proportional at larger font scales', () => {
    const rules = readRules('ShellHistoryQuickStrip.module.css');
    for (const selector of [
      '.item',
      ':global([data-web-shell-mobile-composer]) .item',
    ]) {
      const decls = (rules.get(selector) ?? []).find((candidate) =>
        candidate['font-size']?.includes('--web-shell-text-'),
      );
      expect(
        decls,
        `${selector} must declare a scaled font-size`,
      ).toBeDefined();
      const ratio = standardRatio(decls!['line-height']);
      expect(ratio, `${selector} line-height must be unitless`).not.toBeNull();
      const fontPx = baselinePx(decls!['font-size']);
      expect(
        fontPx,
        `${selector} font-size must use a known token`,
      ).not.toBeNull();
      const standardBox = fontPx! * ratio!;
      expect(standardBox).toBeGreaterThanOrEqual(18 - TOLERANCE_PX);
      expect(standardBox).toBeLessThanOrEqual(18 + TOLERANCE_PX);
      expect(fontPx! * 1.5 * ratio!).toBeGreaterThanOrEqual(
        18 * 1.5 - TOLERANCE_PX,
      );
    }
  });

  it('gives the details-popover title its own leading instead of inheriting the tooltip ratio', () => {
    // `.sessionDetailsTooltip` owns a 1.66667 ratio derived from its 12px font.
    // Without its own leading the 14px title inherits it and computes
    // 1.66667 x 14 = 23.38px where the original absolute line box was 20px.
    const decls = readRules('WebShellSidebar.module.css')
      .get('.sessionDetailsTitle')
      ?.find((candidate) => candidate['line-height']);
    expect(
      decls,
      '.sessionDetailsTitle must declare its own line-height',
    ).toBeDefined();
    const fontPx = baselinePx(decls?.['font-size']);
    const ratio = standardRatio(decls?.['line-height']);
    expect(fontPx).toBe(14);
    expect(ratio).not.toBeNull();
    expect(fontPx! * ratio!).toBeGreaterThanOrEqual(20);
    expect(fontPx! * ratio! - 20).toBeLessThanOrEqual(TOLERANCE_PX);
  });

  it('keeps the globals.css typography token defaults scale-aware', () => {
    const declarations = new Map<string, string>();
    postcss.parse(readFileSync(GLOBALS_CSS, 'utf8')).walkRules((rule) => {
      if (
        !rule.selector.includes('[data-web-shell-root]') ||
        rule.selector.includes('.dark')
      ) {
        return;
      }
      const hasScale = rule.nodes.some(
        (node) =>
          node.type === 'decl' && node.prop === '--web-shell-font-scale',
      );
      if (!hasScale) return;
      rule.each((node) => {
        if (node.type === 'decl') {
          declarations.set(node.prop, node.value.replace(/\s+/g, ' ').trim());
        }
      });
    });
    expect(declarations.get('--web-shell-font-scale')).toBe('1');
    for (const [cssVar, field] of Object.entries(TOKEN_FIELD_BY_CSS_VAR)) {
      expect(
        declarations.get(cssVar),
        `${cssVar} default must scale with --web-shell-font-scale`,
      ).toBe(
        `calc(${STANDARD_TOKENS[field]} * var(--web-shell-font-scale, 1))`,
      );
    }
  });
});
