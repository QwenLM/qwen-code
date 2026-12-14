/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const SCOPED_SECONDARY_STYLESHEETS = [
  '../components/messages/tools/ToolChrome.module.css',
  '../components/messages/tools/DiffView.module.css',
  '../components/messages/tools/SubAgentPanel.module.css',
  '../components/messages/tools/ParallelAgentsGroup.module.css',
  '../components/messages/EnhancedMarkdownTable.module.css',
  '../components/dialogs/DialogPrimitives.module.css',
  '../components/dialogs/DialogShell.module.css',
  '../components/dialogs/ModelDialog.module.css',
  '../components/dialogs/HelpDialog.module.css',
  '../components/dialogs/DaemonStatusDialog.module.css',
  '../components/dialogs/ApprovalModeDialog.module.css',
  '../components/dialogs/RewindDialog.module.css',
  '../components/ChatContextHeader.module.css',
  '../components/ComposerUsageStats.module.css',
  '../components/ComposerTaskChips.module.css',
  '../components/MessageTimestamp.module.css',
  '../components/TurnCollapseRow.module.css',
  '../components/artifacts/ArtifactPanel.module.css',
  '../components/artifacts/ArtifactsListPanel.module.css',
  '../components/artifacts/ContextUsagePanel.module.css',
  '../components/artifacts/TokenUsagePanel.module.css',
  '../components/artifacts/TokenUsageTrend.module.css',
  '../components/artifacts/ChangeOverviewPanel.module.css',
  '../components/panels/EnvironmentPanel.module.css',
  '../components/panels/TodoPanel.module.css',
  '../components/SessionOverviewPanel.module.css',
] as const;

// Non-text decorative status glyphs (role="img") intentionally kept at icon scale.
const DECORATIVE_ICON_FONT_ALLOWLIST = new Set([
  "../components/messages/tools/ParallelAgentsGroup.module.css::.row[data-agent-status='active'] .rowStatus",
]);

function readCss(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
}

function getRuleDecls(
  relPath: string,
  selector: string,
): Array<Map<string, string>> {
  const matches: Array<Map<string, string>> = [];
  postcss.parse(readCss(relPath)).walkRules((rule) => {
    const normalized = rule.selectors.map((s) => s.replace(/\s+/g, ' ').trim());
    if (!normalized.includes(selector)) return;
    const decls = new Map<string, string>();
    rule.walkDecls((decl) => {
      decls.set(decl.prop, decl.value.replace(/\s+/g, ' ').trim());
    });
    matches.push(decls);
  });
  return matches;
}

function getRuleDeclsInAtRule(
  relPath: string,
  atRuleParams: string,
  selector: string,
): Array<Map<string, string>> {
  const matches: Array<Map<string, string>> = [];
  postcss.parse(readCss(relPath)).walkRules((rule) => {
    const parent = rule.parent;
    if (
      parent?.type !== 'atrule' ||
      !String(parent.params).includes(atRuleParams)
    ) {
      return;
    }
    const normalized = rule.selectors.map((s) => s.replace(/\s+/g, ' ').trim());
    if (!normalized.includes(selector)) return;
    const decls = new Map<string, string>();
    rule.walkDecls((decl) => {
      decls.set(decl.prop, decl.value.replace(/\s+/g, ' ').trim());
    });
    matches.push(decls);
  });
  return matches;
}

