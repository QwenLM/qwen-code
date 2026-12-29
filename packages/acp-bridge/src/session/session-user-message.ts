/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import type { ChannelAttendance } from '@qwen-code/acp-protocol/child/channel-attendance.js';
import type { BridgeClientRequestContext } from '../bridgeTypes.js';
import { requestChild } from '../channel/request-child.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';

export function isHumanPrompt(
  context: BridgeClientRequestContext | undefined,
): boolean {
  if (
    !context ||
    context.continue ||
    context.restoreAskUserQuestion ||
    context.promptSource
  ) {
    return false;
  }
  return context.channelPrompt
    ? context.channelAttendance !== undefined
    : context.userPrompt === true;
}

export async function reportUserMessageAccepted(
  connection: Pick<ClientSideConnection, 'extMethod'>,
  sessionId: string,
  attendance?: ChannelAttendance,
): Promise<boolean> {
  try {
    await requestChild(
      connection,
      SERVE_CONTROL_EXT_METHODS.sessionUserMessageAccepted,
      {
        sessionId,
        ...(attendance && attendance !== 'human'
          ? { attendanceKeys: attendance }
          : {}),
      },
    );
    return true;
  } catch {
    // This report must not undo prompt admission if the child is closing.
    return false;
  }
}
