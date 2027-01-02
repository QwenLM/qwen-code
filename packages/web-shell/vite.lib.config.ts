import { pierreResources } from './pierre-build';
import { exceljsBrowser } from './exceljs-build';
import { defineConfig, normalizePath, type Plugin } from 'vite';
import { webShellThemes } from './theme-build';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import postcss, { type AtRule, type ChildNode, type Root } from 'postcss';
import selectorParser from 'postcss-selector-parser';
import pkg from './package.json' with { type: 'json' };
import { WEB_SHELL_BUILD_TARGET } from './vite.config';

const COMPONENT_SCOPE_PRELUDE =
  '([data-web-shell-root][data-web-shell-shadcn], [data-web-shell-portal-root][data-web-shell-shadcn])';
const COMPONENT_ROOT_SCOPE_RE =
  /:is\(\s*\[data-web-shell-root\]:where\(\[data-web-shell-shadcn\]\)\s*,\s*\[data-web-shell-portal-root\]:where\(\[data-web-shell-shadcn\]\)\s*\)/g;

function scopeRuleSelector(
  selectorText: string,
  scopeWhereTemplate: selectorParser.Node,
): string {
  return selectorParser((selectors) => {
    const originals = selectors.nodes.slice();
    selectors.removeAll();
    for (const selector of originals) {
      const first = selector.first;
      if (first?.type === 'pseudo' && first.value === ':scope') {
        selectors.append(selector);
        continue;
      }
      // Inside @scope, an unprefixed selector implicitly prepends
      // `:where(:scope) ` (descendant-only), so it would miss classes placed
      // directly on `[data-web-shell-root]` (e.g. `.app`, `.themeDark`,
      // `.appChatEmpty .content`). Emit a zero-specificity `:where(:scope)`
      // compound branch alongside the descendant selector so both the scope
      // root itself and its descendants match without universal `*` rules.
      const rootSelector = selector.clone();
      const rootFirst = rootSelector.first;
      const scopeWhere = scopeWhereTemplate.clone();
      if (rootFirst?.type === 'universal') {
        rootFirst.replaceWith(scopeWhere);
      } else if (rootFirst?.type === 'tag') {
        rootSelector.insertAfter(rootFirst, scopeWhere);
      } else {
        rootSelector.prepend(scopeWhere);
      }
      selectors.append(rootSelector);
      selectors.append(selector);
    }
  }).processSync(selectorText);
}

