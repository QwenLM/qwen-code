/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type { DaemonDiffHunk } from '@qwen-code/sdk/daemon';
import type { BundledLanguage, ThemedToken } from 'shiki';
import { useI18n } from '../../i18n';
import { useTheme, usePresetId, WebShellThemeId } from '../../themeContext';
import { presets, type WebShellPresetId } from '../../themes/presets';
import {
  DiffLineAnnotationSlot,
  useHasDiffLineAnnotationSlots,
} from '../../plugins/ChangesSlots';
import {
  getCodeHighlighter,
  isTooLargeToHighlight,
  SYNTAX_COLOR_REPLACEMENTS,
} from '../messages/codeHighlighter';
import { resolveFenceLanguage } from '../messages/Markdown';
import { languageForPath } from '../messages/ToolGroup';
import styles from './GitDiffHunks.module.css';

type RowType = 'add' | 'del' | 'context' | 'meta';

interface DiffRow {
  type: RowType;
  oldNo: number | null;
  newNo: number | null;
  text: string;
  tokens: ThemedToken[] | null;
}

const ROW_CLASS: Record<RowType, string> = {
  add: styles.diffLineAdd,
  del: styles.diffLineDel,
  context: styles.diffLineContext,
  meta: styles.diffLineMeta,
};

function shikiThemeFor(theme: ReturnType<typeof useTheme>): string {
  return theme === WebShellThemeId.Light
    ? 'github-light-default'
    : 'github-dark-default';
}

// Highlight each side (context+added / context+removed) independently so
// multi-line tokens crossing an add/delete boundary still tokenize accurately.
async function buildRows(
  hunks: DaemonDiffHunk[],
  path: string,
  theme: string,
  presetId: WebShellPresetId,
): Promise<DiffRow[]> {
  const colorReplacements =
    presets[presetId].syntax === 'graphite'
      ? SYNTAX_COLOR_REPLACEMENTS
      : undefined;
  const { resolvedLang } = resolveFenceLanguage(languageForPath(path));
  let highlighter: Awaited<ReturnType<typeof getCodeHighlighter>> | null = null;
  if (resolvedLang !== 'text') {
    try {
      highlighter = await getCodeHighlighter(resolvedLang);
    } catch {
      highlighter = null;
    }
  }

  const rows: DiffRow[] = [];
  for (const hunk of hunks) {
    const newSide: string[] = [];
    const oldSide: string[] = [];
    for (const line of hunk.lines) {
      const prefix = line[0];
      const body = line.slice(1);
      if (prefix === '+') newSide.push(body);
      else if (prefix === '-') oldSide.push(body);
      else if (prefix === ' ') {
        newSide.push(body);
        oldSide.push(body);
      }
    }
    const newCode = newSide.join('\n');
    const oldCode = oldSide.join('\n');
    let newTokens: ThemedToken[][] | null = null;
    let oldTokens: ThemedToken[][] | null = null;
    if (highlighter) {
      const lang = resolvedLang as BundledLanguage;
      if (!isTooLargeToHighlight(newCode)) {
        try {
          newTokens = highlighter.codeToTokens(newCode, {
            lang,
            theme,
            colorReplacements,
          }).tokens;
        } catch {
          newTokens = null;
        }
      }
      if (!isTooLargeToHighlight(oldCode)) {
        try {
          oldTokens = highlighter.codeToTokens(oldCode, {
            lang,
            theme,
            colorReplacements,
          }).tokens;
        } catch {
          oldTokens = null;
        }
      }
    }

    let ni = 0;
    let oi = 0;
    let oldNo = hunk.oldStart;
    let newNo = hunk.newStart;
    for (const line of hunk.lines) {
      const prefix = line[0];
      const body = line.slice(1);
      if (prefix === '+') {
        rows.push({
          type: 'add',
          oldNo: null,
          newNo,
          text: body,
          tokens: newTokens?.[ni] ?? null,
        });
        ni++;
        newNo++;
      } else if (prefix === '-') {
        rows.push({
          type: 'del',
          oldNo,
          newNo: null,
          text: body,
          tokens: oldTokens?.[oi] ?? null,
        });
        oi++;
        oldNo++;
      } else if (prefix === ' ') {
        rows.push({
          type: 'context',
          oldNo,
          newNo,
          text: body,
          tokens: newTokens?.[ni] ?? null,
        });
        ni++;
        oi++;
        oldNo++;
        newNo++;
      } else {
        rows.push({
          type: 'meta',
          oldNo: null,
          newNo: null,
          text: line,
          tokens: null,
        });
      }
    }
  }
  return rows;
}

function renderContent(row: DiffRow): ReactNode {
  if (!row.tokens || row.tokens.length === 0) return row.text;
  return row.tokens.map((token, index) => (
    <span key={index} style={token.color ? { color: token.color } : undefined}>
      {token.content}
    </span>
  ));
}

export function GitDiffHunks({
  hunks,
  path,
  workspaceCwd,
}: {
  hunks: DaemonDiffHunk[];
  path: string;
  workspaceCwd?: string;
}) {
  const { t } = useI18n();
  const theme = useTheme();
  const shikiTheme = shikiThemeFor(theme);
  const presetId = usePresetId();
  const hasLineAnnotations = useHasDiffLineAnnotationSlots();
  const [rows, setRows] = useState<DiffRow[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setRows(null);
    setFailed(false);
    buildRows(hunks, path, shikiTheme, presetId)
      .then((built) => {
        if (!cancelled) setRows(built);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [hunks, path, shikiTheme, presetId]);

  if (failed) {
    return <div className={styles.placeholder}>{t('gitDiff.fileError')}</div>;
  }

  if (rows === null) {
    return <div className={styles.placeholder}>{t('gitDiff.loading')}</div>;
  }

  return (
    <div className={styles.diffLines}>
      {rows.map((row, index) => (
        <Fragment key={index}>
          <div className={`${styles.diffLine} ${ROW_CLASS[row.type]}`}>
            <span className={styles.diffOldNo}>{row.oldNo ?? ''}</span>
            <span className={styles.diffNewNo}>{row.newNo ?? ''}</span>
            <span className={styles.diffMarker}>
              {row.type === 'add'
                ? '+'
                : row.type === 'del'
                  ? '-'
                  : row.type === 'meta'
                    ? ''
                    : ' '}
            </span>
            <code className={styles.diffContent}>{renderContent(row)}</code>
          </div>
          {hasLineAnnotations && (
            <DiffLineAnnotationSlot
              path={path}
              workspaceCwd={workspaceCwd}
              lineType={row.type}
              oldLine={row.oldNo}
              newLine={row.newNo}
              text={row.text}
            />
          )}
        </Fragment>
      ))}
    </div>
  );
}
