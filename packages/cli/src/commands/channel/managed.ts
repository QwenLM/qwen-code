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

export const MANAGED_CHANNEL_SPECS: readonly ManagedChannelCommandSpec[] = [
  managedEmailSpec,
  managedDingtalkSpec,
  managedGithubSpec,
  managedWecomSpec,
];

export const managedChannelCommand = createManagedChannelDispatcherCommand(
  MANAGED_CHANNEL_SPECS,
);
