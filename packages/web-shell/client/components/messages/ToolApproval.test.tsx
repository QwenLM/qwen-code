// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import type { PermissionRequest, TodoItem } from '../../adapters/types';
import { extractPendingPermission } from '../../adapters/transcriptAdapter';
import { ToolApproval } from './ToolApproval';
import type { SessionContentGenerator } from './AssistantMessage';
import { WebShellCustomizationProvider } from '../../customization';
import styles from './ToolApproval.module.css';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const request: PermissionRequest = {
  id: 'req-1',
  content: [],
  options: [
    { id: 'proceed', label: 'Proceed', kind: 'allow_once' },
    { id: 'reject', label: 'Reject', kind: 'reject_once' },
  ],
};

const scopedRequest: PermissionRequest = {
  ...request,
  options: [
    ...request.options,
    { id: 'proceed_always_project', label: 'Project', kind: 'allow_always' },
    { id: 'proceed_always_user', label: 'User', kind: 'allow_always' },
  ],
};

const execRequest: PermissionRequest = {
  id: 'req-exec',
  content: [],
  toolName: 'run_shell_command',
  title: 'run_shell_command',
  options: [
    { id: 'proceed', label: 'Proceed', kind: 'allow_once' },
    { id: 'reject', label: 'Reject', kind: 'reject_once' },
  ],
  rawInput: {
    command: 'rm -rf /tmp/data',
    description: 'Delete temporary data',
  },
};

const planRequest: PermissionRequest = {
  id: 'req-plan',
  toolKind: 'switch_mode',
  toolName: 'exit_plan_mode',
  title: 'Exit Plan Mode',
  content: [{ type: 'text', text: 'Implement the approved workflow.' }],
  options: [
    { id: 'proceed', label: 'Proceed', kind: 'allow_once' },
    { id: 'reject', label: 'Keep planning', kind: 'reject_once' },
  ],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let onConfirm: ReturnType<typeof vi.fn>;

beforeEach(() => {
  onConfirm = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function rerender(
  keyboardActive?: boolean,
  req: PermissionRequest = request,
  planTodos?: readonly TodoItem[],
  language: WebShellLanguage = 'en',
  generateContent?: SessionContentGenerator,
  planExecutionMode?: string,
  disabled?: boolean,
  workspaceCwd?: string,
): void {
  act(() =>
    root!.render(
      <I18nProvider language={language}>
        <ToolApproval
          request={req}
          onConfirm={onConfirm}
          keyboardActive={keyboardActive}
          planTodos={planTodos}
          generateContent={generateContent}
          planExecutionMode={planExecutionMode}
          disabled={disabled}
          workspaceCwd={workspaceCwd}
        />
      </I18nProvider>,
    ),
  );
}

function render(
  keyboardActive?: boolean,
  req: PermissionRequest = request,
  planTodos?: readonly TodoItem[],
  language: WebShellLanguage = 'en',
  generateContent?: SessionContentGenerator,
  planExecutionMode?: string,
  disabled?: boolean,
  workspaceCwd?: string,
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  rerender(
    keyboardActive,
    req,
    planTodos,
    language,
    generateContent,
    planExecutionMode,
    disabled,
    workspaceCwd,
  );
}

function optionButtons(): HTMLButtonElement[] {
  return Array.from(
    container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-permission-option]',
    ),
  );
}

function optionLabels(): (string | null | undefined)[] {
  return optionButtons().map(
    (o) => o.querySelector('[data-web-shell-option-label]')?.textContent,
  );
}

function pressKey(target: Element, key: string): void {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    );
  });
}

function menuTrigger(): HTMLButtonElement {
  return container!.querySelector('button[aria-haspopup="menu"]')!;
}

function openApprovalMenu(): HTMLElement[] {
  pressKey(menuTrigger(), 'Enter');
  return Array.from(document.body.querySelectorAll('[role="menuitem"]'));
}

