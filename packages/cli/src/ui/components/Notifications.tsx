/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { Box, Text } from 'ink';
import { useAppContext } from '../contexts/AppContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { theme } from '../semantic-colors.js';
import { getInteractiveSurfaceBg } from '../utils/surface-color.js';
import { StreamingState } from '../types.js';
import { MouseTarget } from './shared/MouseTarget.js';
import { UpdateNotification } from './UpdateNotification.js';
import { summarizeStartupWarning } from '../utils/system-notice.js';

function WarningNoticeRow({ warning }: { warning: string }) {
  const [dismissed, setDismissed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  if (dismissed) return null;

  const { summary, hasMore } = summarizeStartupWarning(warning);

  return (
    <Box flexDirection="column" paddingLeft={2} paddingRight={2}>
      <Box flexDirection="row">
        <Box width={8} flexShrink={0}>
          <Text color={theme.status.warning}>warn</Text>
        </Box>
        {hasMore ? (
          <MouseTarget onClick={() => setExpanded((v) => !v)} flexShrink={1}>
            {({ hovered }) => (
              <Text
                wrap="truncate-end"
                color={hovered ? theme.text.primary : theme.text.secondary}
                backgroundColor={
                  hovered ? getInteractiveSurfaceBg() : undefined
                }
              >
                {summary}
                <Text color={hovered ? theme.text.accent : theme.ui.comment}>
                  {expanded ? '  ▾' : '  ▸'}
                </Text>
              </Text>
            )}
          </MouseTarget>
        ) : (
          <Box flexShrink={1}>
            <Text color={theme.text.secondary} wrap="truncate-end">
              {summary}
            </Text>
          </Box>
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
      {expanded && (
        <Box paddingLeft={8}>
          <Text color={theme.ui.comment} wrap="wrap">
            {warning}
          </Text>
        </Box>
      )}
    </Box>
  );
}

export const Notifications = () => {
  const { startupWarnings } = useAppContext();
  const { initError, streamingState, updateInfo } = useUIState();
  const [initDismissed, setInitDismissed] = useState(false);

  const showStartupWarnings = startupWarnings.length > 0;
  const showUpdateNotice = Boolean(updateInfo);
  const showInitError =
    Boolean(initError) &&
    !initDismissed &&
    streamingState !== StreamingState.Responding;

  return (
    <>
      {showStartupWarnings && (
        <Box flexDirection="column">
          {startupWarnings.map((warning, index) => (
            <WarningNoticeRow key={index} warning={warning} />
          ))}
        </Box>
      )}
      {showUpdateNotice && updateInfo && (
        <UpdateNotification message={updateInfo.message} />
      )}
      {showInitError && (
        <Box flexDirection="row" paddingLeft={2} paddingRight={2}>
          <Box width={8} flexShrink={0}>
            <Text color={theme.status.error}>error</Text>
          </Box>
          <Box flexShrink={1}>
            <Text color={theme.text.secondary} wrap="truncate-end">
              {`Initialization Error: ${initError} Please check API key and configuration.`}
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Text>{'   '}</Text>
          </Box>
          <MouseTarget onClick={() => setInitDismissed(true)} flexShrink={0}>
            {({ hovered }) => (
              <Text
                color={hovered ? theme.text.primary : theme.ui.comment}
                backgroundColor={
                  hovered ? getInteractiveSurfaceBg() : undefined
                }
              >
                ×
              </Text>
            )}
          </MouseTarget>
        </Box>
      )}
    </>
  );
};
