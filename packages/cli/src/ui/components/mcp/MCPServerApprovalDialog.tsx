/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import type React from 'react';
import { theme } from '../../semantic-colors.js';
import type { RadioSelectItem } from '../shared/RadioButtonSelect.js';
import { RadioButtonSelect } from '../shared/RadioButtonSelect.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import type { PendingMcpServer } from '../../hooks/useMcpApproval.js';
import { t } from '../../../i18n/index.js';

export enum McpApprovalChoice {
  APPROVE = 'approve',
  APPROVE_ALL = 'approve_all',
  REJECT = 'reject',
  SKIP_FOR_SESSION = 'skip_for_session',
}

interface MCPServerApprovalDialogProps {
  /** Name of the gated server currently being decided. */
  serverName: string;
  /** One-line summary of its transport/config (e.g. `node slack.js (stdio)`). */
  summary: string;
  /** Where the config came from (e.g. `.mcp.json`, `.qwen/settings.json`). */
  source: string;
  rejectionSaveError?: string;
  /** All pending servers that would be approved by "Approve all". */
  pendingServers: PendingMcpServer[];
  /** How many more pending gated servers follow this one. */
  remaining: number;
  onSelect: (choice: McpApprovalChoice) => void;
}

export const MCPServerApprovalDialog: React.FC<
  MCPServerApprovalDialogProps
> = ({
  serverName,
  summary,
  source,
  rejectionSaveError,
  pendingServers,
  remaining,
  onSelect,
}) => {
  const canSkipForSession = Boolean(rejectionSaveError);
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onSelect(
          canSkipForSession
            ? McpApprovalChoice.SKIP_FOR_SESSION
            : McpApprovalChoice.REJECT,
        );
      }
    },
    { isActive: true },
  );

  const options: Array<RadioSelectItem<McpApprovalChoice>> = [
    {
      label: 'Approve this server',
      value: McpApprovalChoice.APPROVE,
      key: 'approve',
    },
    {
      label: 'Approve all pending servers in this workspace',
      value: McpApprovalChoice.APPROVE_ALL,
      key: 'approve_all',
    },
    {
      label: canSkipForSession ? t('Retry rejection') : 'Reject (esc)',
      value: McpApprovalChoice.REJECT,
      key: 'reject',
    },
  ];
  if (canSkipForSession) {
    options.push({
      label: t('Keep this server off for this session (esc)'),
      value: McpApprovalChoice.SKIP_FOR_SESSION,
      key: 'skip_for_session',
    });
  }

  return (
    <Box flexDirection="column">
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={theme.status.warning}
        padding={1}
        width="100%"
        marginLeft={1}
      >
        <Box flexDirection="column" marginBottom={1}>
          <Text bold color={theme.text.primary}>
            {`Untrusted MCP server in ${source}`}
          </Text>
          <Text color={theme.text.primary}>
            {`This workspace declares an MCP server. Approving lets Qwen Code start it and run its tools. Approval is bound to this exact configuration — if ${source} changes, you will be asked again.`}
          </Text>
        </Box>

        <Box flexDirection="column" marginBottom={1}>
          <Text color={theme.text.primary}>
            <Text bold>{serverName}</Text>
            {`  ${summary}`}
          </Text>
          {remaining > 0 && (
            <Box flexDirection="column" marginTop={1}>
              <Text color={theme.text.secondary}>
                Approve all will trust these servers:
              </Text>
              {pendingServers.map((server) => (
                <Text key={server.name} color={theme.text.secondary}>
                  {`  ${server.name}  ${server.summary}`}
                </Text>
              ))}
            </Box>
          )}
        </Box>

        {rejectionSaveError && (
          <Text color={theme.status.error}>{rejectionSaveError}</Text>
        )}
        <RadioButtonSelect items={options} onSelect={onSelect} isFocused />
      </Box>
    </Box>
  );
};
