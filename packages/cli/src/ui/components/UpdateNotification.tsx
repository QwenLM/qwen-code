/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useState } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { getInteractiveSurfaceBg } from '../utils/surface-color.js';
import { UIActionsContext } from '../contexts/UIActionsContext.js';
import { MouseTarget } from './shared/MouseTarget.js';
import { parseSystemNotice } from '../utils/system-notice.js';

interface UpdateNotificationProps {
  message: string;
}

export const UpdateNotification = ({ message }: UpdateNotificationProps) => {
  const uiActions = useContext(UIActionsContext);
  const [dismissed, setDismissed] = useState(false);

  if (dismissed) return null;

  const parsed = parseSystemNotice(message);
  let summaryText: string;
  let updateCommand: string | undefined;
  if (parsed.kind === 'app-update') {
    summaryText = parsed.actionHint
      ? `${parsed.summary} (${parsed.actionHint})`
      : parsed.summary;
    updateCommand = parsed.command;
  } else {
    const firstLine = message.split('\n')[0]?.trim() ?? message.trim();
    const isGitClone = /git pull|local git clone/i.test(message);
    summaryText = isGitClone ? `${firstLine} (git pull)` : firstLine;
    updateCommand =
      !isGitClone && /update available/i.test(firstLine)
        ? '/update'
        : undefined;
  }

  return (
    <Box flexDirection="row" paddingLeft={2} paddingRight={2}>
      <Box width={8} flexShrink={0}>
        <Text color={theme.status.warning}>update</Text>
      </Box>
      <Box flexShrink={1}>
        <Text color={theme.text.secondary} wrap="truncate-end">
          {summaryText}
        </Text>
      </Box>
      {updateCommand && (
        <>
          <Box flexShrink={0}>
            <Text>{'   '}</Text>
          </Box>
          <MouseTarget
            isActive={Boolean(uiActions?.handleFinalSubmit)}
            onClick={() => uiActions?.handleFinalSubmit(updateCommand)}
            flexShrink={0}
          >
            {({ hovered }) => (
              <Text
                color={hovered ? theme.text.primary : theme.text.accent}
                underline={hovered}
                backgroundColor={
                  hovered ? getInteractiveSurfaceBg() : undefined
                }
              >
                {updateCommand}
              </Text>
            )}
          </MouseTarget>
        </>
      )}
      <Box flexShrink={0}>
        <Text>{'   '}</Text>
      </Box>
      <MouseTarget onClick={() => setDismissed(true)} flexShrink={0}>
        {({ hovered }) => (
          <Text
            color={hovered ? theme.text.primary : theme.ui.comment}
            backgroundColor={hovered ? getInteractiveSurfaceBg() : undefined}
          >
            ×
          </Text>
        )}
      </MouseTarget>
    </Box>
  );
};
