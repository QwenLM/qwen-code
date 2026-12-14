import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

/**
 * §3.4 of docs/design/web-shell-font-scale-core.md promises every converted
 * line box stays within 0.001px of its original height at the standard preset.
 * Fixed `px` line heights had to become unitless ratios so they scale; each
 * ratio is derived as `original line box / font size`, and this table pins the
 * two inputs and the original height together so a later retune of either
 * operand cannot move the standard-preset line box unnoticed.
 */
const COMPONENTS_DIR = new URL('../components/', import.meta.url);

const RATIO_ENTRIES: Array<
  [
    string,
    Array<
      [selector: string, fontPx: number, ratio: number, originalPx: number]
    >,
  ]
> = [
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
    ],
  ],
  [
    'WebShellSidebar.module.css',
    [
      ['.groupColorError', 11, 1.45455, 16],
      ['.workspacePickerLabel', 12, 1.33334, 16],
      ['.sessionDetailsTooltip', 12, 1.66667, 20],
      ['.sessionSearchSnippet', 12, 1.33334, 16],
      ['.sessionAttention', 12, 1.66667, 20],
      ['.sessionContinuation', 12, 1.66667, 20],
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
];

const TOLERANCE_PX = 0.001;

const FILE_PATHS: Record<string, string> = {
  'ChatEditor.module.css': 'ChatEditor.module.css',
  'WebShellSidebar.module.css': 'sidebar/WebShellSidebar.module.css',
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

function baselinePx(value: string | undefined): number | null {
  if (!value) return null;
  const viaToken = value.match(
    /^var\(--web-shell-text-[\w-]+,\s*([\d.]+)px\)$/,
  );
  if (viaToken) return Number(viaToken[1]);
  const viaLg = value.match(
    /^calc\(var\(--web-shell-text-lg,\s*16px\)\s*\*\s*([\d.]+)\)$/,
  );
  if (viaLg) return 16 * Number(viaLg[1]);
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
  return scaled ? Number(scaled[1]) : null;
}

describe('standard preset line-box baseline', () => {
  it.each(RATIO_ENTRIES)(
    'keeps %s line boxes within 0.001px of their original height',
    (fileName, entries) => {
      const rules = readRules(fileName);
      for (const [selector, fontPx, ratio, originalPx] of entries) {
        const candidates = (rules.get(selector) ?? []).filter(
          (decls) =>
            baselinePx(decls['font-size']) === fontPx &&
            standardRatio(decls['line-height']) === ratio,
        );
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
    const ratio = Number(decls?.['line-height']);
    expect(fontPx).toBe(14);
    expect(Number.isFinite(ratio)).toBe(true);
    expect(fontPx! * ratio).toBeGreaterThanOrEqual(20);
    expect(fontPx! * ratio - 20).toBeLessThanOrEqual(TOLERANCE_PX);
  });
});