describe('secondary typography floor, scaling, and anti-clipping contracts', () => {
  it('enforces >= 12px floor and per-declaration --web-shell-font-scale adoption across all scoped modules', () => {
    for (const relPath of SCOPED_SECONDARY_STYLESHEETS) {
      const root = postcss.parse(readCss(relPath));

      root.walkRules((rule) => {
        const selectorText = rule.selector.replace(/\s+/g, ' ').trim();
        rule.walkDecls('font-size', (decl) => {
          const value = decl.value.replace(/\s+/g, ' ').trim();
          const allowKey = `${relPath}::${selectorText}`;
          const isDecorativeIcon = DECORATIVE_ICON_FONT_ALLOWLIST.has(allowKey);
          if (!isDecorativeIcon && !value.includes('--web-shell-font-scale')) {
            throw new Error(
              `Unscaled font-size (${value}) found in ${relPath} (${selectorText})`,
            );
          }
          const staticPx = /^(\d+(?:\.\d+)?)px$/.exec(value);
          if (staticPx) {
            const px = parseFloat(staticPx[1]!);
            if (px < 12 && !isDecorativeIcon) {
              throw new Error(
                `Sub-12px static font-size (${px}px) found in ${relPath} (${selectorText})`,
              );
            }
          }
          const scaledBase = /calc\((\d+(?:\.\d+)?)px\s*\*/.exec(value);
          if (scaledBase) {
            const basePx = parseFloat(scaledBase[1]!);
            expect(
              basePx,
              `Scaled base font-size in ${relPath} (${selectorText}) must be >= 12px`,
            ).toBeGreaterThanOrEqual(12);
          }
        });
      });
    }
  });

  it('replaces fixed clipping heights and pixel line-heights on key secondary rows and pills', () => {
    // DiffView .line: unitless line-height + scaled min-height
    const diffLine = getRuleDecls(
      '../components/messages/tools/DiffView.module.css',
      '.line',
    )[0]!;
    expect(diffLine.get('line-height')).not.toMatch(/px$/);
    expect(diffLine.get('min-height')).toContain('--web-shell-font-scale');

    // EnhancedMarkdownTable toolbar and buttons: min-height + height: auto
    for (const selector of [
      '.toolbar',
      '.selectionCopyButton',
      '.toolbarControl',
    ]) {
      const decls = getRuleDecls(
        '../components/messages/EnhancedMarkdownTable.module.css',
        selector,
      )[0]!;
      expect(decls.get('min-height'), `${selector} min-height`).toBeDefined();
      expect(decls.get('height'), `${selector} height`).toBe('auto');
    }

    // ChatContextHeader pills: min-height + height: auto (base rules)
    for (const selector of [
      '.parentBreadcrumb',
      '.parentBreadcrumbReadOnly',
      '.stackEntry',
    ]) {
      const decls = getRuleDecls(
        '../components/ChatContextHeader.module.css',
        selector,
      )[0]!;
      expect(decls.get('min-height'), `${selector} min-height`).toBeDefined();
      expect(decls.get('height'), `${selector} height`).toBe('auto');
    }

    // ComposerTaskChips .chip & ComposerUsageStats .reading
    const chip = getRuleDecls(
      '../components/ComposerTaskChips.module.css',
      '.chip',
    )[0]!;
    expect(chip.get('min-height')).toBeDefined();
    expect(chip.get('height')).toBe('auto');

    const usageReading = getRuleDecls(
      '../components/ComposerUsageStats.module.css',
      '.reading',
    )[0]!;
    expect(usageReading.get('line-height')).not.toMatch(/px$/);

    // DialogPrimitives .tools-status-badge & EnvironmentPanel .agentTag
    const toolsBadge = getRuleDecls(
      '../components/dialogs/DialogPrimitives.module.css',
      '.tools-status-badge',
    )[0]!;
    expect(toolsBadge.get('line-height')).not.toMatch(/px$/);

    const agentTag = getRuleDecls(
      '../components/panels/EnvironmentPanel.module.css',
      '.agentTag',
    )[0]!;
    expect(agentTag.get('line-height')).not.toMatch(/px$/);

    // ArtifactPanel .fileIcon, .treeRow, .sideTaskListTime
    for (const selector of ['.fileIcon', '.treeRow']) {
      const decls = getRuleDecls(
        '../components/artifacts/ArtifactPanel.module.css',
        selector,
      )[0]!;
      expect(decls.get('min-height'), `${selector} min-height`).toBeDefined();
      expect(decls.get('height'), `${selector} height`).toBe('auto');
    }
    const sideTaskTime = getRuleDecls(
      '../components/artifacts/ArtifactPanel.module.css',
      '.sideTaskListTime',
    )[0]!;
    expect(sideTaskTime.get('line-height')).not.toMatch(/px$/);

    // DialogShell scales title & description with unitless line-height
    const dialogTitle = getRuleDecls(
      '../components/dialogs/DialogShell.module.css',
      ".themeDark :global([data-slot='dialog-title'])",
    )[0]!;
    expect(dialogTitle.get('font-size')).toContain('--web-shell-font-scale');
    expect(Number(dialogTitle.get('line-height'))).toBeGreaterThanOrEqual(1.3);

    // TokenUsagePanel: share track expands past 48px at 150%, hero counters clamp
    const tokenRowHead = getRuleDecls(
      '../components/artifacts/TokenUsagePanel.module.css',
      '.rowHead',
    )[0]!;
    expect(tokenRowHead.get('grid-template-columns')).toBe(
      '8px minmax(0, 1fr) auto minmax(48px, auto)',
    );
    const heroMetric = getRuleDecls(
      '../components/artifacts/TokenUsagePanel.module.css',
      '.hero dd',
    )[0]!;
    expect(heroMetric.get('font-size')).toBe(
      'clamp(18px, calc(18px * var(--web-shell-font-scale, 1)), 26px)',
    );
    const heroWideCounter = getRuleDecls(
      '../components/artifacts/TokenUsagePanel.module.css',
      '.hero > div[data-wide] dd',
    )[0]!;
    expect(heroWideCounter.get('font-size')).toBe(
      'clamp(30px, calc(30px * var(--web-shell-font-scale, 1)), 42px)',
    );

    // DaemonStatusDialog .infoHintButton: scaled base hit box and coarse-pointer floor
    const infoHintBase = getRuleDecls(
      '../components/dialogs/DaemonStatusDialog.module.css',
      '.infoHintButton',
    )[0]!;
    expect(infoHintBase.get('min-width')).toBe(
      'calc(22px * var(--web-shell-font-scale, 1))',
    );
    expect(infoHintBase.get('min-height')).toBe(
      'calc(22px * var(--web-shell-font-scale, 1))',
    );
    const infoHintCoarse = getRuleDeclsInAtRule(
      '../components/dialogs/DaemonStatusDialog.module.css',
      'pointer: coarse',
      '.infoHintButton',
    )[0]!;
    expect(infoHintCoarse.get('min-width')).toBe(
      'max(28px, calc(22px * var(--web-shell-font-scale, 1)))',
    );
    expect(infoHintCoarse.get('min-height')).toBe(
      'max(28px, calc(22px * var(--web-shell-font-scale, 1)))',
    );
  });
});
