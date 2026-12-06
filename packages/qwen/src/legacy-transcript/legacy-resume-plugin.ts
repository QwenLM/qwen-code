/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CommandKind,
  type AppPlugin,
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
} from '@qwen-code/cli';
import {
  listMergedSessions,
  materializeLegacySessionByTarget,
} from './index.js';

/**
 * Product-layer `AppPlugin` that replaces Harness's built-in `/resume` slash
 * command so users can search both Harness and Legacy (`chats/*.jsonl`)
 * sessions read-only and convert a legacy session on demand only upon
 * selection — with zero startup preheat and zero changes to `packages/harness`.
 */
export class LegacyResumeAppPlugin implements AppPlugin {
  readonly id = 'qwen-legacy-resume';
  readonly apiVersion = 1 as const;

  async initialize(): Promise<void> {
    // Stateless: no background initialization required.
  }

  async dispose(): Promise<void> {
    // Nothing to release.
  }

  getSlashCommands(): readonly SlashCommand[] {
    return [createLegacyResumeCommand()];
  }
}

export function createLegacyResumeCommand(): SlashCommand {
  return {
    name: 'resume',
    description:
      'Resume a session by identifier or title, or browse Harness & legacy sessions',
    kind: CommandKind.BUILT_IN,
    autoExecute: true,
    omitInputFromTranscript: true,
    action: async (
      context: CommandContext,
      args: string,
    ): Promise<SlashCommandActionReturn | void> => {
      const target = args.trim();
      const cwd = process.cwd();

      // Explicit `/resume <id|title>`: convert only that single legacy session
      // on demand and hand off directly to Harness's native resume handler.
      if (target) {
        const res = materializeLegacySessionByTarget(target, { cwd });
        return {
          type: 'dialog',
          dialog: 'sessionBrowser',
          props: {
            resumeTarget: res.sessionId ?? target,
          },
        };
      }

      // Interactive `/resume` with no args: dynamically load the TUI dialog
      // (keeps `@qwen-code/cli/ui` & React out of headless/CLI startup).
      const currentSessionId =
        context.services.agentContext?.config.getSessionId();
      const items = listMergedSessions({ cwd, currentSessionId });

      // Fast path: if there are no legacy sessions at all, delegate directly
      // to Harness's native SessionBrowser for full native UX.
      const hasLegacy = items.some((item) => item.source === 'legacy');
      if (!hasLegacy) {
        return {
          type: 'dialog',
          dialog: 'sessionBrowser',
          props: {},
        };
      }

      const [{ createElement }, { LegacyResumeDialog }] = await Promise.all([
        import('react'),
        import('./legacy-resume-dialog.js'),
      ]);

      context.ui.setCustomDialog(
        createElement(LegacyResumeDialog, {
          items,
          cwd,
          onClose: () => {
            context.ui.setCustomDialog(null);
          },
        }),
      );
      return;
    },
  };
}
