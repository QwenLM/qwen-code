import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

// jsdom computes no CSS cascade, so pin the stylesheet source instead. These
// surfaces render LTR-indexed code — terminal output and unified-diff rows —
// and must not inherit the Arabic shell's RTL direction: RTL would right-align
// output and reorder it through bidi, or swap the diff lineNo/marker/content
// columns. Each rule below carries an explicit `direction: ltr`; dropping it
// reopens the corresponding RTL defect with no other test signal.
const LTR_CODE_SURFACES: Array<[string, string]> = [
  ['./messages/UserShellMessage.module.css', '.output'],
  ['./messages/UserShellMessage.module.css', '.command'],
  ['./messages/PlanExecutionView.module.css', '.dagCanvas'],
  ['./messages/tools/DiffView.module.css', '.line'],
  ['./tasks/tasks-detail.module.css', '.outputPre'],
  ['./tasks/tasks-detail.module.css', '.commandBlock'],
  ['./tasks/tasks-detail.module.css', '.childCommand'],
  ['./tasks/tasks-detail.module.css', '.eventLine'],
  ['./messages/ToolApproval.module.css', '.codeBlock'],
  ['./changes/GitDiffHunks.module.css', '.diffLine'],
  ['./pr-panel/PrPanelFileDiff.module.css', '.diffScroll'],
  ['./pr-panel/PrPanelFileDiff.module.css', '.diffLine'],
  ['./dialogs/DaemonStatusDialog.module.css', '.slowRoutesRoute'],
  ['./dialogs/DaemonStatusDialog.module.css', '.diskMountPath'],
  ['./dialogs/worktree-cleanup/WorktreeCleanup.module.css', '.previewItemPath'],
  [
    './artifacts/ArtifactPanel.module.css',
    '.codeMirrorDiff :global(.cm-editor)',
  ],
  [
    './artifacts/ArtifactPanel.module.css',
    '.codeMirrorFile :global(.cm-editor)',
  ],
];

// A machine value rendered through a class that ALSO renders localized copy
// carries the pin as a `dir="ltr"` attribute on that one render instead of in
// the stylesheet: a class-level pin would force LTR onto the Arabic
// placeholders sharing it. Each entry names the file, the element, a marker
// identifying the render, and how many such renders must carry the pin — so
// pinning a localized sibling fails here too.
const LTR_MACHINE_RENDERS: Array<[string, string, string, number]> = [
  ['./tasks/ShellTaskDetail.tsx', 'div', 'fieldValue', 2],
  ['./tasks/MonitorTaskDetail.tsx', 'div', 'fieldValue', 1],
  ['./messages/MemoryMessage.tsx', 'div', 'detailPath', 1],
  ['./messages/ModelManagementSection.tsx', 'bdi', 'modelId', 1],
  ['./messages/ModelManagementSection.tsx', 'bdi', 'modelBaseUrl', 1],
  ['./messages/tools/ShellToolOutput.tsx', 'pre', 'shellFailure', 1],
  ['./messages/tools/ShellToolOutput.tsx', 'pre', 'shellOutput', 2],
  ['./DesktopRelayControl.tsx', 'code', 'font-mono', 2],
  ['./workspace-agents/add-runtime-dialog.tsx', 'code', 'font-mono', 1],
  ['./workspace-agents/share-agent-dialog.tsx', 'code', 'font-mono', 1],
  ['./sidebar/WorkspaceDetailsTooltip.tsx', 'span', 'sessionDetailsPath', 1],
  ['./sidebar/WorkspaceDetailsTooltip.tsx', 'span', 'title={branch', 1],
  ['./StandaloneAuth.tsx', 'CardDescription', 'font-mono', 1],
  ['./StandaloneAuth.tsx', 'Input', 'id="daemon-address"', 1],
  ['./StandaloneAuth.tsx', 'Input', 'id="daemon-bearer-token"', 1],
  ['./terminal/TerminalSelection.tsx', 'pre', 'whitespace-pre-wrap', 1],
  ['./terminal/TerminalAi.tsx', 'textarea', 'font-mono', 1],
  ['./terminal/TerminalLinks.tsx', 'bdi', 'break-all', 1],
];

function directions(file: string, selector: string): string[] {
  const css = readFileSync(
    fileURLToPath(new URL(file, import.meta.url)),
    'utf8',
  );
  const found: string[] = [];
  postcss.parse(css).walkRules((rule) => {
    if (!rule.selectors.some((s) => s.trim() === selector)) return;
    rule.walkDecls('direction', (decl) => found.push(decl.value));
  });
  return found;
}