function isInsideKeyframes(node: ChildNode): boolean {
  let parent = node.parent;
  while (parent) {
    if (
      parent.type === 'atrule' &&
      parent.name.toLowerCase().endsWith('keyframes')
    ) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
}

function hoistNestedKeyframes(container: AtRule): AtRule[] {
  const hoisted: AtRule[] = [];
  container.walkAtRules((atRule) => {
    if (!atRule.name.toLowerCase().endsWith('keyframes')) return;
    const wrappers: Array<{ name: string; params: string }> = [];
    let current = atRule.parent;
    while (current && current.type === 'atrule') {
      wrappers.push({ name: current.name, params: current.params });
      if (current === container) break;
      current = current.parent;
    }
    atRule.remove();
    let wrapped: AtRule = atRule;
    for (const wrapper of wrappers) {
      const outer = postcss.atRule({
        name: wrapper.name,
        params: wrapper.params,
      });
      outer.append(wrapped);
      wrapped = outer;
    }
    hoisted.push(wrapped);
  });
  return hoisted;
}

function scopeComponentCss(root: Root): void {
  const keyframeNames = new Map<string, string>();
  const propertyNames = new Map<string, string>();

  root.walkAtRules((atRule) => {
    const name = atRule.name.toLowerCase();
    if (name.endsWith('keyframes')) {
      const original = atRule.params.trim();
      const scoped = `qwen-web-shell-${original}`;
      keyframeNames.set(original, scoped);
      atRule.params = scoped;
    } else if (name === 'property' && atRule.params.startsWith('--')) {
      const original = atRule.params.trim();
      const scoped = `--qwen-web-shell-${original.slice(2)}`;
      propertyNames.set(original, scoped);
      atRule.params = scoped;
    }
  });
  const sortedPropertyNames = [...propertyNames].sort(
    ([left], [right]) => right.length - left.length,
  );

  root.walkDecls((declaration) => {
    const scopedProperty = propertyNames.get(declaration.prop);
    if (scopedProperty) declaration.prop = scopedProperty;
    for (const [original, scoped] of sortedPropertyNames) {
      declaration.value = declaration.value.replaceAll(original, scoped);
    }
    for (const [original, scoped] of keyframeNames) {
      declaration.value = declaration.value.replace(
        new RegExp(`(?<![\\w-])${escapeRegExp(original)}(?![\\w-])`, 'g'),
        scoped,
      );
    }
  });
  const scopeWhereTemplate =
    selectorParser().astSync(':where(:scope)').first.first;
  if (!scopeWhereTemplate) throw new Error('Invalid WebShell :scope selector');

  root.walkRules((rule) => {
    if (isInsideKeyframes(rule)) return;
    if (
      rule.selectors.every(
        (selector) => selector === ':root' || selector === ':host',
      )
    ) {
      rule.selector = ':scope';
      return;
    }
    const simplified = rule.selector.replace(COMPONENT_ROOT_SCOPE_RE, ':scope');
    rule.selector = scopeRuleSelector(simplified, scopeWhereTemplate);
  });

  // Global declarative at-rules (@charset, @import, @font-face, @property,
  // @keyframes) cannot live inside @scope, so hoist them to the top level
  // while keeping all style rules in their original cascade order.
  const preludeNodes: ChildNode[] = [];
  const hoistedGlobals: ChildNode[] = [];
  const scopedNodes: ChildNode[] = [];

  root.each((node) => {
    node.remove();
    if (node.type === 'atrule') {
      const name = node.name.toLowerCase();
      if (name === 'charset' || name === 'import') {
        preludeNodes.push(node);
        return;
      }
      if (
        name === 'font-face' ||
        name === 'property' ||
        name.endsWith('keyframes')
      ) {
        hoistedGlobals.push(node);
        return;
      }
      if (name === 'media' || name === 'supports') {
        hoistedGlobals.push(...hoistNestedKeyframes(node));
        if (!node.nodes || node.nodes.length === 0) return;
      }
    }
    scopedNodes.push(node);
  });

  for (const node of preludeNodes) root.append(node);
  for (const node of hoistedGlobals) root.append(node);

  let currentScope: AtRule | null = null;
  const flushScope = () => {
    if (currentScope) {
      root.append(currentScope);
      currentScope = null;
    }
  };

  for (const node of scopedNodes) {
    if (node.type === 'atrule' && node.name.toLowerCase() === 'layer') {
      flushScope();
      if (node.nodes && node.nodes.length > 0) {
        const innerScope = postcss.atRule({
          name: 'scope',
          params: COMPONENT_SCOPE_PRELUDE,
        });
        node.each((child) => {
          child.remove();
          innerScope.append(child);
        });
        node.append(innerScope);
      }
      root.append(node);
      continue;
    }
    if (!currentScope) {
      currentScope = postcss.atRule({
        name: 'scope',
        params: COMPONENT_SCOPE_PRELUDE,
      });
    }
    currentScope.append(node);
  }
  flushScope();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function injectCssModules(): Plugin {
  return {
    name: 'inject-web-shell-css-modules',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const css = Object.entries(bundle)
        .filter(
          ([, item]) => item.type === 'asset' && item.fileName.endsWith('.css'),
        )
        .map(([fileName, item]) => {
          delete bundle[fileName];
          const source =
            typeof item.source === 'string'
              ? item.source
              : Buffer.from(item.source).toString('utf8');
          const root = postcss.parse(source);
          scopeComponentCss(root);
          return root.toString();
        })
        .join('\n');
      if (!css) return;
      const escapedCss = JSON.stringify(css);
      for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk') continue;
        // Every entry that renders components must carry the scoped
        // stylesheet. The transcript entry is consumed on its own by the
        // `/export html` document build, so it cannot inherit the CSS from
        // the root entry.
        //
        // The two entries are built in separate rollup runs and therefore
        // carry *different* stylesheets (the transcript one is a subset), so
        // the injection guard is keyed per entry via
        // `data-qwen-web-shell-entry`. A single shared key would let whichever
        // entry loads first win: a host that imports both
        // `@qwen-code/web-shell` and `@qwen-code/web-shell/transcript` would
        // silently lose the editor/dialog rules if the transcript entry ran
        // first. Injection stays idempotent per entry. Overlapping rules must
        // retain the same relative order in both stylesheets because equal-
        // specificity declarations still depend on cascade order. Both tags
        // keep `data-qwen-web-shell="component"` so shadow-root style adoption
        // (client/shadowDom.ts) still finds them; that reader concatenates
        // every match rather than taking the first.
        const entry = item.facadeModuleId?.endsWith('/client/managed-host.tsx')
          ? 'managed-host'
          : item.facadeModuleId?.endsWith('/client/transcript.ts')
            ? 'transcript'
            : item.facadeModuleId?.endsWith('/client/index.tsx')
              ? 'index'
              : undefined;
        if (!entry) {
          continue;
        }
        item.code =
          `const __qwenWebShellCss=${escapedCss};\n` +
          `if(typeof document!=="undefined"&&!document.querySelector('style[data-qwen-web-shell-entry="${entry}"]')){` +
          `const s=document.createElement("style");s.dataset.qwenWebShell="component";s.dataset.qwenWebShellEntry="${entry}";s.textContent=__qwenWebShellCss;try{document.head.appendChild(s);}catch(e){console.warn("[qwen-web-shell] CSS injection blocked by CSP:",e);}}\n` +
          item.code;
      }
    },
  };
}

