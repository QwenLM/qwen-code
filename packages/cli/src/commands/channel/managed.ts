/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createManagedChannelDispatcherCommand,
  type ManagedChannelCommandSpec,
} from './managed-channel-command.js';
import { managedDingtalkSpec } from './managed-dingtalk.js';
import { managedEmailSpec } from './managed-email.js';
import { managedGithubSpec } from './managed-github.js';
import { managedWecomSpec } from './managed-wecom.js';

// Adding a platform to the managed path is one entry here: the dispatcher resolves
// the configured channel type against these specs, so no new per-platform command
// file is needed.
const specs: readonly ManagedChannelCommandSpec[] = [
  managedEmailSpec,
  managedDingtalkSpec,
  managedGithubSpec,
  managedWecomSpec,
];

export const managedChannelCommand =
  createManagedChannelDispatcherCommand(specs);