// Opening tags are matched up to their first `>`; an attribute expression
// containing `=>` truncates the match, which is harmless because the marker
// and the pin both precede any handler in the renders listed above.
function pinnedRenders(file: string, tag: string, marker: string): number {
  const src = readFileSync(
    fileURLToPath(new URL(file, import.meta.url)),
    'utf8',
  );
  const openings = src.match(new RegExp(`<${tag}\\b[^>]*>`, 'g')) ?? [];
  return openings.filter(
    (opening) => opening.includes(marker) && opening.includes('dir="ltr"'),
  ).length;
}

describe('RTL shell keeps code surfaces LTR', () => {
  it.each(LTR_CODE_SURFACES)(
    '%s pins %s to direction: ltr',
    (file, selector) => {
      expect(directions(file, selector)).toContain('ltr');
    },
  );

  it('aligns DaemonStatusDialog slow-route header, cells, and numeric columns with compound selectors and no !important (R2-2/R3-4)', () => {
    const css = readFileSync(
      fileURLToPath(
        new URL('./dialogs/DaemonStatusDialog.module.css', import.meta.url),
      ),
      'utf8',
    );
    const root = postcss.parse(css);
    const declValuesForExactSelector = (
      exactSelector: string,
      prop: string,
    ): Array<{ value: string; important: boolean }> => {
      const hits: Array<{ value: string; important: boolean }> = [];
      root.walkRules((rule) => {
        if (!rule.selectors.includes(exactSelector)) return;
        rule.walkDecls(prop, (decl) =>
          hits.push({
            value: decl.value.trim(),
            important: Boolean(decl.important),
          }),
        );
      });
      return hits;
    };
    // Exact compound selectors out-specify `.slowRoutesTable th/td { text-align: start }`.
    expect(
      declValuesForExactSelector(
        '.slowRoutesTable th.slowRoutesRouteHeader',
        'text-align',
      ),
    ).toContainEqual({ value: 'left', important: false });
    expect(
      declValuesForExactSelector(
        '.slowRoutesTable td.slowRoutesRoute',
        'text-align',
      ),
    ).toContainEqual({ value: 'left', important: false });
    expect(
      declValuesForExactSelector(
        '.slowRoutesTable th.slowRoutesNum',
        'text-align',
      ),
    ).toContainEqual({ value: 'end', important: false });
    expect(
      declValuesForExactSelector(
        '.slowRoutesTable td.slowRoutesNum',
        'text-align',
      ),
    ).toContainEqual({ value: 'end', important: false });
    // Base `.slowRoutesRoute` still pins LTR isolation; header keeps document direction.
    expect(
      declValuesForExactSelector('.slowRoutesRoute', 'unicode-bidi'),
    ).toContainEqual({ value: 'isolate', important: false });
    expect(
      directions(
        './dialogs/DaemonStatusDialog.module.css',
        '.slowRoutesRouteHeader',
      ),
    ).toEqual([]);
  });

  // The shared output classes also render localized placeholders, quota
  // notices and arbitrary tool text, so their machine-output renders carry the
  // pin as `dir` attributes instead: the ShellToolOutput command/notices pres
  // above, its output pre and the ToolGroup result rows conditionally (pinned
  // by the DOM tests in ShellToolOutput.test.tsx and ToolGroup.test.tsx). The
  // payload pre resolves direction from its own content, so Latin output stays
  // LTR without forcing Arabic prose into an LTR paragraph.
  it('leaves the shared output classes to the shell direction', () => {
    expect(
      directions('./messages/tools/ToolChrome.module.css', '.expandedOutput'),
    ).toEqual([]);
    expect(
      directions('./messages/tools/ToolChrome.module.css', '.lineOutput'),
    ).toEqual([]);
    expect(
      directions('./messages/tools/ToolChrome.module.css', '.shellOutput'),
    ).toEqual([]);
    expect(
      directions('./messages/tools/ToolChrome.module.css', '.payloadText'),
    ).toEqual([]);
  });

  it.each(LTR_MACHINE_RENDERS)(
    '%s pins %s renders marked %s to dir="ltr"',
    (file, tag, marker, count) => {
      expect(pinnedRenders(file, tag, marker)).toBe(count);
    },
  );

  // The sibling localized renders of the same shared classes must stay
  // unpinned, or an Arabic placeholder would be forced LTR.
  it('leaves the localized siblings of the shared machine classes unpinned', () => {
    expect(
      directions('./messages/tools/ToolChrome.module.css', '.shellFailure'),
    ).toEqual([]);
  });
});