describe('ToolApproval accessibility', () => {
  it.each([false, true])(
    'preserves edit approval changes and warnings (host owns preview: %s)',
    (hostOwnsEditDiffPreview) => {
      const adapted = extractPendingPermission([
        {
          id: 'permission-edit',
          kind: 'permission',
          requestId: 'request-edit',
          sessionId: 'session-edit',
          title: 'Edit: /outside/example.txt',
          options: [],
          toolCall: {
            kind: 'edit',
            _meta: { toolName: 'replace' },
            content: [
              {
                type: 'content',
                content: {
                  type: 'text',
                  text: 'Path is outside the workspace',
                },
              },
              {
                type: 'diff',
                path: '/outside/example.txt',
                oldText: 'before11966',
                newText: 'after11966',
              },
            ],
          },
          preview: { kind: 'generic' },
          createdAt: 1,
          updatedAt: 1,
        },
      ])!;
      render();
      act(() =>
        root!.render(
          <WebShellCustomizationProvider value={{ hostOwnsEditDiffPreview }}>
            <I18nProvider language="en">
              <ToolApproval
                request={{ ...adapted, options: request.options }}
                onConfirm={onConfirm}
              />
            </I18nProvider>
          </WebShellCustomizationProvider>,
        ),
      );
      expect(container!.textContent).toContain('Path is outside the workspace');
      expect(container!.textContent?.includes('before11966')).toBe(
        !hostOwnsEditDiffPreview,
      );
      expect(container!.textContent?.includes('after11966')).toBe(
        !hostOwnsEditDiffPreview,
      );
      if (!hostOwnsEditDiffPreview) {
        const dialog = container!.querySelector('[role="alertdialog"]')!;
        const descriptions = dialog
          .getAttribute('aria-describedby')!
          .split(' ')
          .map((id) => document.getElementById(id)?.textContent)
          .join(' ');
        expect(descriptions).not.toContain('before11966');
        expect(descriptions).not.toContain('after11966');
        const diffRegion = container!.querySelector<HTMLElement>(
          '[aria-label="File diff"]',
        )!;
        expect(diffRegion.tabIndex).toBe(0);
        const arrowDown = new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        });
        act(() => diffRegion.dispatchEvent(arrowDown));
        expect(arrowDown.defaultPrevented).toBe(false);
      }
      act(() =>
        optionButtons()
          .find((button) => button.dataset.optionId === 'reject')!
          .click(),
      );
      expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
        'request-edit',
        'reject',
      );
    },
  );

  it('rejects on Escape even when focus is inside the edit diff', () => {
    // The approval panel documents "Escape rejects" and the diff region is
    // focusable so users can inspect the change before answering. Regression
    // guard: a blanket stopPropagation on DiffView used to swallow Escape too,
    // silently breaking the fastest way to decline.
    const adapted = extractPendingPermission([
      {
        id: 'permission-edit-esc',
        kind: 'permission',
        requestId: 'request-edit-esc',
        sessionId: 'session-edit-esc',
        title: 'Edit: /outside/example.txt',
        options: [],
        toolCall: {
          kind: 'edit',
          _meta: { toolName: 'replace' },
          content: [
            {
              type: 'diff',
              path: '/outside/example.txt',
              oldText: 'before',
              newText: 'after',
            },
          ],
        },
        preview: { kind: 'generic' },
        createdAt: 1,
        updatedAt: 1,
      },
    ])!;
    render();
    act(() =>
      root!.render(
        <WebShellCustomizationProvider
          value={{ hostOwnsEditDiffPreview: false }}
        >
          <I18nProvider language="en">
            <ToolApproval
              request={{ ...adapted, options: request.options }}
              onConfirm={onConfirm}
            />
          </I18nProvider>
        </WebShellCustomizationProvider>,
      ),
    );
    const diffRegion = container!.querySelector<HTMLElement>(
      '[aria-label="File diff"]',
    )!;
    diffRegion.focus();
    pressKey(diffRegion, 'Escape');
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'request-edit-esc',
      'reject',
    );
  });

  it('omits oversized edit diffs at the approval boundary', () => {
    // The approval card renders synchronously into an [role=alertdialog], so
    // an outsized edit would freeze the panel and drown the accessible
    // description — surface a short notice instead. The transcript
    // completed-edit path stays coarse but visible; the cap belongs to the
    // approval boundary, not to buildUnifiedDiff itself.
    const bigOld = 'line\n'.repeat(2_000);
    const bigNew = 'line\n'.repeat(2_000) + 'extra';
    const adapted = extractPendingPermission([
      {
        id: 'permission-edit-big',
        kind: 'permission',
        requestId: 'request-edit-big',
        sessionId: 'session-edit-big',
        title: 'Edit: /outside/big.txt',
        options: [],
        toolCall: {
          kind: 'edit',
          _meta: { toolName: 'replace' },
          content: [
            {
              type: 'diff',
              path: '/outside/big.txt',
              oldText: bigOld,
              newText: bigNew,
            },
          ],
        },
        preview: { kind: 'generic' },
        createdAt: 1,
        updatedAt: 1,
      },
    ])!;
    render();
    act(() =>
      root!.render(
        <WebShellCustomizationProvider
          value={{ hostOwnsEditDiffPreview: false }}
        >
          <I18nProvider language="en">
            <ToolApproval
              request={{ ...adapted, options: request.options }}
              onConfirm={onConfirm}
            />
          </I18nProvider>
        </WebShellCustomizationProvider>,
      ),
    );
    expect(container!.textContent).toContain(
      'Diff omitted because it is too large to display safely.',
    );
    expect(container!.textContent).not.toContain('line\nline\nline\nline');
  });

  it('omits edit diffs that exceed the character budget while staying under the line budget', () => {
    // The sibling test above uses many short lines, so it only ever trips
    // `tooManyLines`. The char gate decides on its own for any edit with
    // ≤1000 total lines and >100_000 total chars — 400 long lines per side is
    // 800 lines but ~119k chars, and also lands on n*m = 160_000, i.e. under
    // MAX_DIFF_PRODUCT, so nothing else would have stopped the LCS table.
    const longOld = Array.from(
      { length: 400 },
      (_, i) => `old-${i}-${'x'.repeat(140)}`,
    ).join('\n');
    const longNew = Array.from(
      { length: 400 },
      (_, i) => `new-${i}-${'y'.repeat(140)}`,
    ).join('\n');
    expect(longOld.length + longNew.length).toBeGreaterThan(100_000);
    const adapted = extractPendingPermission([
      {
        id: 'permission-edit-wide',
        kind: 'permission',
        requestId: 'request-edit-wide',
        sessionId: 'session-edit-wide',
        title: 'Edit: /outside/wide.txt',
        options: [],
        toolCall: {
          kind: 'edit',
          _meta: { toolName: 'replace' },
          content: [
            {
              type: 'diff',
              path: '/outside/wide.txt',
              oldText: longOld,
              newText: longNew,
            },
          ],
        },
        preview: { kind: 'generic' },
        createdAt: 1,
        updatedAt: 1,
      },
    ])!;
    render();
    act(() =>
      root!.render(
        <WebShellCustomizationProvider
          value={{ hostOwnsEditDiffPreview: false }}
        >
          <I18nProvider language="en">
            <ToolApproval
              request={{ ...adapted, options: request.options }}
              onConfirm={onConfirm}
            />
          </I18nProvider>
        </WebShellCustomizationProvider>,
      ),
    );
    expect(container!.textContent).toContain(
      'Diff omitted because it is too large to display safely.',
    );
    expect(container!.textContent).not.toContain('x'.repeat(140));
    expect(container!.textContent).not.toContain('y'.repeat(140));
  });

  it('renders generic parameter content even when it equals the title', () => {
    const input = { key: 'value' };
    const text = JSON.stringify(input, null, 2);
    const adapted = extractPendingPermission([
      {
        id: 'permission-input',
        kind: 'permission',
        requestId: 'request-input',
        sessionId: 'session-input',
        title: text,
        options: [],
        toolCall: {
          rawInput: input,
          _meta: { toolName: 'mcp__sample__write' },
        },
        preview: { kind: 'generic' },
        createdAt: 1,
        updatedAt: 1,
      },
    ])!;
    render(undefined, { ...adapted, options: request.options });
    const preview = container!.querySelector('pre');
    expect(preview?.textContent).toBe(text);
    const describedBy = container!
      .querySelector('[role="alertdialog"]')
      ?.getAttribute('aria-describedby')
      ?.split(' ');
    expect(describedBy).toContain(preview?.id);
    pressKey(container!.querySelector('[role="alertdialog"]')!, 'Escape');
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'request-input',
      'reject',
    );
  });

  it('omits the empty MCP subtitle and content body without dangling descriptions', () => {
    const adapted = extractPendingPermission([
      {
        id: 'permission-empty-input',
        kind: 'permission',
        requestId: 'request-empty-input',
        sessionId: 'session-input',
        title: '{}',
        options: [],
        toolCall: { rawInput: {}, _meta: { toolName: 'mcp__sample__write' } },
        preview: { kind: 'generic' },
        createdAt: 1,
        updatedAt: 1,
      },
    ])!;
    render(undefined, { ...adapted, options: request.options });
    expect(container!.querySelector('pre')).toBeNull();
    expect(container!.querySelector('[class*="desc"]')).toBeNull();
    expect(container!.textContent).toContain('mcp__sample__write');
    const panel = container!.querySelector('[role="alertdialog"]')!;
    const descriptions = panel.getAttribute('aria-describedby')!.split(' ');
    expect(descriptions).toHaveLength(1);
    expect(document.getElementById(descriptions[0])?.textContent).toBe(
      'Apply this change?',
    );
    expect(optionButtons()).toHaveLength(2);
    pressKey(panel, 'Escape');
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
      'request-empty-input',
      'reject',
    );
  });

  it.each([
    {
      name: 'whitespace around the placeholder',
      title: '  {}  ',
      rawInput: {},
      toolName: 'mcp__sample__ping',
      description: undefined,
    },
    {
      name: 'MCP display-name prefix',
      title: 'ping (sample MCP Server): {}',
      rawInput: {},
      toolName: 'mcp__sample__ping',
      description: 'ping (sample MCP Server)',
    },
    {
      name: 'provider-normalized MCP server key',
      title: 'ask_question (mcp.deepwiki.com MCP Server): {}',
      rawInput: {},
      toolName: 'mcp__mcp_deepwiki_com__ask_question_0gk4gom',
      description: 'ask_question (mcp.deepwiki.com MCP Server)',
    },
    {
      name: 'mismatched MCP tool name',
      title: 'ping (sample MCP Server): {}',
      rawInput: {},
      toolName: 'mcp__sample__ping_other',
      description: 'ping (sample MCP Server): {}',
    },
    {
      name: 'meaningful title',
      title: 'Check server health',
      rawInput: {},
      toolName: 'mcp__sample__ping',
      description: 'Check server health',
    },
    {
      name: 'prose ending in an empty object',
      title: 'Expected response: {}',
      rawInput: {},
      toolName: 'mcp__sample__ping',
      description: 'Expected response: {}',
    },
    {
      name: 'explicit description',
      title: '{}',
      rawInput: { description: '  Check server health  ' },
      toolName: 'mcp__sample__ping',
      description: 'Check server health',
    },
    {
      name: 'prose containing an MCP display name',
      title: 'Expected response from ping (sample MCP Server): {}',
      rawInput: {},
      toolName: 'mcp__sample__ping',
      description: 'Expected response from ping (sample MCP Server): {}',
    },
    {
      name: 'serialized nonempty input',
      title: '{"target":"health"}',
      rawInput: { target: 'health' },
      toolName: 'mcp__sample__ping',
      description: '{"target":"health"}',
    },
    {
      name: 'nonempty input with a {} title',
      title: '{}',
      rawInput: { target: 'health' },
      toolName: 'mcp__sample__ping',
      description: '{}',
    },
    {
      name: 'missing input with a {} title',
      title: '{}',
      rawInput: undefined,
      toolName: 'mcp__sample__ping',
      description: '{}',
    },
    {
      name: 'non-MCP tool',
      title: '{}',
      rawInput: {},
      toolName: 'custom_tool',
      description: '{}',
    },
  ])(
    'renders the expected subtitle: $name',
    ({ title, rawInput, toolName, description }) => {
      render(undefined, { ...request, title, rawInput, toolName });
      expect(container!.querySelector('[class*="desc"]')?.textContent).toBe(
        description,
      );
      const panel = container!.querySelector('[role="alertdialog"]')!;
      const descriptions = panel.getAttribute('aria-describedby')!.split(' ');
      expect(
        descriptions.map((id) => document.getElementById(id)?.textContent),
      ).toEqual(
        description === undefined
          ? ['Apply this change?']
          : ['Apply this change?', description],
      );
    },
  );

  it('renders the command block for an execute-kind tool under a non-canonical name', () => {
    const adapted = extractPendingPermission([
      {
        id: 'permission-exec',
        kind: 'permission',
        requestId: 'request-exec',
        sessionId: 'session-exec',
        title: 'mcp__shell__run: ls -la',
        options: [],
        toolCall: {
          kind: 'execute',
          _meta: { toolName: 'mcp__shell__run' },
          rawInput: { command: 'ls -la' },
          content: [],
        },
        preview: { kind: 'generic' },
        createdAt: 1,
        updatedAt: 1,
      },
    ])!;
    render(undefined, { ...adapted, options: request.options });
    const command = container!.querySelector('pre');
    expect(command?.textContent).toBe('ls -la');
  });

  it.each(['inline', 'floating'] as const)(
    'renders the resolved workspace and complete prompt in the %s approval body',
    (variant) => {
      const workspace = `/repos/${'nested-directory/'.repeat(20)}destination`;
      const prompt =
        'Summarize the README.\n'.repeat(10) + 'Include the version.';
      const approvalText = `Workspace: "${workspace}"\n\n${prompt}`;
      const adapted = extractPendingPermission([
        {
          id: 'permission-delegation',
          kind: 'permission',
          requestId: 'request-delegation',
          sessionId: 'session-delegation',
          title: `[first-turn] in "${workspace}": Summarize the README…`,
          options: [
            {
              optionId: 'proceed_once',
              label: 'Allow once',
              raw: { kind: 'allow_once' },
            },
            {
              optionId: 'cancel',
              label: 'Reject',
              raw: { kind: 'reject_once' },
            },
          ],
          toolCall: {
            kind: 'other',
            _meta: { toolName: 'create_sub_session' },
            rawInput: { workspace: 'repo-b-id', prompt },
            content: [
              {
                type: 'content',
                content: { type: 'text', text: approvalText },
              },
            ],
          },
          preview: { kind: 'generic' },
          createdAt: 1,
          updatedAt: 1,
        },
      ])!;
      render();
      act(() =>
        root!.render(
          <I18nProvider language="en">
            <ToolApproval
              request={adapted}
              variant={variant}
              onConfirm={onConfirm}
            />
          </I18nProvider>,
        ),
      );

      expect(
        container!.querySelector(`pre.${styles.content}`)?.textContent,
      ).toBe(approvalText);
      expect(adapted.rawInput?.workspace).toBe('repo-b-id');
      act(() =>
        optionButtons()
          .find((button) => button.dataset.optionId === 'proceed_once')!
          .click(),
      );
      expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
        'request-delegation',
        'proceed_once',
      );
    },
  );

  it('neutralises bidi and C0 controls in the rendered command block', () => {
    // Mirrors what `toManagedPermissionRequest` produces for an exec tool
    // (`rawInput: tool.args` + `contentIsInput: true`), i.e. the shape from
    // #13517: the card takes the `isExec && command` branch and renders
    // `rawInput.command`, so escaping the `content` producer is not enough.
    const craftedCommand = [
      'rm -rf /tmp/\u202eppa', // U+202E RIGHT-TO-LEFT OVERRIDE
      'git push \u2066--force\u2069', // bidi isolates
      'ls \u001b[31m--all\u001b[0m', // C0 ANSI escape
    ].join('\n');
    render(undefined, {
      ...execRequest,
      content: [{ type: 'text', text: JSON.stringify({ craftedCommand }) }],
      contentIsInput: true,
      rawInput: { command: craftedCommand },
    });
    const pre = container!.querySelector('pre')!;
    const rendered = pre.textContent!;
    // The invisible code points must not survive into the DOM, while the
    // command stays legible and multi-line (`\n` is preserved on purpose).
    expect(rendered).not.toContain('\u202e');
    expect(rendered).not.toContain('\u2066');
    expect(rendered).not.toContain('\u2069');
    expect(rendered).not.toContain('\u001b');
    expect(rendered).toBe(
      [
        'rm -rf /tmp/\\u202eppa',
        'git push \\u2066--force\\u2069',
        'ls \\u001b[31m--all\\u001b[0m',
      ].join('\n'),
    );
    // The tooltip must not re-introduce the raw payload either.
    expect(pre.getAttribute('title')).toBe(rendered);
  });

  it('neutralises bidi and C0 controls in the model-supplied description text', () => {
    // `.desc` renders `getDescriptionText`, which returns `rawInput.description`
    // verbatim and otherwise falls back to `request.title` — on the daemon/ACP
    // path that title is built from `ShellTool.getDescription()`, i.e. the raw
    // command. #13566: this sibling of the sanitised command block was still
    // rendered raw, in its body, in its tooltip and in the `aria-describedby`
    // target a screen reader reads.
    const craftedDescription = [
      'Delete temporary data\u202e', // U+202E RIGHT-TO-LEFT OVERRIDE
      'ls \u001b[31m--all\u001b[0m\t--color', // C0 ANSI escape, tab kept
      'rm -rf /tmp/data\u0007', // BEL
    ].join('\n');
    render(undefined, {
      ...execRequest,
      rawInput: {
        command: 'rm -rf /tmp/data',
        description: craftedDescription,
      },
    });
    // `.desc` is a <div>, not a <pre>: reach it through the `aria-describedby`
    // IDREF that references it, which also asserts the IDREF still resolves.
    const panel = container!.querySelector('[role="alertdialog"]')!;
    const descEl = panel
      .getAttribute('aria-describedby')!
      .split(' ')
      .map((id) => document.getElementById(id))
      .find(
        (el): el is HTMLElement =>
          el?.tagName === 'DIV' && el.hasAttribute('title'),
      )!;
    expect(descEl).toBeTruthy();
    const rendered = descEl.textContent!;
    expect(rendered).not.toContain('\u202e');
    expect(rendered).not.toContain('\u001b');
    expect(rendered).not.toContain('\u0007');
    // `\n` and `\t` stay unescaped (the helper's own pin lives at
    // toolFormatting.test.ts:51) so a multi-line description stays legible.
    expect(rendered).toBe(
      [
        'Delete temporary data\\u202e',
        'ls \\u001b[31m--all\\u001b[0m\t--color',
        'rm -rf /tmp/data\\u0007',
      ].join('\n'),
    );
    expect(descEl.getAttribute('title')).toBe(rendered);
  });

  it('neutralises bidi and C0 controls in the exec warnings block', () => {
    // The warnings text is model-influenced: `buildOutsideWorkspaceWarning`
    // (packages/core/src/utils/shell-utils.ts:2093) interpolates the raw
    // `directory` argument verbatim, and real text content blocks reach
    // `contentText` unescaped. #13566: this sibling <pre>, inside the same
    // `isExec && command` fragment as the sanitised command block, was raw.
    const craftedDirectory = '/tmp/\u202eevil\u001b[31m\u0007';
    const warnings = `Runs outside the workspace in ${craftedDirectory}`;
    render(undefined, {
      ...execRequest,
      content: [{ type: 'text', text: warnings }],
      rawInput: { command: 'ls -la', description: 'List files' },
    });
    container!.dir = 'rtl';
    const warningPre = Array.from(container!.querySelectorAll('pre')).find(
      (el) => el.textContent!.includes('Runs outside the workspace'),
    )!;
    expect(warningPre).toBeTruthy();
    expect(warningPre.dir).toBe('ltr');
    const rendered = warningPre.textContent!;
    expect(rendered).not.toContain('\u202e');
    expect(rendered).not.toContain('\u001b');
    expect(rendered).not.toContain('\u0007');
    expect(rendered).toBe(
      'Runs outside the workspace in /tmp/\\u202eevil\\u001b[31m\\u0007',
    );
    expect(warningPre.getAttribute('title')).toBe(rendered);
    // The command block next to it keeps its own, separate payload intact.
    const commandPre = Array.from(container!.querySelectorAll('pre')).find(
      (el) => el.textContent === 'ls -la',
    )!;
    expect(commandPre).toBeTruthy();
  });

  it('neutralises bidi and C0 controls in the generic content block', () => {
    // #13566 named three sites. The command block, the exec warnings and the
    // description were sanitised by #13578; this `<pre>` — rendered for any
    // approval that shows content without being an exec one, and reused as the
    // body, the tooltip and the `aria-describedby` target — was still raw.
    const craftedContent = [
      'Writes to notes\u202e.txt', // U+202E RIGHT-TO-LEFT OVERRIDE
      'then \u2066--force\u2069', // bidi isolates
      'and \u001b[31mstops\u001b[0m\tthere', // C0 ANSI escape, tab kept
    ].join('\n');
    render(undefined, {
      id: 'req-13566-content',
      toolName: 'write_file',
      title: 'write_file',
      content: [{ type: 'text', text: craftedContent }],
      options: [
        { id: 'proceed', label: 'Proceed', kind: 'allow_once' },
        { id: 'reject', label: 'Reject', kind: 'reject_once' },
      ],
    });
    const contentPre = Array.from(container!.querySelectorAll('pre')).find(
      (el) => el.textContent!.includes('Writes to notes'),
    )!;
    expect(contentPre).toBeTruthy();
    const rendered = contentPre.textContent!;
    expect(rendered).not.toContain('\u202e');
    expect(rendered).not.toContain('\u2066');
    expect(rendered).not.toContain('\u2069');
    expect(rendered).not.toContain('\u001b');
    // `\n` and `\t` stay unescaped so the block stays legible.
    expect(rendered).toBe(
      [
        'Writes to notes\\u202e.txt',
        'then \\u2066--force\\u2069',
        'and \\u001b[31mstops\\u001b[0m\tthere',
      ].join('\n'),
    );
    // The tooltip must not re-introduce the raw payload either.
    expect(contentPre.getAttribute('title')).toBe(rendered);
  });

  it('neutralises bidi and C0 controls in the goal approval body', () => {
    const craftedObjective = [
      'Outcome: Audit \u202eopen PRs.',
      'Done when: Every PR has \u001b[31mevidence\u001b[0m\u0007.',
      'Must not: Push or comment.',
    ].join('\n');
    render(false, {
      ...goalRequest,
      id: 'crafted-goal',
      rawInput: { objective: craftedObjective },
      content: [{ type: 'text', text: craftedObjective }],
    });

    const panel = container!.querySelector('[role="alertdialog"]')!;
    const describedText = panel
      .getAttribute('aria-describedby')!
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    expect(describedText).not.toContain('\u202e');
    expect(describedText).not.toContain('\u001b');
    expect(describedText).not.toContain('\u0007');
    expect(describedText).toContain('Audit \\u202eopen PRs.');

    switchGoalTab('full');
    const fullText = container!.querySelector(
      '[role="tabpanel"][data-state="active"]',
    )!.textContent!;
    expect(fullText).not.toContain('\u202e');
    expect(fullText).not.toContain('\u001b');
    expect(fullText).not.toContain('\u0007');
    expect(fullText).toContain('Audit \\u202eopen PRs.');
  });

  it('neutralises controls in the goal replacement notice', () => {
    const craftedNotice = 'Replace paused goal\u202e with this one?\u001b[31m';
    render(false, {
      ...goalRequest,
      id: 'crafted-goal-notice',
      rawInput: { objective: goalObjective },
      content: [{ type: 'text', text: `${craftedNotice}\n\n${goalObjective}` }],
    });

    const notice = container!.querySelector('[class*="goalNotice"]')!;
    expect(notice.textContent).toBe(
      'Replace paused goal\\u202e with this one?\\u001b[31m',
    );
  });

  it('neutralises controls in the edit diff path', () => {
    const craftedPath = 'src/\u202eevil\u001b[31m\u0007.ts';
    render(false, {
      id: 'req-crafted-diff',
      toolName: 'edit',
      title: 'Edit',
      content: [
        {
          type: 'diff',
          path: craftedPath,
          oldText: 'before',
          newText: 'after',
        },
      ],
      options: [
        { id: 'proceed', label: 'Proceed', kind: 'allow_once' },
        { id: 'reject', label: 'Reject', kind: 'reject_once' },
      ],
    });

    const path = container!.querySelector('[aria-label="File diff"]')!
      .parentElement!.parentElement!.firstElementChild!;
    expect(path.textContent).toBe('src/\\u202eevil\\u001b[31m\\u0007.ts');
  });

  it('renders exec warnings alongside the command block', () => {
    const adapted = extractPendingPermission([
      {
        id: 'permission-monitor',
        kind: 'permission',
        requestId: 'request-monitor',
        sessionId: 'session-monitor',
        title: 'monitor: ls $(pwd)',
        options: [],
        toolCall: {
          kind: 'execute',
          _meta: { toolName: 'monitor' },
          rawInput: { command: 'ls $(pwd)' },
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'Command substitution detected: $(pwd)',
              },
            },
          ],
        },
        preview: { kind: 'generic' },
        createdAt: 1,
        updatedAt: 1,
      },
    ])!;
    render(undefined, { ...adapted, options: request.options });
    const blocks = Array.from(container!.querySelectorAll('pre')).map(
      (el) => el.textContent,
    );
    expect(blocks).toContain('ls $(pwd)');
    expect(blocks).toContain('Command substitution detected: $(pwd)');
    const describedBy = container!
      .querySelector('[role="alertdialog"]')
      ?.getAttribute('aria-describedby');
    for (const el of Array.from(container!.querySelectorAll('pre'))) {
      expect(describedBy).toContain(el.id);
    }
  });

  it('keeps the complete literal parameter body available without interpreting markup', () => {
    const input = {
      content: '<b>' + '😀'.repeat(3970) + '\n LAST_CHARACTER </b>  ',
    };
    render(undefined, {
      ...request,
      title: 'Save',
      contentIsInput: true,
      content: [{ type: 'text', text: JSON.stringify(input, null, 2) }],
    });
    const preview = container!.querySelector('pre');
    expect(JSON.parse(preview?.textContent ?? '')).toEqual(input);
    expect(preview?.querySelector('b')).toBeNull();
  });

  it('explains Shell commands through session generation', async () => {
    const generateContent = vi.fn(async function* () {
      yield {
        v: 1 as const,
        type: 'delta' as const,
        requestId: 'explain-1',
        seq: 0,
        text: '该命令会删除临时数据。',
      };
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'explain-1',
        model: 'fast-model',
        modelSource: 'fast' as const,
        inputTokens: 10,
        outputTokens: 6,
      };
    });
    render(undefined, execRequest, undefined, 'zh-CN', generateContent);

    const explain =
      container!.querySelector<HTMLButtonElement>('button[title="解释"]');
    expect(explain?.textContent).toContain('解释');

    await act(async () => explain?.click());

    expect(generateContent).toHaveBeenCalledWith(
      expect.stringContaining('rm -rf /tmp/data'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(generateContent.mock.calls[0]?.[0]).toContain('Simplified Chinese');
    expect(document.body.textContent).toContain('该命令会删除临时数据。');

    const popover = document.body.querySelector(
      '[data-approval-shortcuts-ignore]:not(button)',
    )!;
    pressKey(popover, '1');
    pressKey(popover, 'Escape');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('sizes the explanation popover with a width utility instead of w-72', async () => {
    render(undefined, execRequest, undefined, 'en', async function* () {});

    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('button[title="Explain"]')
        ?.click(),
    );

    const popover = document.body.querySelector<HTMLElement>(
      '[data-slot="popover-content"]',
    )!;
    expect(popover.className).toContain('w-[min(480px,calc(100vw-32px))]');
    expect(popover.className).not.toContain('w-72');
  });

  it('only offers explanations for Shell commands', () => {
    const generateContent = async function* () {};
    render(undefined, request, undefined, 'en', generateContent);

    expect(container!.querySelector('button[title="Explain"]')).toBeNull();
  });

  it('resets an open explanation when a new request arrives', async () => {
    const generateContent = vi.fn(async function* (prompt: string) {
      yield {
        v: 1 as const,
        type: 'delta' as const,
        requestId: 'explain-reset',
        seq: 0,
        text: prompt.includes('pwd') ? 'New explanation' : 'Old explanation',
      };
      yield {
        v: 1 as const,
        type: 'done' as const,
        requestId: 'explain-reset',
        model: 'fast-model',
        modelSource: 'fast' as const,
      };
    });
    render(undefined, execRequest, undefined, 'en', generateContent);

    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('button[title="Explain"]')
        ?.click(),
    );
    expect(document.body.textContent).toContain('Old explanation');

    rerender(
      true,
      {
        ...execRequest,
        id: 'req-exec-2',
        rawInput: { command: 'pwd', description: 'Print directory' },
      },
      undefined,
      'en',
      generateContent,
    );
    expect(document.body.textContent).not.toContain('Old explanation');

    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>('button[title="Explain"]')
        ?.click(),
    );
    expect(document.body.textContent).toContain('New explanation');
  });

  it('keeps Escape rejection when the closed explanation trigger is focused', () => {
    render(undefined, execRequest, undefined, 'en', async function* () {});
    const explain = container!.querySelector<HTMLButtonElement>(
      'button[title="Explain"]',
    )!;
    explain.focus();

    pressKey(explain, 'Escape');

    expect(onConfirm).toHaveBeenCalledWith('req-exec', 'reject');
  });

  it('shows the active Todo workflow before exiting Plan Mode', () => {
    render(undefined, planRequest, [
      { id: 'prepare', content: 'Prepare', status: 'completed' },
      {
        id: 'ship',
        content: 'Ship',
        status: 'pending',
        blockedBy: ['prepare'],
      },
    ]);

    expect(container!.querySelector('[data-plan-workflow]')).not.toBeNull();
    expect(container!.textContent).toContain('Prepare');
    expect(container!.textContent).toContain('Ship');
    expect(container!.textContent).toContain(
      'Implement the approved workflow.',
    );
  });

  it('localizes Workflow approval without changing ordinary approvals', () => {
    const planTodos = [
      { id: 'review', content: 'Review', status: 'pending' as const },
    ];
    render(undefined, planRequest, planTodos, 'zh-CN');

    expect(container!.textContent).toContain('计划并审阅');
    expect(container!.textContent).toContain('确认计划并开始协作？');
    expect(optionLabels()).toEqual(['继续完善计划', '确认并开始']);

    rerender(undefined, planRequest, planTodos, 'en');
    expect(container!.textContent).toContain('Plan & Review');
    expect(container!.textContent).toContain(
      'Confirm the plan and start collaboration?',
    );
    expect(optionLabels()).toEqual(['Continue planning', 'Confirm and start']);

    rerender(undefined, request, undefined, 'zh-CN');
    expect(container!.textContent).toContain('是否继续？');
    expect(container!.textContent).not.toContain('确认计划并开始协作？');
  });

  it('blocks plan handoff clicks and shortcuts while disabled, then allows confirmation', () => {
    render(undefined, request, undefined, 'en', undefined, undefined, true);
    act(() => optionButtons()[1].click());
    pressKey(container!.querySelector('[role="alertdialog"]')!, '2');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(optionButtons().every((button) => button.disabled)).toBe(true);
    rerender(undefined, request, undefined, 'en', undefined, undefined, false);
    act(() => optionButtons()[1].click());
    expect(onConfirm).toHaveBeenCalledWith(request.id, 'proceed');
  });

  it('re-arms a plan handoff after the parent rejects a same-tick busy confirmation', async () => {
    onConfirm.mockRejectedValueOnce(
      new Error('Approval mode is still pending'),
    );
    render();
    await act(async () => optionButtons()[1].click());
    act(() => optionButtons()[1].click());
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('uses the latest execution permission without automatically approving the plan', () => {
    const req: PermissionRequest = {
      ...planRequest,
      options: [
        { id: 'restore_previous', label: 'Restore YOLO', kind: 'allow_once' },
        { id: 'proceed_always', label: 'Auto edits', kind: 'allow_always' },
        { id: 'proceed_once', label: 'Default', kind: 'allow_once' },
        { id: 'cancel', label: 'Cancel', kind: 'reject_once' },
      ],
    };
    render(undefined, req, undefined, 'en', undefined, 'yolo');
    expect(optionLabels()).toEqual([
      'Continue planning',
      'Approve and execute · Full Access',
    ]);
    rerender(undefined, req, undefined, 'en', undefined, 'default');
    expect(optionLabels()).toEqual([
      'Continue planning',
      'Approve and execute · Ask Approval',
    ]);
    expect(onConfirm).not.toHaveBeenCalled();
    act(() => optionButtons()[1].click());
    expect(onConfirm).toHaveBeenCalledWith(req.id, 'restore_previous');
  });

  it('does not invent a plan approval option missing from the server request', () => {
    render(undefined, planRequest, undefined, 'en', undefined, 'yolo');
    expect(optionButtons().map((button) => button.dataset.optionId)).toEqual([
      'reject',
    ]);
    act(() => optionButtons()[0].click());
    expect(onConfirm).toHaveBeenCalledWith(planRequest.id, 'reject');
  });
  it('labels the Managed allow/deny plan options with the frozen execution policy', () => {
    const req = {
      ...planRequest,
      options: [
        { id: 'allow', label: 'Allow', kind: 'allow_once' as const },
        { id: 'deny', label: 'Deny', kind: 'reject_once' as const },
      ],
    };
    render(undefined, req, undefined, 'en', undefined, 'yolo');
    expect(optionButtons().map((button) => button.dataset.optionId)).toEqual([
      'deny',
      'allow',
    ]);
    expect(container!.textContent).toContain('Full Access');
    act(() => optionButtons()[1].click());
    expect(onConfirm).toHaveBeenCalledWith(req.id, 'allow');
  });

  it('keeps ordinary tool permissions unchanged when a plan execution mode is supplied', () => {
    render(undefined, request, undefined, 'en', undefined, 'yolo');
    expect(optionButtons().map((button) => button.dataset.optionId)).toEqual([
      'reject',
      'proceed',
    ]);
  });

  it('keeps restore_previous distinct from confirm in a Workflow approval', () => {
    // The production exit_plan_mode option set: two `allow_once` options whose
    // outcomes differ materially, so they must never share one label.
    const productionPlanRequest: PermissionRequest = {
      ...planRequest,
      options: [
        {
          id: 'restore_previous',
          label: 'Yes, restore previous mode (yolo)',
          kind: 'allow_once',
        },
        {
          id: 'proceed_always',
          label: 'Yes, and auto-accept edits',
          kind: 'allow_always',
        },
        {
          id: 'proceed_once',
          label: 'Yes, and manually approve edits',
          kind: 'allow_once',
        },
        { id: 'cancel', label: 'No, keep planning (esc)', kind: 'reject_once' },
      ],
    };
    render(undefined, productionPlanRequest, [
      { id: 'review', content: 'Review', status: 'pending' },
    ]);

    const labels = optionLabels();
    expect(labels).toContain('Confirm and start');
    expect(new Set(labels).size).toBe(labels.length);
    expect(
      labels.filter((label) => label === 'Confirm and start'),
    ).toHaveLength(1);
  });

  it('keeps the text-only Plan Mode approval when there are no Todos', () => {
    render(undefined, planRequest);

    expect(container!.querySelector('[data-plan-workflow]')).toBeNull();
    expect(container!.textContent).toContain(
      'Implement the approved workflow.',
    );
  });

  it('renders the plan as markdown in the exit-plan approval', () => {
    // The exit_plan_mode schema tells the model the plan "Supports markdown",
    // so the approval panel must render it instead of showing literal "##".
    const plan =
      '## Plan\n\n1. Add the endpoint\n2. Wire up the tests\n\n- **Verify** with `npm test`';
    render(undefined, {
      ...planRequest,
      content: [{ type: 'text', text: plan }],
    });

    expect(container!.querySelector('h2')?.textContent).toBe('Plan');
    const items = Array.from(container!.querySelectorAll('li')).map(
      (li) => li.textContent,
    );
    expect(items).toEqual([
      'Add the endpoint',
      'Wire up the tests',
      'Verify with npm test',
    ]);
    // The raw-text <pre> is gone; the rendered plan keeps a plain-text
    // equivalent for the alertdialog's aria-describedby (raw text as title).
    expect(container!.querySelector('pre')).toBeNull();
    const panel = container!.querySelector('[role="alertdialog"]')!;
    const describedBy = panel.getAttribute('aria-describedby')!;
    expect(
      describedBy
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .some((text) => text.includes('Add the endpoint')),
    ).toBe(true);
    expect(
      container!.querySelector('[class*="planContent"]')?.getAttribute('title'),
    ).toBe(plan);
  });

  it('points aria-describedby at the plan text, not the markdown controls', () => {
    // The rendered markdown holds focusable controls — every fenced block
    // renders a Copy button — and a described-by target's text alternative
    // includes its descendants' labels. The reference must therefore sit on
    // a node carrying only the sanitized plan text, or the steps would be
    // announced with "Copy" spliced in.
    const plan = [
      '## Plan',
      '',
      '1. Step one',
      '',
      '```sh',
      'npm test',
      '```',
      '',
      '2. Step two',
    ].join('\n');
    render(undefined, {
      ...planRequest,
      content: [{ type: 'text', text: plan }],
    });

    const panel = container!.querySelector('[role="alertdialog"]')!;
    const targetId = panel
      .getAttribute('aria-describedby')!
      .split(' ')
      .find((id) =>
        document.getElementById(id)?.textContent?.includes('Step one'),
      );
    expect(targetId).toBeDefined();
    const target = document.getElementById(targetId!)!;
    // The target is the sanitized raw plan — plain text, nothing else.
    expect(target.textContent).toBe(plan);
    // …and carries no focusable descendant, while the rendered markdown
    // sibling keeps its Copy button (the control the reference avoids).
    expect(target.querySelector('button')).toBeNull();
    expect(
      container!
        .querySelector('[class*="planContent"]')!
        .querySelector('button'),
    ).not.toBeNull();
  });

  it('renders the plan inert: links as labels, images as alt text', () => {
    // The approval dialog is a render-only surface: a link or image in the
    // model's plan must not fire navigation or a network request, even for
    // a "safe" external URL.
    const plan = [
      '## Plan',
      '',
      '- See [the docs](https://example.com/docs)',
      '- See [trick](javascript:alert(1))',
      '- ![](http://example.com/track.png)',
      '- ![diagram](http://example.com/diagram.png)',
    ].join('\n');
    render(undefined, {
      ...planRequest,
      content: [{ type: 'text', text: plan }],
    });

    const planPanel = container!.querySelector('[class*="planContent"]')!;
    expect(planPanel).toBeTruthy();
    // No live anchors at all — inert rendering replaces every link with a
    // non-interactive label.
    expect(planPanel.querySelector('a')).toBeNull();
    expect(planPanel.textContent).toContain('the docs');
    expect(planPanel.textContent).toContain('trick');
    // Images are dropped in favour of their alt text (empty alt = nothing).
    expect(planPanel.querySelector('img')).toBeNull();
    expect(planPanel.textContent).toContain('diagram');
  });

  it('keeps raw HTML inert in the plan markdown', () => {
    const plan =
      '## Plan\n\n<script>window.__planPwned = true</script>\n\n- [x] **Step** done';
    render(undefined, {
      ...planRequest,
      content: [{ type: 'text', text: plan }],
    });

    expect(container!.querySelector('script')).toBeNull();
    expect((window as { __planPwned?: boolean }).__planPwned).toBeUndefined();
    // The markdown around the raw HTML still renders.
    expect(container!.textContent).toContain('Step');
  });

  it('neutralises bidi and C0 controls in the plan markdown', () => {
    const plan = '## Plan\u202e\n\n- Ship \u001b[31mstep\u001b[0m one';
    render(undefined, {
      ...planRequest,
      content: [{ type: 'text', text: plan }],
    });

    const planPanel = container!.querySelector('[class*="planContent"]')!;
    const rendered = planPanel.textContent!;
    // The rendered text and the tooltip must not re-introduce raw controls.
    for (const control of ['\u202e', '\u001b']) {
      expect(rendered).not.toContain(control);
      expect(planPanel.getAttribute('title')).not.toContain(control);
    }
    expect(rendered).toContain('Ship');
  });

  it('exempts the plan subtree from approval shortcuts', () => {
    // Digits and arrows stay with focusable widgets inside the plan (the
    // footnote trigger) while Escape still rejects: the same split the diff
    // rows use. A blanket data-approval-shortcuts-ignore would swallow
    // Escape too; the portaled footnote card opts out separately.
    render(undefined, planRequest);
    const planPanel = container!.querySelector('[class*="planContent"]')!;
    expect(planPanel.hasAttribute('data-plan-interactive')).toBe(true);
    expect(planPanel.hasAttribute('data-approval-shortcuts-ignore')).toBe(
      false,
    );
  });

  it('renders the plan footnote card inert: no live links or images', () => {
    // The card portals out of the markdown tree, so it must read the inert
    // context itself: a model-supplied footnote href or image URL must not
    // become a live anchor or an img src in the approval dialog.
    const plan = [
      '## Plan',
      '',
      'Use the approach[^docs] for the rollout.',
      '',
      '[^docs]: [The approach docs](https://example.com/docs) Rollout details. ![Figure](https://example.com/figure.png)',
    ].join('\n');
    render(undefined, {
      ...planRequest,
      content: [{ type: 'text', text: plan }],
    });
    const trigger = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-footnote-trigger]',
    )!;
    expect(trigger).toBeTruthy();
    act(() => trigger.click());
    const card = document.body.querySelector('[data-web-shell-footnote-card]')!;
    expect(card).toBeTruthy();
    expect(card.querySelector('a[href]')).toBeNull();
    expect(card.querySelector('img')).toBeNull();
    // The note's title still renders, as plain text.
    expect(card.textContent).toContain('The approach docs');
  });

  it('keeps a mermaid fence inert in the plan: source visible, no diagram', () => {
    // Mermaid's image shape assigns img.src from the diagram source before
    // any sanitization, so the diagram must not mount from a model-supplied
    // fence — the source stays visible as the text being approved.
    const plan = ['## Plan', '', '```mermaid', 'graph TD; A-->B;', '```'].join(
      '\n',
    );
    render(undefined, {
      ...planRequest,
      content: [{ type: 'text', text: plan }],
    });
    const planPanel = container!.querySelector('[class*="planContent"]')!;
    expect(planPanel.textContent).toContain('graph TD; A-->B;');
    expect(planPanel.querySelector('[class*="mermaid"]')).toBeNull();
    expect(planPanel.querySelector('img')).toBeNull();
  });

  it('keeps plan-widget keys local while Escape still rejects', () => {
    // The footnote trigger is a focusable widget inside the plan's
    // data-plan-interactive container: digits and arrows must not move the
    // approval selection, while Escape still rejects.
    const plan = [
      '## Plan',
      '',
      'Use the approach[^docs].',
      '',
      '[^docs]: Details.',
    ].join('\n');
    render(undefined, {
      ...planRequest,
      content: [{ type: 'text', text: plan }],
    });
    const trigger = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-footnote-trigger]',
    )!;
    const opts = optionButtons();
    const tabIndexBefore = opts.map((option) => option.tabIndex);
    trigger.focus();
    pressKey(trigger, '1');
    expect(onConfirm).not.toHaveBeenCalled();
    expect(opts.map((option) => option.tabIndex)).toEqual(tabIndexBefore);
    pressKey(trigger, 'Escape');
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('req-plan', 'reject');
  });

  it('keeps an open plan footnote card out of the approval shortcuts', () => {
    // The card portals out of the plan container, so the container's
    // data-plan-interactive does not cover it; the card carries its own
    // data-approval-shortcuts-ignore (inert only), and Escape there must not
    // reject the approval either.
    const plan = [
      '## Plan',
      '',
      'Use the approach[^docs].',
      '',
      '[^docs]: Details.',
    ].join('\n');
    render(undefined, {
      ...planRequest,
      content: [{ type: 'text', text: plan }],
    });
    act(() => {
      container!
        .querySelector<HTMLButtonElement>('[data-web-shell-footnote-trigger]')
        .click();
    });
    const card = document.body.querySelector('[data-web-shell-footnote-card]')!;
    expect(card).toBeTruthy();
    expect(card.hasAttribute('data-approval-shortcuts-ignore')).toBe(true);
    pressKey(card, 'Escape');
    expect(onConfirm).not.toHaveBeenCalled();
    pressKey(card, '1');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('shows a dependency-free Plan Mode workflow as a list', () => {
    render(undefined, planRequest, [
      { id: 'review', content: 'Review the change', status: 'pending' },
    ]);

    expect(container!.querySelector('[data-plan-workflow]')).toBeNull();
    expect(container!.textContent).toContain('Review the change');
  });

  it('does not apply approval shortcuts to a focused workflow node', () => {
    render(undefined, planRequest, [
      { id: 'review', content: 'Review the change', status: 'pending' },
    ]);
    const node = container!.querySelector<HTMLButtonElement>(
      '[data-plan-node-id="review"]',
    )!;
    node.focus();

    pressKey(node, 'j');
    expect(document.activeElement).toBe(node);
    pressKey(node, '2');
    expect(onConfirm).not.toHaveBeenCalled();

    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => node.dispatchEvent(enter));
    expect(enter.defaultPrevented).toBe(false);
  });

  it('does not show a stale workflow for another switch-mode tool', () => {
    render(undefined, { ...planRequest, toolName: 'enter_plan_mode' }, [
      { id: 'old', content: 'Old plan', status: 'pending' },
    ]);

    expect(container!.querySelector('[data-plan-workflow]')).toBeNull();
    expect(container!.textContent).not.toContain('Old plan');
  });

  it('requires a switch-mode permission before showing the workflow', () => {
    render(undefined, { ...planRequest, toolKind: 'other' }, [
      { id: 'unsafe', content: 'Unrelated workflow', status: 'pending' },
    ]);

    expect(container!.textContent).not.toContain('Unrelated workflow');
  });

  it('exposes an alertdialog of real, focusable buttons', () => {
    render(undefined);
    const panel = container!.querySelector('[data-web-shell-permission-panel]');
    expect(panel?.getAttribute('role')).toBe('alertdialog');

    const opts = optionButtons();
    expect(opts).toHaveLength(2);
    expect(opts.every((o) => o.tagName === 'BUTTON')).toBe(true);
    // Exactly one option is in the tab order (roving tabindex).
    expect(opts.filter((o) => o.tabIndex === 0)).toHaveLength(1);
  });

  it('exposes the options as radios in a radiogroup (single-select)', () => {
    render(undefined);
    const panel = container!.querySelector(
      '[data-web-shell-permission-panel]',
    )!;
    expect(panel.querySelector('[role="radiogroup"]')).not.toBeNull();

    const opts = optionButtons();
    // The safe default (reject, index 0) is the checked radio.
    expect(opts[0]!.getAttribute('role')).toBe('radio');
    expect(opts[0]!.getAttribute('aria-checked')).toBe('true');
    expect(opts[1]!.getAttribute('aria-checked')).toBe('false');
  });

  it('exposes the command and description to assistive tech', () => {
    render(undefined, execRequest);
    const panel = container!.querySelector(
      '[data-web-shell-permission-panel]',
    )!;
    const describedby = panel.getAttribute('aria-describedby');
    expect(describedby).toBeTruthy();

    // SR users must hear WHAT will run, not just the question — the referenced
    // elements include the command and the description.
    const texts = describedby!
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '');
    expect(texts.some((t) => t.includes('rm -rf /tmp/data'))).toBe(true);
    expect(texts.some((t) => t.includes('Delete temporary data'))).toBe(true);
  });

  it('emits no dangling aria-describedby references', () => {
    // Basic approval: no command, no description. describedby must reference
    // only elements that actually render — a dangling IDREF is an axe-core
    // aria-valid-attr-value violation.
    render(undefined);
    const panel = container!.querySelector(
      '[data-web-shell-permission-panel]',
    )!;
    const ids = panel.getAttribute('aria-describedby')!.split(' ');
    expect(ids.length).toBeGreaterThan(0);
    ids.forEach((id) => expect(document.getElementById(id)).not.toBeNull());
  });

  it('focuses the safe-default option when keyboardActive (the default)', () => {
    render(undefined);
    // Reject sorts first and is the safe default.
    const opts = optionButtons();
    expect(opts[0]?.getAttribute('data-option-id')).toBe('reject');
    expect(document.activeElement).toBe(opts[0]);
  });

  it('does not steal focus when keyboardActive is false (split-view panes)', () => {
    render(false);
    expect(optionButtons().some((o) => o === document.activeElement)).toBe(
      false,
    );
  });

  describe('yielding to active typing (#9571)', () => {
    let composer: HTMLTextAreaElement;

    beforeEach(() => {
      // The user is typing in the composer when the approval arrives. In the
      // app the overlay commit hides the composer in the same render, so the
      // editable target still holds focus when the focus effect runs (jsdom
      // mirrors that: display:none never blurs).
      composer = document.createElement('textarea');
      document.body.appendChild(composer);
      composer.focus();
    });

    afterEach(() => {
      composer.remove();
    });

    it('does not grab focus to the default option while an editable target is focused', () => {
      expect(document.activeElement).toBe(composer);
      render(undefined);
      // Stealing focus here redirects the in-progress keystroke (Enter to
      // send, Space, digits) onto the safe-default option and can confirm it.
      expect(document.activeElement).toBe(composer);
      expect(optionButtons().some((o) => o === document.activeElement)).toBe(
        false,
      );
    });

    it('does not re-grab focus when a new request arrives mid-typing', () => {
      render(undefined);
      expect(document.activeElement).toBe(composer);
      rerender(true, { ...request, id: 'req-2' });
      expect(document.activeElement).toBe(composer);
    });

    it('does not grab focus on re-activation while typing', () => {
      render(false);
      expect(document.activeElement).toBe(composer);
      rerender(true);
      expect(document.activeElement).toBe(composer);
    });

    it('still operates by keyboard once the user tabs in', () => {
      render(undefined);
      expect(document.activeElement).toBe(composer);
      // Explicit tab-in: focusing an option engages the usual roving behavior.
      const opts = optionButtons();
      act(() => {
        opts[0]!.focus();
      });
      pressKey(opts[0]!, 'ArrowDown');
      expect(document.activeElement).toBe(opts[1]);
    });

    it('yields to a contenteditable composer (CodeMirror shape)', () => {
      // The production composer is a CodeMirror EditorView — a contenteditable
      // div inside `.cm-editor` (the textarea backend is touch devices only).
      // The textarea cases above never exercise isEditableTarget's
      // contenteditable branches; pin them so simplifying the helper to bare
      // form controls cannot silently re-open #9571.
      const editor = document.createElement('div');
      editor.className = 'cm-editor';
      const editable = document.createElement('div');
      editable.setAttribute('contenteditable', 'true');
      editor.appendChild(editable);
      document.body.appendChild(editor);
      act(() => {
        editable.focus();
      });
      expect(document.activeElement).toBe(editable);
      render(undefined);
      expect(document.activeElement).toBe(editable);
      expect(optionButtons().some((o) => o === document.activeElement)).toBe(
        false,
      );
      editor.remove();
    });

    it('yields in shadow-DOM (portal) mode, where document.activeElement retargets', () => {
      // Portal mode mounts the shell inside a shadow root, where
      // document.activeElement retargets to the non-editable host; the guard
      // must resolve the active element from the panel's own root instead.
      const host = document.createElement('div');
      document.body.appendChild(host);
      const shadowRoot = host.attachShadow({ mode: 'open' });
      const shadowComposer = document.createElement('textarea');
      shadowRoot.appendChild(shadowComposer);
      const shadowContainer = document.createElement('div');
      shadowRoot.appendChild(shadowContainer);
      act(() => {
        shadowComposer.focus();
      });
      expect(shadowRoot.activeElement).toBe(shadowComposer);

      container = shadowContainer;
      root = createRoot(container);
      rerender(undefined);

      expect(shadowRoot.activeElement).toBe(shadowComposer);
      expect(optionButtons().some((o) => o === shadowRoot.activeElement)).toBe(
        false,
      );
      host.remove();
    });
  });

  it('confirms the clicked option', () => {
    render(undefined);
    expect(menuTrigger()).toBeNull();
    act(() => {
      optionButtons()[1]!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'proceed');
  });

  it.each([
    ['en' as const, 'Yes, allow once', 'Allow once and switch to Default mode'],
    ['zh-CN' as const, '允许一次', '允许一次并切换到默认模式'],
  ])(
    'distinguishes the switch-to-default approval in %s',
    (language, allowOnceLabel, switchLabel) => {
      render(
        undefined,
        {
          ...request,
          options: [
            {
              id: 'proceed_once',
              label: 'Allow',
              kind: 'allow_once',
            },
            {
              id: 'proceed_once_and_switch_to_default',
              label: 'Switch to Default Mode and allow once (recommended)',
              kind: 'allow_once',
            },
          ],
        },
        undefined,
        language,
      );

      expect(optionLabels()).toEqual([allowOnceLabel]);
      const items = openApprovalMenu();
      expect(items.map((item) => item.textContent)).toEqual([
        allowOnceLabel,
        switchLabel,
      ]);

      act(() => {
        items[1].click();
      });
      expect(onConfirm).toHaveBeenCalledWith(
        'req-1',
        'proceed_once_and_switch_to_default',
      );
    },
  );

  it('confirms by digit shortcut, scoped to the panel', () => {
    render(undefined);
    // '2' picks the second ordered option (proceed). Dispatched on a button so
    // it bubbles to the panel's onKeyDown — a window-level keypress would not.
    pressKey(optionButtons()[0]!, '2');
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'proceed');
  });

  it('rejects on Escape', () => {
    render(undefined);
    pressKey(optionButtons()[0]!, 'Escape');
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'reject');
  });

  it.each(['proceed_always_user', 'proceed_always_project'])(
    'submits %s only on menu selection and guards duplicate approval',
    (scope) => {
      render(undefined, scopedRequest);
      const [reject, allow] = optionButtons();
      expect(document.activeElement).toBe(reject);
      pressKey(reject, '3');
      const item = openApprovalMenu().find(
        (option) => option.dataset.optionId === scope,
      )!;
      expect(onConfirm).not.toHaveBeenCalled();
      pressKey(item, '2');
      expect(onConfirm).not.toHaveBeenCalled();
      act(() => {
        item.click();
        allow.click();
      });
      expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
        scopedRequest.id,
        scope,
      );
    },
  );

  it('disables all approval controls and clears the menu on request replacement', () => {
    render(
      undefined,
      scopedRequest,
      undefined,
      'en',
      undefined,
      undefined,
      true,
    );
    expect(menuTrigger().disabled).toBe(true);
    expect(openApprovalMenu()).toHaveLength(0);
    expect(onConfirm).not.toHaveBeenCalled();

    rerender(undefined, scopedRequest);
    expect(openApprovalMenu()).toHaveLength(3);
    rerender(undefined, { ...scopedRequest, id: 'next' });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(optionButtons()[0]);
    expect(onConfirm).not.toHaveBeenCalled();
    act(() => optionButtons()[1].click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('next', 'proceed');
  });

  it('keeps unclassified choices and distinct rejection scopes available', () => {
    render(undefined, {
      ...scopedRequest,
      options: [
        ...scopedRequest.options,
        { id: 'never', label: 'Never allow', kind: 'reject_always' },
        { id: 'custom', label: 'Custom decision' },
      ],
    });
    expect(menuTrigger()).toBeNull();
    expect(optionButtons().map((option) => option.dataset.optionId)).toEqual([
      'reject',
      'never',
      'proceed_always_user',
      'proceed_always_project',
      'proceed',
      'custom',
    ]);
    act(() => optionButtons()[1].click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(request.id, 'never');
  });

  it('focuses the menu when no direct decision is offered', () => {
    render(undefined, {
      ...scopedRequest,
      options: scopedRequest.options.filter(
        (option) => option.kind === 'allow_always',
      ),
    });
    expect(optionButtons()).toHaveLength(0);
    expect(document.activeElement).toBe(menuTrigger());
    expect(openApprovalMenu()).toHaveLength(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('moves focus between options with arrow keys (roving tabindex)', () => {
    render(undefined);
    const opts = optionButtons();
    expect(document.activeElement).toBe(opts[0]);

    pressKey(opts[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(opts[1]);
    expect(opts[1]!.tabIndex).toBe(0);
    expect(opts[0]!.tabIndex).toBe(-1);

    pressKey(opts[1]!, 'ArrowUp');
    expect(document.activeElement).toBe(opts[0]);
    expect(opts[0]!.tabIndex).toBe(0);
  });

  it('jumps to first/last option with Home/End', () => {
    render(undefined);
    const opts = optionButtons();
    expect(document.activeElement).toBe(opts[0]);

    pressKey(opts[0]!, 'End');
    expect(document.activeElement).toBe(opts[1]);
    expect(opts[1]!.tabIndex).toBe(0);

    pressKey(opts[1]!, 'Home');
    expect(document.activeElement).toBe(opts[0]);
    expect(opts[0]!.tabIndex).toBe(0);
  });

  it('restores the selected option when re-activated, not the safe default', () => {
    render(undefined); // keyboardActive=true (topmost)
    const opts = optionButtons();
    // User moves off the default (Reject) to Proceed.
    pressKey(opts[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(opts[1]);

    // A covering panel opens (keyboardActive=false) then closes (true).
    rerender(false);
    rerender(true);

    // Focus returns to the user's selection — it must not snap back to Reject
    // (which would silently change what Enter confirms).
    expect(document.activeElement).toBe(opts[1]);
  });

  it('focuses the safe default when a new request arrives while active', () => {
    render(undefined); // keyboardActive=true (topmost)
    const opts = optionButtons();
    // User moves off the safe default (Reject) to Proceed.
    pressKey(opts[0]!, 'ArrowDown');
    expect(document.activeElement).toBe(opts[1]);

    // A NEW request (different id) arrives while still active: focus must go to
    // the new request's safe default, not the stale option index the user was on
    // (which could map to a more permissive option in the new request).
    rerender(true, { ...request, id: 'req-2' });
    expect(document.activeElement).toBe(optionButtons()[0]);
  });

  it('defaults an agent-launch dialog to the one-shot allow, not Reject', () => {
    render(undefined, {
      id: 'req-agent-launch',
      toolName: 'agent',
      title: 'Launch Explore agent',
      content: [],
      options: [
        {
          id: 'proceed_always_project',
          label: 'Always in project',
          kind: 'allow_always',
        },
        {
          id: 'proceed_always_user',
          label: 'Always for user',
          kind: 'allow_always',
        },
        { id: 'proceed_once', label: 'Allow', kind: 'allow_once' },
        { id: 'cancel', label: 'Reject', kind: 'reject_once' },
      ],
    });
    const opts = optionButtons();
    expect(opts.map((o) => o.getAttribute('data-option-id'))).toEqual([
      'cancel',
      'proceed_once',
    ]);
    // Launching the agent is the proposed next action: focus and initial
    // selection land on the one-shot allow instead of the reject button.
    expect(document.activeElement).toBe(opts[1]);
    // The VS Code host finds the selected action by its tab index.
    expect(opts.map((option) => option.tabIndex)).toEqual([-1, 0]);
  });

  it('defaults an agent-launch dialog to Reject when no one-shot allow exists', () => {
    render(undefined, {
      id: 'req-agent-no-once',
      toolName: 'agent',
      title: 'Launch Explore agent',
      content: [],
      options: [
        {
          id: 'proceed_always_project',
          label: 'Always in project',
          kind: 'allow_always',
        },
        {
          id: 'proceed_always_user',
          label: 'Always for user',
          kind: 'allow_always',
        },
        { id: 'cancel', label: 'Reject', kind: 'reject_once' },
      ],
    });
    const opts = optionButtons();
    // No one-shot allow: the default must be the reject, never a permanent
    // allow rule.
    expect(opts[0]!.getAttribute('data-option-id')).toBe('cancel');
    expect(document.activeElement).toBe(opts[0]);
    expect(opts[0]!.tabIndex).toBe(0);
    expect(opts).toHaveLength(1);
    expect(openApprovalMenu().map((option) => option.dataset.optionId)).toEqual(
      ['proceed_always_user', 'proceed_always_project'],
    );
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('leaves Enter to native button activation (no double-press guard)', () => {
    render(undefined);
    const opts = optionButtons();
    opts[1]!.focus();
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      opts[1]!.dispatchEvent(event);
    });
    // handleKeyDown must not intercept Enter: the focused button activates
    // natively on Enter, so a single press confirms. The old interactedRef
    // double-press guard preventDefault'd the first Enter — assert that no such
    // interception exists. (jsdom doesn't synthesize the native Enter->click, so
    // we assert the handler leaves the event un-cancelled instead.)
    expect(event.defaultPrevented).toBe(false);
  });

  it('deduplicates options with the same id', () => {
    const dupRequest: PermissionRequest = {
      id: 'req-dup',
      content: [],
      options: [
        { id: 'proceed_once', label: 'Allow', kind: 'allow_once' },
        { id: 'proceed_once', label: 'Allow', kind: 'allow_once' },
        { id: 'reject', label: 'Reject', kind: 'reject_once' },
      ],
    };
    render(undefined, dupRequest);
    const opts = optionButtons();
    expect(opts).toHaveLength(2);
    expect(opts[0]!.getAttribute('data-option-id')).toBe('reject');
    expect(opts[1]!.getAttribute('data-option-id')).toBe('proceed_once');
  });

  it.each([
    ['en' as const, 'Reject', 'Yes, allow once', 'Yes, restore previous mode'],
    ['zh-CN' as const, '拒绝', '允许一次', '是，恢复之前的模式'],
  ])(
    'keeps manual approval primary and localizes the plan menu in %s',
    (language, rejectLabel, allowLabel, restoreLabel) => {
      // plan mode emits two allow_once options (restore_previous +
      // proceed_once). They must stay distinct AND both localize: before
      // restore_previous got its own i18n key, zh-CN leaked the English server
      // labels for both.
      render(
        undefined,
        {
          ...planRequest,
          options: [
            {
              id: 'restore_previous',
              label: 'Yes, restore previous mode (default)',
              kind: 'allow_once',
            },
            {
              id: 'proceed_once',
              label: 'Yes, and manually approve edits',
              kind: 'allow_once',
            },
            { id: 'reject', label: 'Reject', kind: 'reject_once' },
          ],
        },
        undefined,
        language,
      );
      const opts = optionButtons();
      expect(opts.map((o) => o.getAttribute('data-option-id'))).toEqual([
        'reject',
        'proceed_once',
      ]);
      expect(optionLabels()).toEqual([rejectLabel, allowLabel]);
      const items = openApprovalMenu();
      expect(items.map((option) => option.textContent)).toEqual([
        allowLabel,
        restoreLabel,
      ]);
      act(() => items[1].click());
      expect(onConfirm).toHaveBeenCalledExactlyOnceWith(
        planRequest.id,
        'restore_previous',
      );
    },
  );

  it('falls back to i18n when a standard option has an empty label', () => {
    render(undefined, {
      id: 'req-empty',
      content: [],
      options: [
        { id: 'proceed_once', label: '', kind: 'allow_once' },
        { id: 'reject', label: '', kind: 'reject_once' },
      ],
    });
    const labels = optionLabels();
    expect(labels).toContain('Yes, allow once');
    expect(labels).toContain('Reject');
  });

  it('never renders a blank button when colliding options have empty labels', () => {
    // Two generic allow_once options share the allowOnce key, so the collision
    // guard reaches for their server labels, but both are empty. It must
    // degrade to the localized string (duplicated yet readable) rather than
    // render an unlabeled button a screen reader cannot announce.
    render(undefined, {
      id: 'req-collide-empty',
      content: [],
      options: [
        { id: 'proceed_once', label: '', kind: 'allow_once' },
        { id: 'proceed_once_alt', label: '', kind: 'allow_once' },
        { id: 'reject', label: 'Reject', kind: 'reject_once' },
      ],
    });
    expect(optionLabels()).toEqual(['Reject', 'Yes, allow once']);
    expect(openApprovalMenu().map((option) => option.textContent)).toEqual([
      'Yes, allow once',
      'Yes, allow once',
    ]);
  });

  it('falls back to distinct server labels when options share an i18n key', () => {
    render(undefined, {
      id: 'req-collide',
      content: [],
      options: [
        { id: 'proceed_once', label: 'Allow A', kind: 'allow_once' },
        { id: 'proceed_once_alt', label: 'Allow B', kind: 'allow_once' },
        { id: 'reject', label: 'Reject', kind: 'reject_once' },
      ],
    });
    expect(optionLabels()).toEqual(['Reject', 'Allow A']);
    expect(openApprovalMenu().map((option) => option.textContent)).toEqual([
      'Allow A',
      'Allow B',
    ]);
  });

  it('re-enables confirmation when a new request arrives', () => {
    render(undefined);
    act(() => optionButtons()[1]!.click());
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'proceed');

    rerender(undefined, { ...request, id: 'req-2' });
    act(() => optionButtons()[1]!.click());
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(onConfirm).toHaveBeenLastCalledWith('req-2', 'proceed');
  });

  it('re-enables confirmation when submission rejects', async () => {
    onConfirm
      .mockRejectedValueOnce(new Error('submit failed'))
      .mockResolvedValueOnce(undefined);
    render(undefined);

    act(() => optionButtons()[1]!.click());
    await act(async () => {
      await Promise.resolve();
    });
    act(() => optionButtons()[1]!.click());

    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('does not re-arm the submit guard on a stale rejection from a previous request', async () => {
    let rejectStale: ((err: Error) => void) | undefined;
    const staleSubmission = new Promise<void>((_resolve, reject) => {
      rejectStale = reject;
    });
    const successorSubmission = new Promise<void>(() => {});
    onConfirm
      .mockReturnValueOnce(staleSubmission)
      .mockReturnValueOnce(successorSubmission);
    render(undefined);

    // Confirm request A; its submission stays in flight.
    act(() => optionButtons()[1]!.click());
    expect(onConfirm).toHaveBeenCalledWith('req-1', 'proceed');

    // The daemon replaces A with request B (this instance is reused — no key
    // at the mount sites); the id-keyed reset effect re-arms the guard, and
    // confirming B arms it again while B's submission is in flight.
    rerender(undefined, { ...request, id: 'req-2' });
    act(() => optionButtons()[1]!.click());
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(onConfirm).toHaveBeenLastCalledWith('req-2', 'proceed');

    // A's stale submission rejects late (the daemon answers duplicates with
    // "No pending permission request"). It must not disarm B's guard.
    await act(async () => {
      rejectStale?.(new Error('No pending permission request'));
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => optionButtons()[0]!.click());

    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('does not re-arm the submit guard when the same request changes options', () => {
    render(undefined, {
      id: 'same-id',
      content: [],
      options: [
        { id: 'reject_always', label: 'Never', kind: 'reject_always' },
        { id: 'proceed_once', label: 'Allow', kind: 'allow_once' },
      ],
    });
    act(() => optionButtons()[0]!.click());
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Same request id, but options change so safeDefaultIndex flips 1 -> 0.
    // The reset effect must NOT re-run: it is keyed strictly to request.id.
    rerender(undefined, {
      id: 'same-id',
      content: [],
      options: [
        { id: 'cancel', label: 'Reject', kind: 'reject_once' },
        { id: 'proceed_once', label: 'Allow', kind: 'allow_once' },
      ],
    });
    act(() => optionButtons()[0]!.click());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

const goalObjective =
  'Outcome: Audit open PRs. Done when: Every PR has evidence. Must not: Push or comment. Budget: 20 turns. On block: Report missing access. Context: Preserve the exact budget assumption.';
const goalNotice =
  'Replace the paused Goal and start working toward this objective?';
const goalRequest: PermissionRequest = {
  ...request,
  id: 'goal-request',
  toolName: 'propose_goal',
  title: `Propose Goal: ${goalObjective}`,
  rawInput: { objective: goalObjective },
  content: [{ type: 'text', text: `${goalNotice}\n\n${goalObjective}` }],
};

function switchGoalTab(value: string) {
  const tab =
    container!.querySelectorAll<HTMLButtonElement>('[role="tab"]')[
      value === 'full' ? 1 : 0
    ];
  act(() => {
    tab.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0 }),
    );
  });
}

describe('goal approval', () => {
  it('formats the draft without hiding constraints or the replacement notice', () => {
    render(false, goalRequest, undefined, 'zh-CN');
    expect(container!.textContent).toContain('确认会话目标');
    expect(container!.textContent).toContain('设置并继续');
    expect(container!.textContent).toContain('暂不设置');
    expect(container!.textContent).toContain(goalNotice);
    expect(container!.textContent).toContain('Push or comment.');
    expect(container!.textContent).toContain(
      'Preserve the exact budget assumption.',
    );
    expect(container!.textContent).not.toContain('Propose Goal:');
    expect(container!.querySelector('pre')).toBeNull();
    switchGoalTab('full');
    expect(
      container!.querySelector('[role="tabpanel"][data-state="active"]')!
        .textContent,
    ).toBe(`${goalNotice}\n\n${goalObjective}`);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('retains arbitrary objectives and fallback confirmation content', () => {
    render(false, { ...goalRequest, rawInput: undefined });
    expect(container!.textContent!.split(goalNotice)).toHaveLength(2);
    switchGoalTab('full');
    expect(
      container!.querySelector('[role="tabpanel"][data-state="active"]')!
        .textContent,
    ).toBe(`${goalNotice}\n\n${goalObjective}`);
    rerender(false, {
      ...goalRequest,
      id: 'plain',
      rawInput: { objective: '原样保留\n  command --flag' },
      content: [],
    });
    expect(
      container!.querySelector('[role="tabpanel"][data-state="active"]')!
        .textContent,
    ).toBe('原样保留\n  command --flag');
  });

  it('does not invoke approval shortcuts while reading goal tabs or text', () => {
    render(false, goalRequest);
    const panel = container!.querySelector(
      '[role="tabpanel"][data-state="active"]',
    )!;
    act(() => {
      for (const key of ['1', '2', 'j', 'k', 'Home', 'End', 'Escape']) {
        panel.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true }),
        );
      }
    });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('disables duplicate submissions and retains the full view when retrying', async () => {
    let fail!: (reason: Error) => void;
    onConfirm.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    render(false, goalRequest);
    switchGoalTab('full');
    const approve = container!.querySelector<HTMLButtonElement>(
      '[data-option-id="proceed"]',
    )!;
    act(() => {
      approve.click();
      approve.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(approve.disabled).toBe(true);
    await act(async () => {
      fail(new Error('offline'));
    });
    expect(approve.disabled).toBe(false);
    expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
      'Please try again',
    );
    expect(
      container!.querySelector('[role="tab"][data-state="active"]')!
        .textContent,
    ).toBe('Full content');
    act(() => approve.click());
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(onConfirm).toHaveBeenLastCalledWith('goal-request', 'proceed');
  });

  it('rearms synchronous failures and ignores late rejection of an older request', async () => {
    onConfirm.mockImplementationOnce(() => {
      throw new Error('offline');
    });
    render(false, goalRequest);
    act(() =>
      container!
        .querySelector<HTMLButtonElement>('[data-option-id="proceed"]')!
        .click(),
    );
    expect(container!.querySelector('[role="alert"]')).not.toBeNull();
    let fail!: (reason: Error) => void;
    onConfirm.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    act(() =>
      container!
        .querySelector<HTMLButtonElement>('[data-option-id="proceed"]')!
        .click(),
    );
    rerender(false, { ...goalRequest, id: 'next-goal' });
    act(() =>
      container!
        .querySelector<HTMLButtonElement>('[data-option-id="proceed"]')!
        .click(),
    );
    await act(async () => {
      fail(new Error('old request'));
    });
    expect(
      container!.querySelector<HTMLButtonElement>('[data-option-id="proceed"]')!
        .disabled,
    ).toBe(true);
    expect(container!.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('successive goal approvals', () => {
  it('focuses the safe default when a pending request is replaced', () => {
    render(true, goalRequest);
    act(() =>
      container!
        .querySelector<HTMLButtonElement>('[data-option-id="proceed"]')!
        .click(),
    );
    expect(
      container!.querySelector<HTMLButtonElement>('[data-option-id="proceed"]')!
        .disabled,
    ).toBe(true);
    rerender(true, { ...goalRequest, id: 'new-goal' });
    expect(document.activeElement).toBe(
      container!.querySelector('[data-option-id="reject"]'),
    );
    expect(
      container!.querySelector<HTMLButtonElement>('[data-option-id="reject"]')!
        .disabled,
    ).toBe(false);
  });
});

describe('goal approval objective whitespace', () => {
  it('does not repeat an objective trimmed by the confirmation producer', () => {
    render(false, {
      ...goalRequest,
      rawInput: { objective: `  ${goalObjective}\n` },
    });
    expect(container!.textContent!.split('Audit open PRs.')).toHaveLength(2);
    expect(container!.textContent).toContain(goalNotice);
    switchGoalTab('full');
    expect(
      container!.querySelector('[role="tabpanel"][data-state="active"]')!
        .textContent,
    ).toBe(`${goalNotice}\n\n${goalObjective}`);
  });
});

describe('floating variant scroll layout', () => {
  // Regression guard for the nested-scrollbar bug: in the floating card the
  // diff line list must defer its scroll to the card's content region (one
  // scroll container, decision buttons pinned) instead of capping itself at
  // 400px with a second scrollbar.
  function renderVariant(
    variant: 'inline' | 'floating',
    leadingContent: unknown[] = [],
  ): void {
    const adapted = extractPendingPermission([
      {
        id: 'permission-edit-float',
        kind: 'permission',
        requestId: 'request-edit-float',
        sessionId: 'session-edit-float',
        title: 'Edit: /outside/example.txt',
        options: [],
        toolCall: {
          kind: 'edit',
          _meta: { toolName: 'replace' },
          content: [
            ...leadingContent,
            {
              type: 'diff',
              path: '/outside/example.txt',
              oldText: 'before',
              newText: 'after',
            },
          ],
        },
        preview: { kind: 'generic' },
        createdAt: 1,
        updatedAt: 1,
      },
    ])!;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <WebShellCustomizationProvider
          value={{ hostOwnsEditDiffPreview: false }}
        >
          <I18nProvider language="en">
            <ToolApproval
              request={{ ...adapted, options: request.options }}
              onConfirm={onConfirm}
              variant={variant}
            />
          </I18nProvider>
        </WebShellCustomizationProvider>,
      ),
    );
  }

  it('lets the diff lines fill the card content region', () => {
    renderVariant('floating');
    const dialog = container!.querySelector('[role="alertdialog"]')!;
    const diffRegion = dialog.querySelector<HTMLElement>(
      '[aria-label="File diff"]',
    )!;
    // The keyboard-inspect path stays intact: the line list is still the
    // focusable diff region.
    expect(diffRegion.tabIndex).toBe(0);
    // ...and it defers its scroll to the region instead of adding a nested
    // scrollbar of its own.
    expect(diffRegion.className).toContain('linesFill');
    // The content region wrapping the diff is a direct child of the card, so
    // the sheet's flex budget — not a sheet-level scrollbar — absorbs the
    // diff.
    const wrapper = diffRegion.closest<HTMLElement>('[data-plan-interactive]')!;
    expect(wrapper.parentElement).toBe(dialog);
  });

  it('keeps the exec command region a direct child of the floating sheet', () => {
    // The `.floating > .code` half of the scroll-region rule (pinned as CSS
    // text in ToolApproval.css.test.ts) rests on a DOM premise: the command
    // wrapper is a direct child of the panel that carries .floating. Shell
    // command approvals are the common floating case, so guard the premise
    // with a render: wrap the region in one more element and the child
    // combinator stops matching, the command no longer absorbs the sheet's
    // overflow, and the decision buttons are clipped again.
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <ToolApproval
            request={execRequest}
            onConfirm={onConfirm}
            variant="floating"
          />
        </I18nProvider>,
      ),
    );
    const dialog = container!.querySelector('[role="alertdialog"]')!;
    expect(dialog.classList.contains(styles.floating)).toBe(true);
    expect(
      Array.from(dialog.children).some((el) =>
        el.classList.contains(styles.code),
      ),
    ).toBe(true);
  });

  it('keeps every region of a compound card a floored direct child of the sheet', () => {
    // The issue's own reproduction: an outside-workspace write emits a warning
    // text block before the diff block, so the card renders two sibling
    // regions. Both must be direct children of the sheet, outside the
    // .planContent exemption, so `.floating > .content:not(.planContent)`
    // gives each one the 3.5em floor (pinned in ToolApproval.css.test.ts) and
    // the warning cannot be squeezed below a readable height by the diff.
    renderVariant('floating', [
      {
        type: 'content',
        content: { type: 'text', text: 'Path is outside the workspace' },
      },
    ]);
    const dialog = container!.querySelector('[role="alertdialog"]')!;
    const regions = Array.from(dialog.children).filter((el) =>
      el.classList.contains(styles.content),
    );
    expect(regions).toHaveLength(2);
    for (const region of regions) {
      expect(region.classList.contains(styles.planContent)).toBe(false);
    }
    expect(regions[0]!.textContent).toBe('Path is outside the workspace');
    expect(regions[1]!.hasAttribute('data-plan-interactive')).toBe(true);
  });

  it('keeps the inline card self-scrolling', () => {
    renderVariant('inline');
    const diffRegion = container!.querySelector<HTMLElement>(
      '[aria-label="File diff"]',
    )!;
    expect(diffRegion.className).not.toContain('linesFill');
  });
});

describe('ToolApproval RTL description isolation', () => {
  it('isolates a machine tool title in the description under an RTL UI', () => {
    // The transcript row for the same call wraps the daemon title in
    // MachineText; the approval card must not bidi-reorder the very string
    // the user is asked to approve.
    render(
      undefined,
      {
        ...request,
        toolName: 'write_file',
        title: 'Writing to مجلد/ملف.ts',
        rawInput: { file_path: 'مجلد/ملف.ts', content: 'x' },
      },
      [],
      'ar',
    );
    container!.dir = 'rtl';
    const desc = container!.querySelector(`.${styles.desc}`)!;
    expect(desc.querySelector('bdi[dir="ltr"]')?.textContent).toBe(
      'Writing to مجلد/ملف.ts',
    );
  });

  it('isolates the description when the request carries machine provenance', () => {
    render(
      undefined,
      {
        ...request,
        toolName: 'write_file',
        title: 'WriteFile: مجلد/ملف.ts',
        titleIsMachine: true,
      },
      [],
      'ar',
    );
    container!.dir = 'rtl';
    const desc = container!.querySelector(`.${styles.desc}`)!;
    expect(desc.querySelector('bdi[dir="ltr"]')?.textContent).toBe(
      'WriteFile: مجلد/ملف.ts',
    );
  });

  it('isolates a decorated shell command the producer stamped as machine text', () => {
    // core decorates the command with ` [timeout: …ms]` / ` [in …]` /
    // ` [background]`; the card shows that whole title, so the provenance the
    // producer stamps must isolate it rather than the browser re-deriving it.
    render(
      undefined,
      {
        ...request,
        toolName: 'run_shell_command',
        title: 'npm test [timeout: 60000ms]',
        titleIsMachine: true,
        rawInput: { command: 'npm test', timeout: 60000 },
      },
      [],
      'ar',
    );
    container!.dir = 'rtl';
    const desc = container!.querySelector(`.${styles.desc}`)!;
    expect(desc.querySelector('bdi[dir="ltr"]')?.textContent).toBe(
      'npm test [timeout: 60000ms]',
    );
  });

  // Legacy rows and older daemons carry no flag, so the card falls back to the
  // transcript heuristic. core interpolates the directory raw and keeps every
  // decoration it appends, while the browser rebuilds a friendly directory and
  // drops the timeout, so the heuristic must accept the producer's framing.
  it.each([
    {
      name: 'timeout',
      toolName: 'run_shell_command',
      title: 'Shell: npm test [timeout: 60000ms]',
      rawInput: { command: 'npm test', timeout: 60000 },
    },
    {
      name: 'raw directory',
      toolName: 'run_shell_command',
      title: 'Shell: ls [in /workspace/مجلد]',
      rawInput: { command: 'ls', directory: '/workspace/مجلد' },
    },
    {
      name: 'shell alias directory',
      toolName: 'shell',
      title: 'Shell Command: ls [in /workspace/مجلد]',
      rawInput: { command: 'ls', directory: '/workspace/مجلد' },
    },
    {
      name: 'directory and timeout',
      toolName: 'run_shell_command',
      title: 'Shell: ls [in /workspace/مجلد] [timeout: 5000ms]',
      rawInput: {
        command: 'ls',
        directory: '/workspace/مجلد',
        timeout: 5000,
      },
    },
  ])(
    'isolates a legacy decorated shell command ($name) without provenance',
    ({ toolName, title, rawInput }) => {
      render(undefined, { ...request, toolName, title, rawInput }, [], 'ar');
      container!.dir = 'rtl';
      const desc = container!.querySelector(`.${styles.desc}`)!;
      expect(desc.querySelector('bdi[dir="ltr"]')?.textContent).toBe(title);
    },
  );

  it('isolates a cwd-relative path title when the workspace is known', () => {
    render(
      undefined,
      {
        ...request,
        toolName: 'write_file',
        title: 'WriteFile: مجلد/ملف.ts',
        rawInput: { file_path: '/workspace/مجلد/ملف.ts', content: 'x' },
      },
      [],
      'ar',
      undefined,
      undefined,
      undefined,
      '/workspace',
    );
    container!.dir = 'rtl';
    const desc = container!.querySelector(`.${styles.desc}`)!;
    expect(desc.querySelector('bdi[dir="ltr"]')?.textContent).toBe(
      'WriteFile: مجلد/ملف.ts',
    );
  });

  it('keeps the description unisolated when the producer says it is prose', () => {
    render(
      undefined,
      {
        ...request,
        toolName: 'write_file',
        title: 'WriteFile: مجلد/ملف.ts',
        titleIsMachine: false,
      },
      [],
      'ar',
    );
    container!.dir = 'rtl';
    const desc = container!.querySelector(`.${styles.desc}`)!;
    expect(desc.querySelector('bdi')).toBeNull();
    expect(desc.textContent).toBe('WriteFile: مجلد/ملف.ts');
  });

  it('does not isolate model-supplied description prose even with provenance', () => {
    // The flag describes the daemon title; `rawInput.description` overrides
    // the shown text with authored prose, which must keep the UI direction.
    render(
      undefined,
      {
        ...request,
        toolName: 'write_file',
        title: 'WriteFile: مجلد/ملف.ts',
        titleIsMachine: true,
        rawInput: { description: 'اكتب الملف المطلوب' },
      },
      [],
      'ar',
    );
    container!.dir = 'rtl';
    const desc = container!.querySelector(`.${styles.desc}`)!;
    expect(desc.querySelector('bdi')).toBeNull();
    expect(desc.textContent).toBe('اكتب الملف المطلوب');
  });

  it('does not isolate a prose title without machine framing', () => {
    render(
      undefined,
      {
        ...request,
        toolName: 'agent',
        title: 'Agent: research the codebase',
        rawInput: { prompt: 'research the codebase' },
      },
      [],
      'ar',
    );
    container!.dir = 'rtl';
    const desc = container!.querySelector(`.${styles.desc}`)!;
    expect(desc.querySelector('bdi')).toBeNull();
    expect(desc.textContent).toBe('Agent: research the codebase');
  });
});
