import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`./${name}`, import.meta.url)),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '');

const overviewCss = read('TrajectoryOverview.module.css');
const panelCss = read('TrajectoryPanel.module.css');
const summaryCss = read('TrajectorySummaryBar.module.css');

describe('trajectory polish styles', () => {
  it('keeps the narrow legend scrollable without growing its grid row', () => {
    expect(overviewCss).toMatch(
      /\.legend \{[^}]*overflow-x: auto;[^}]*scrollbar-width: none;/,
    );
    expect(overviewCss).toMatch(
      /\.legend::-webkit-scrollbar \{\s*display: none;\s*\}/,
    );
  });

  it('aligns the waterfall axis and row metrics on the same logical edge', () => {
    expect(panelCss).toMatch(/\.rowMetrics \{[^}]*text-align: end;/);
    expect(panelCss).not.toMatch(/\.rowMetrics \{[^}]*text-align: right;/);
    expect(panelCss).toMatch(/\.axis > :last-child \{[^}]*text-align: end;/);
  });

  it('guides grouped rows and emphasizes user and request labels', () => {
    expect(panelCss).toMatch(
      /\.record\[data-grouped='true'\]::before \{[^}]*content: '';[^}]*border-inline-start: 1px solid var\(--border\);/,
    );
    expect(panelCss).toMatch(
      /\.record:is\(\[data-kind='user'\], \[data-kind='request'\]\) \.text \{[^}]*font-weight: 600;/,
    );
  });

  it('orders summary tiers descending and overrides the narrow stat size once', () => {
    const wide = summaryCss.indexOf('@container trajectory (min-width: 960px)');
    const emphasis = summaryCss.indexOf(
      '@container trajectory (max-width: 679px)',
    );
    const narrow = summaryCss.indexOf(
      '@container trajectory (max-width: 359px)',
    );
    expect(wide).toBeGreaterThan(-1);
    expect(emphasis).toBeGreaterThan(wide);
    expect(narrow).toBeGreaterThan(emphasis);
    expect(
      summaryCss.split('@container trajectory (max-width: 359px)').length - 1,
    ).toBe(1);
    expect(summaryCss.slice(narrow)).toMatch(
      /\.stats strong\.value \{[^}]*font-size: var\(--web-shell-text-2xs, 11px\);/,
    );
  });
});