// The transcript entry is built in its own rollup run (`--mode transcript`)
// so it only carries the CSS reachable from the read-only transcript
// renderer. Built alongside the root entry, it would inherit the full
// component stylesheet (editor, sidebar, …) that the `/export html`
// document renderer inlines into every exported file (#11031).
// The transcript renderer is inlined into every `/export html` document, under
// a byte budget that web-templates enforces at build time. Strings for
// surfaces the read-only transcript can never render have no business there:
// the Live Voice dialog and setup card alone are ~200 entries. The selection
// menu is also interactive-only; keep its converter out of the entry. Matching on the
// resolved id (not the specifier) keeps this working however the module is
// imported. Vite's ids use forward slashes on every platform while
// `path.resolve` returns backslashes on Windows, so both sides go through
// `normalizePath`: compared raw, the stub would never apply there and the
// Windows build would blow the budget this exists to protect.
export const TRANSCRIPT_STUBS = new Map(
  [
    [
      './client/components/WatchFixCheckCollapseRow.tsx',
      './client/components/WatchFixCheckCollapseRow.transcript-stub.ts',
    ],
    [
      './client/components/watch-fix-check-messages.ts',
      './client/components/watch-fix-check-messages.transcript-stub.ts',
    ],
    [
      './client/components/messages/autofix-pr-tool.ts',
      './client/components/messages/autofix-pr-tool.transcript-stub.ts',
    ],
    [
      './client/components/messages/autofix-pr-tool-messages.ts',
      './client/components/messages/autofix-pr-tool-messages.transcript-stub.ts',
    ],
    [
      './client/components/messages/AutofixPrCommandMessage.tsx',
      './client/components/messages/AutofixPrCommandMessage.transcript-stub.ts',
    ],
    [
      './client/components/messages/autofix-pr-command.ts',
      './client/components/messages/autofix-pr-command.transcript-stub.ts',
    ],
    [
      './client/components/messages/AssistantMessageRow.tsx',
      './client/components/messages/AssistantMessageRow.transcript-stub.tsx',
    ],
    [
      './client/components/messages/ThinkingBody.tsx',
      './client/components/messages/ThinkingBody.transcript-stub.tsx',
    ],
    [
      './client/components/streaming-tail.ts',
      './client/components/streaming-tail.transcript-stub.ts',
    ],
    [
      './client/components/session-reading.ts',
      './client/components/session-reading.transcript-stub.ts',
    ],
    [
      './client/components/messages/HookStatistics.tsx',
      './client/components/messages/HookStatistics.transcript-stub.tsx',
    ],
    [
      './client/components/TurnSummaryTooltip.tsx',
      './client/components/TurnSummaryTooltip.transcript-stub.tsx',
    ],
    [
      './client/components/message-deletion-messages.ts',
      './client/components/message-deletion-messages.transcript-stub.ts',
    ],
    [
      './client/components/turn-bookmarks-messages.ts',
      './client/components/turn-bookmarks-messages.transcript-stub.ts',
    ],
    [
      './client/utils/reply-quote-messages.ts',
      './client/utils/reply-quote-messages.transcript-stub.ts',
    ],
    [
      './client/components/MessageBookmarkButton.tsx',
      './client/components/MessageBookmarkButton.transcript-stub.tsx',
    ],
    [
      './client/trajectory/TrajectoryLink.tsx',
      './client/trajectory/TrajectoryLink.transcript-stub.tsx',
    ],
    [
      './client/trajectory/execution-messages.ts',
      './client/trajectory/execution-messages.transcript-stub.ts',
    ],
    ['./client/live/messages.ts', './client/live/messages.transcript-stub.ts'],
    [
      './client/components/composer/shell-mode-messages.ts',
      './client/components/composer/shell-mode-messages.transcript-stub.ts',
    ],
    [
      './client/browser-notifications/messages.ts',
      './client/browser-notifications/messages.transcript-stub.ts',
    ],
    [
      './client/read-aloud/messages.ts',
      './client/read-aloud/messages.transcript-stub.ts',
    ],
    [
      './client/read-aloud/ReadAloudButton.tsx',
      './client/read-aloud/ReadAloudButton.transcript-stub.tsx',
    ],
    [
      './client/read-aloud/read-aloud-controller.ts',
      './client/read-aloud/read-aloud-controller.transcript-stub.ts',
    ],
    [
      './client/mcp-app/messages.ts',
      './client/mcp-app/messages.transcript-stub.ts',
    ],
    [
      './client/components/artifacts/files-messages.ts',
      './client/components/artifacts/files-messages.transcript-stub.ts',
    ],
    [
      './client/components/artifacts/token-usage-messages.ts',
      './client/components/artifacts/token-usage-messages.transcript-stub.ts',
    ],
    [
      './client/components/composer/composer-compression-strip-messages.ts',
      './client/components/composer/composer-compression-strip-messages.transcript-stub.ts',
    ],
    [
      './client/components/composer/context-compression-modes-messages.ts',
      './client/components/composer/context-compression-modes-messages.transcript-stub.ts',
    ],
    [
      './client/voice/messages.ts',
      './client/voice/messages.transcript-stub.ts',
    ],
    [
      './client/trajectory/window-messages.ts',
      './client/trajectory/window-messages.transcript-stub.ts',
    ],
    [
      './client/trajectory/filter-messages.ts',
      './client/trajectory/filter-messages.transcript-stub.ts',
    ],
    [
      './client/components/workspace-agents/messages.ts',
      './client/components/workspace-agents/messages.transcript-stub.ts',
    ],
    [
      './client/settings/messages.ts',
      './client/settings/messages.transcript-stub.ts',
    ],
    [
      './client/components/messages/SelectionCopyMenu.tsx',
      './client/components/messages/SelectionCopyMenu.transcript-stub.tsx',
    ],
    [
      './client/utils/selectionClipboard.ts',
      './client/utils/selectionClipboard.transcript-stub.ts',
    ],
    [
      './client/components/messages/WorkflowCapture.tsx',
      './client/components/messages/WorkflowCapture.transcript-stub.ts',
    ],
    [
      './client/components/messages/WorkflowRecoveryAction.tsx',
      './client/components/messages/WorkflowRecoveryAction.transcript-stub.ts',
    ],
    [
      './client/components/messages/workflow-agent-details.ts',
      './client/components/messages/workflow-agent-details.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-lifecycle-messages.ts',
      './client/components/managed/managed-lifecycle-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-task-messages.ts',
      './client/components/managed/managed-task-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-workspace-messages.ts',
      './client/components/managed/managed-workspace-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-mcp-messages.ts',
      './client/components/managed/managed-mcp-messages.transcript-stub.ts',
    ],
    [
      './client/i18n/ar-interactive.ts',
      './client/i18n/ar-interactive.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-artifact-library-messages.ts',
      './client/components/managed/managed-artifact-library-messages.transcript-stub.ts',
    ],
    [
      './client/components/artifacts/workspace-artifact-library-messages.ts',
      './client/components/artifacts/workspace-artifact-library-messages.transcript-stub.ts',
    ],
    [
      './client/components/artifacts/artifact-list-messages.ts',
      './client/components/artifacts/artifact-list-messages.transcript-stub.ts',
    ],
    [
      './client/components/workspace-tool-scope-messages.ts',
      './client/components/workspace-tool-scope-messages.transcript-stub.ts',
    ],
    [
      './client/components/context-compression-ux-messages.ts',
      './client/components/context-compression-ux-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-deliverables-messages.ts',
      './client/components/managed/managed-deliverables-messages.transcript-stub.ts',
    ],
    [
      './client/components/artifacts/turn-output-snapshot-download.ts',
      './client/components/artifacts/turn-output-snapshot-download.transcript-stub.ts',
    ],
    [
      './client/components/sidebar/archived-sessions-messages.ts',
      './client/components/sidebar/archived-sessions-messages.transcript-stub.ts',
    ],
    [
      './client/components/sidebar/pr-attention-messages.ts',
      './client/components/sidebar/pr-attention-messages.transcript-stub.ts',
    ],
    [
      './client/components/pr/pr-discussion-messages.ts',
      './client/components/pr/pr-discussion-messages.transcript-stub.ts',
    ],
    [
      './client/components/sidebar/session-stack-lifecycle-messages.ts',
      './client/components/sidebar/session-stack-lifecycle-messages.transcript-stub.ts',
    ],
    [
      './client/components/sidebar/workspace-pagination-messages.ts',
      './client/components/sidebar/workspace-pagination-messages.transcript-stub.ts',
    ],
    [
      './client/components/sidebar/working-fold-messages.ts',
      './client/components/sidebar/working-fold-messages.transcript-stub.ts',
    ],
    [
      './client/components/background-status-messages.ts',
      './client/components/background-status-messages.transcript-stub.ts',
    ],
    [
      './client/components/messages/BackgroundShellCard.tsx',
      './client/components/messages/BackgroundShellCard.transcript-stub.tsx',
    ],
    [
      './client/components/dialogs/daemon-status-controls-messages.ts',
      './client/components/dialogs/daemon-status-controls-messages.transcript-stub.ts',
    ],
    [
      './client/components/oauth-session-messages.ts',
      './client/components/oauth-session-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/daemon-status-messages.ts',
      './client/components/dialogs/daemon-status-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/daemon-cleanup-messages.ts',
      './client/components/dialogs/daemon-cleanup-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/daemon-logs-messages.ts',
      './client/components/dialogs/daemon-logs-messages.transcript-stub.ts',
    ],
    [
      './client/typography/font-scale-messages.ts',
      './client/typography/font-scale-messages.transcript-stub.ts',
    ],
    [
      './client/chat-noise-mode/chat-noise-mode-messages.ts',
      './client/chat-noise-mode/chat-noise-mode-messages.transcript-stub.ts',
    ],
    [
      './client/chat-noise-mode/use-chat-noise-mode-filter.ts',
      './client/chat-noise-mode/use-chat-noise-mode-filter.transcript-stub.ts',
    ],
    [
      './client/components/HistoryScrollSnapshot.tsx',
      './client/components/HistoryScrollSnapshot.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/workspace-hooks-messages.ts',
      './client/components/dialogs/workspace-hooks-messages.transcript-stub.ts',
    ],
    [
      './client/care-mode/care-mode-messages.ts',
      './client/care-mode/care-mode-messages.transcript-stub.ts',
    ],
    [
      './client/components/artifacts/spreadsheet-messages.ts',
      './client/components/artifacts/spreadsheet-messages.transcript-stub.ts',
    ],
    [
      './client/components/messages/markdown-table-controls-messages.ts',
      './client/components/messages/markdown-table-controls-messages.transcript-stub.ts',
    ],
    [
      './client/components/overview/overview-messages.ts',
      './client/components/overview/overview-messages.transcript-stub.ts',
    ],
    [
      './client/components/transcript-too-large-messages.ts',
      './client/components/transcript-too-large-messages.transcript-stub.ts',
    ],
    [
      './client/components/workspaces/workspace-removal-messages.ts',
      './client/components/workspaces/workspace-removal-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/portable-session-messages.ts',
      './client/components/dialogs/portable-session-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/daemon-ops-messages.ts',
      './client/components/dialogs/daemon-ops-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/local-workspace-managed-import-messages.ts',
      './client/components/managed/local-workspace-managed-import-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-session-import-messages.ts',
      './client/components/managed/managed-session-import-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/workspace-prs-s2-messages.ts',
      './client/components/dialogs/workspace-prs-s2-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/workspace-prs-s3-messages.ts',
      './client/components/dialogs/workspace-prs-s3-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/workspace-prs-s4-messages.ts',
      './client/components/dialogs/workspace-prs-s4-messages.transcript-stub.ts',
    ],
    [
      './client/components/skills/skill-editor-messages.ts',
      './client/components/skills/skill-editor-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/scheduled-task-webhook-messages.ts',
      './client/components/dialogs/scheduled-task-webhook-messages.transcript-stub.ts',
    ],
    [
      './client/components/pr-panel/pr-panel-messages.ts',
      './client/components/pr-panel/pr-panel-messages.transcript-stub.ts',
    ],
    [
      './client/components/pr-panel/pr-link.ts',
      './client/components/pr-panel/pr-link.transcript-stub.ts',
    ],
    [
      './client/components/messages/image-proxy-auth.ts',
      './client/components/messages/image-proxy-auth.transcript-stub.ts',
    ],
    [
      './client/components/autofixPr/watch-fleet-messages.ts',
      './client/components/autofixPr/watch-fleet-messages.transcript-stub.ts',
    ],
    [
      './client/components/managed/managed-local-ops-messages.ts',
      './client/components/managed/managed-local-ops-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/workspace-prs-s1-messages.ts',
      './client/components/dialogs/workspace-prs-s1-messages.transcript-stub.ts',
    ],
    [
      './client/components/monitor/monitor-messages.ts',
      './client/components/monitor/monitor-messages.transcript-stub.ts',
    ],
    [
      './client/components/dialogs/worktree-lock-messages.ts',
      './client/components/dialogs/worktree-lock-messages.transcript-stub.ts',
    ],
    [
      './client/components/messages/LiveCommandSummary.tsx',
      './client/components/messages/LiveCommandSummary.transcript-stub.ts',
    ],
    [
      './client/components/messages/live-command-messages.ts',
      './client/components/messages/live-command-messages.transcript-stub.ts',
    ],
    [
      './client/components/tasks/task-observability-messages.ts',
      './client/components/tasks/task-observability-messages.transcript-stub.ts',
    ],
    [
      './client/components/workflow/goal-stages-messages.ts',
      './client/components/workflow/goal-stages-messages.transcript-stub.ts',
    ],
    [
      './client/components/team/team-messages.ts',
      './client/components/team/team-messages.transcript-stub.ts',
    ],
    [
      './client/components/team/TeamOpenActions.tsx',
      './client/components/team/TeamOpenActions.transcript-stub.tsx',
    ],
    [
      './client/components/swarm/swarm-messages.ts',
      './client/components/swarm/swarm-messages.transcript-stub.ts',
    ],
    [
      './client/components/swarm/SwarmOpenActions.tsx',
      './client/components/swarm/SwarmOpenActions.transcript-stub.tsx',
    ],
    [
      './client/components/new-session-policy-messages.ts',
      './client/components/new-session-policy-messages.transcript-stub.ts',
    ],
    [
      './client/components/tasks/ShellTaskDetail.tsx',
      './client/components/tasks/ShellTaskDetail.transcript-stub.tsx',
    ],
    [
      './client/components/tasks/MonitorTaskDetail.tsx',
      './client/components/tasks/MonitorTaskDetail.transcript-stub.tsx',
    ],
    [
      './client/components/event-inbox/event-inbox-messages.ts',
      './client/components/event-inbox/event-inbox-messages.transcript-stub.ts',
    ],
    [
      './client/components/channels/channel-events-messages.ts',
      './client/components/channels/channel-events-messages.transcript-stub.ts',
    ],
    [
      './client/components/channels/channels-hub-messages.ts',
      './client/components/channels/channels-hub-messages.transcript-stub.ts',
    ],
    [
      './client/plugins/WebShellSlotProvider.tsx',
      './client/plugins/WebShellSlotProvider.transcript-stub.tsx',
    ],
    [
      './client/plugins/ToolSlots.tsx',
      './client/plugins/ToolSlots.transcript-stub.tsx',
    ],
    [
      './client/plugins/MessageSlots.tsx',
      './client/plugins/MessageSlots.transcript-stub.tsx',
    ],
    [
      './client/plugins/MarkdownSlots.tsx',
      './client/plugins/MarkdownSlots.transcript-stub.tsx',
    ],
    ['./client/i18n-catalogs.ts', './client/i18n-catalogs.eager.ts'],
    ['./client/i18n-zh-tw.ts', './client/i18n-zh-tw.transcript-stub.ts'],
    ['./client/i18n-ja.ts', './client/i18n-ja.transcript-stub.ts'],
    ['./client/i18n-ru-part1.ts', './client/i18n-ru-part1.transcript-stub.ts'],
    ['./client/i18n-ru-part2.ts', './client/i18n-ru-part2.transcript-stub.ts'],
    ['./client/i18n-ru-part3.ts', './client/i18n-ru-part3.transcript-stub.ts'],
    ['./client/i18n-ru-part4.ts', './client/i18n-ru-part4.transcript-stub.ts'],
    ['./client/i18n-ru-part5.ts', './client/i18n-ru-part5.transcript-stub.ts'],
    ['./client/i18n-ru-part6.ts', './client/i18n-ru-part6.transcript-stub.ts'],
    [
      './client/i18n-ru-remainder.ts',
      './client/i18n-ru-remainder.transcript-stub.ts',
    ],
  ].map(([module, stub]) => [
    normalizePath(resolve(__dirname, module)),
    normalizePath(resolve(__dirname, stub)),
  ]),
);

