/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ComponentType } from 'react';

export interface HookManageDialogProps {
  workspaceCwd: string;
  focusHook?: {
    name?: string;
    eventName?: string;
    source?: string;
    hookType?: string;
  };
}

/**
 * Capability registration for the hooks manage dialog. The shared message
 * renderer reads it but never imports the dialog: the dialog's daemon-SDK
 * graph must stay out of both the managed-host source graph (enforced by
 * chat-core/boundary.test.ts) and the integration typecheck program, whose
 * nodenext resolution rejects the shared ui primitives' extensionless
 * imports. The daemon app entry registers the real dialog; every other entry
 * leaves this empty and the manage entry stays hidden.
 */
let registered: ComponentType<HookManageDialogProps> | undefined;

export function registerHooksManageDialog(
  dialog: ComponentType<HookManageDialogProps> | undefined,
): void {
  registered = dialog;
}

export function getHooksManageDialog():
  | ComponentType<HookManageDialogProps>
  | undefined {
  return registered;
}
