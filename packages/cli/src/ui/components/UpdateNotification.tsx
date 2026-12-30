/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useState } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { UIActionsContext } from '../contexts/UIActionsContext.js';
import { MouseTarget } from './shared/MouseTarget.js';

interface UpdateNotificationProps {
  message: string;
}

export const UpdateNotification = ({ message }: UpdateNotificationProps) => {
  const uiActions = useContext(UIActionsContext);
  const [dismissed, setDismissed] = useState(false);

  if (dismissed) return null;

  const lines = message
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const firstLine = lines[0] ?? message.trim();
  const isGitClone = /git pull/i.test(message);
  const showUpdateCommand = !isGitClone && /update available/i.test(firstLine);

  return (
    <Box flexDirection="row" paddingLeft={2} paddingRight={2} flexWrap="wrap">
      <Box flexShrink={0}>
        <Text color={theme.status.warning}>update</Text>
      </Box>
      <Text color={theme.text.secondary}>
        {`  ${firstLine}${isGitClone ? ' · local clone (git pull)' : ''}`}
      </Text>
      {showUpdateCommand && (
        <>
          <Text>{'   '}</Text>
          <MouseTarget
            isActive={Boolean(uiActions?.handleFinalSubmit)}
            onClick={() => uiActions?.handleFinalSubmit('/update')}
            flexShrink={0}
          >
            {({ hovered }) => (
              <Text
                color={hovered ? theme.text.primary : theme.text.accent}
                underline={hovered}
                backgroundColor={hovered ? theme.background.surface : undefined}
              >
                /update
              </Text>
            )}
          </MouseTarget>
        </>
      )}
      <Text>{'   '}</Text>
      <MouseTarget onClick={() => setDismissed(true)} flexShrink={0}>
        {({ hovered }) => (
          <Text
            color={hovered ? theme.text.primary : theme.ui.comment}
            backgroundColor={hovered ? theme.background.surface : undefined}
          >
            ×
          </Text>
        )}
      </MouseTarget>
    </Box>
  );
};
