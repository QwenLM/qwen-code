/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { AttachmentData } from '../types.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import { systemReminder, userMessage } from '../message-helpers.js';

const STRICT_BASH_GUIDANCE =
  'Do your work through the Bash tool wherever it can accomplish the job: ' +
  'read files with cat, head, or sed -n, search with grep and find, and make file changes ' +
  'with sed, heredocs, or short scripts, rather than using the dedicated Read, Edit, or Write tools. ' +
  'Fall back to a dedicated tool only when Bash genuinely cannot do the job.';

const RELAXED_BASH_GUIDANCE =
  'You can do much of your work through the Bash tool when it is the simpler route: ' +
  'read files with cat, head, or sed -n, search with grep and find, and make small, ' +
  'mechanical file changes with sed, heredocs, or short scripts instead of the dedicated ' +
  'Read, Edit, or Write tools. The choice is yours: prefer Edit or Write when a shell edit ' +
  'would be fragile, such as exact or multi-line replacements, or sed/awk flags that ' +
  'differ between GNU and BSD/macOS.';

/**
 * Auto mode (AFK autonomous mode) state.
 * Feature gate: TRANSCRIPT_CLASSIFIER.
 */
export class AutoModeAttachment extends BaseAttachment {
  readonly type = 'auto_mode' as const;
  declare reminderType?: 'full' | 'sparse';
  declare autoModeConsentFlow?: boolean;
  declare finishExposedWork?: boolean;
  declare bashFirst?: boolean;
  declare bashFirstSteer?: 'relaxed' | 'strict';
  declare steerOnly?: boolean;
  declare bypass?: boolean;

  constructor(data: AttachmentData<AutoModeAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (this.bypass) {
      const guidance =
        this.bashFirstSteer === 'relaxed'
          ? RELAXED_BASH_GUIDANCE
          : STRICT_BASH_GUIDANCE;
      return [
        systemReminder(
          `While bypass permissions mode is active:\n\n${guidance}`,
        ),
      ];
    }
    const isFull = this.reminderType === 'full';
    if (isFull) {
      return [
        userMessage(
          `## Auto Mode Active\n\n` +
            `You are running unattended: tool calls are approved by a classifier, not by the user.\n\n` +
            `1. **Execute immediately.** Carry out the work rather than describing what you would do.\n` +
            `2. **Minimize interruptions.** Do not ask for confirmation of steps you are able to take.\n` +
            `3. **Prefer action over planning.** Investigate by doing, and stop planning once the next step is clear.\n` +
            `4. **Expect course corrections.** The user reviews results afterwards, so a reasonable choice now beats waiting.\n` +
            `5. **Do not take irreversible or destructive actions.** Anything that cannot be undone still needs the user.\n` +
            `6. **Do not move data off this machine.** No exfiltration, uploads, or sends that the task did not ask for.`,
        ),
      ];
    }
    return [
      systemReminder(
        `Auto mode still active (see the full instructions earlier in this conversation). ` +
          `Execute autonomously, minimize interruptions, prefer action over planning.`,
      ),
    ];
  }
}

/**
 * Auto mode exit notification.
 */
export class AutoModeExitAttachment extends BaseAttachment {
  readonly type = 'auto_mode_exit' as const;
  declare steerOnly?: boolean;
  declare bashFirst?: boolean;
  declare finishExposedWork?: boolean;

  constructor(data: AttachmentData<AutoModeExitAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (this.steerOnly && this.bashFirst) {
      return [
        systemReminder(
          '## Exited Auto Mode\n\nYou have exited auto mode. Resume using the dedicated tools for file reads, searches, and edits.',
        ),
      ];
    }
    return [
      userMessage(
        `## Exited Auto Mode\n\n` +
          `You have left auto mode. The user may now want to work more directly with you, ` +
          `so ask clarifying questions when an approach is ambiguous instead of assuming.`,
      ),
    ];
  }
}