function stubTranscriptModules(): Plugin {
  return {
    name: 'web-shell-stub-transcript-modules',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      const resolved = await this.resolve(source, importer, {
        ...options,
        skipSelf: true,
      });
      return resolved
        ? (TRANSCRIPT_STUBS.get(normalizePath(resolved.id)) ?? null)
        : null;
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [
    webShellThemes(mode),
    pierreResources(),
    exceljsBrowser(),
    ...(mode === 'transcript' ? [stubTranscriptModules()] : []),
    react(),
    tailwindcss(),
    injectCssModules(),
  ],
  worker: {
    plugins: () => [exceljsBrowser()],
  },
  css: {
    postcss: {
      plugins: [
        {
          postcssPlugin: 'scope-web-shell-terminal-css',
          Once(root) {
            const file = normalizePath(root.source?.input.file ?? '').replace(
              /\?.*$/,
              '',
            );
            if (file.endsWith('/@xterm/xterm/css/xterm.css')) {
              scopeComponentCss(root);
            }
          },
        },
      ],
    },
  },
  resolve: {
    alias: {
      '@qwen-code/web-shell/daemon-react-sdk': resolve(
        __dirname,
        './client/daemon-react-sdk.ts',
      ),
      '@qwen-code/web-shell/transcript': resolve(
        __dirname,
        './client/transcript.ts',
      ),
      '@': resolve(__dirname, './client'),
    },
  },
  esbuild: {
    jsxDev: false,
  },
  build: {
    reportCompressedSize: process.env['QWEN_CI_TEST_TREE'] !== '1',
    // Only the managed-host pass (or an isolated staging outDir) owns its
    // outDir, so it can safely empty it; the other passes share `dist/` with
    // the app build.
    emptyOutDir:
      mode === 'managed-host' || Boolean(process.env['WEB_SHELL_LIB_OUT_DIR']),
    // Outside `dist/`: the app build empties that directory, which would
    // silently delete a host bundle a maintainer had just produced.
    outDir:
      mode === 'managed-host'
        ? 'dist-managed-host'
        : process.env['WEB_SHELL_LIB_OUT_DIR'] || 'dist',
    // Same floor as the app build: the lib bundle minifies the same xterm
    // (it is not external), and Vite 5's default target lowers its logical
    // assignments into code that throws on the first mode query. Also covers
    // the transcript entry inlined into /export html documents.
    target: WEB_SHELL_BUILD_TARGET,
    lib: {
      entry:
        mode === 'managed-host'
          ? { index: 'client/managed-host.tsx' }
          : mode === 'transcript'
            ? { transcript: 'client/transcript.ts' }
            : {
                index: 'client/index.tsx',
                'daemon-react-sdk': 'client/daemon-react-sdk.ts',
                'code-highlighter': 'client/code-highlighter.ts',
              },
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
    rollupOptions: {
      external: (id, importer) => {
        if (mode === 'managed-host') return false;
        // Pierre requires Shiki 3/4; keep its copy inside the lazy preview bundle.
        if (id === 'shiki') return !importer?.includes('/@pierre/');
        return [
          'react',
          'react/jsx-runtime',
          'react/jsx-dev-runtime',
          'react-dom',
          'react-dom/client',
          'react-dom/server',
          'radix-ui',
          'lucide-react',
          'class-variance-authority',
          'clsx',
          'tailwind-merge',
          'vaul',
          'react-resizable-panels',
          '@qwen-code/sdk',
          /^@qwen-code\/sdk\//,
          '@datafe-open/markdown-chart',
          '@datafe-open/markdown-chart-echarts',
          '@datafe-open/markdown-chart-react',
          'echarts',
          /^echarts\//,
          'react-markdown',
          'remark-cjk-friendly',
          /^remark-cjk-friendly\//,
          'remark-gfm',
          'remark-parse',
          'unified',
          'hast-util-from-html-isomorphic',
          'katex',
          /^katex\/(?!dist\/katex\.min\.css$)/,
          'codemirror',
          /^@codemirror\//,
        ].some((dependency) =>
          typeof dependency === 'string'
            ? dependency === id
            : dependency.test(id),
        );
      },
    },
  },
  define: {
    ...(mode === 'managed-host'
      ? { 'process.env.NODE_ENV': JSON.stringify('production') }
      : {}),
    __WEB_SHELL_VERSION__: JSON.stringify(pkg.version),
  },
}));
