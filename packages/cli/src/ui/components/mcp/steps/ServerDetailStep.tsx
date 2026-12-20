/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { t } from '../../../../i18n/index.js';
import {
  getMCPServerLastError,
  MCPServerStatus,
} from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import {
  sanitizeStderrText,
  truncateMiddleSafeUtf16,
} from '@qwen-code/qwen-code-core/tools/mcp-stderr-buffer.js';
import { mcpServerRequiresOAuth } from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import type { ServerDetailStepProps } from '../types.js';
import {
  getStatusColor,
  getStatusIcon,
  formatServerCommand,
} from '../utils.js';

// 标签列宽度
const LABEL_WIDTH = 15;
const MAX_DETAIL_ERROR_LINES = 6;
const MAX_DETAIL_ERROR_CHARS = 512;

function formatDetailErrorSummary(rawError: string): string {
  const sanitized = sanitizeStderrText(rawError);
  const lines = sanitized
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return '';
  }
  if (lines.length <= MAX_DETAIL_ERROR_LINES) {
    return truncateMiddleSafeUtf16(lines.join('\n'), MAX_DETAIL_ERROR_CHARS);
  }
  // Dropping internal lines must be disclosed: the shape this flow produces is
  // `base` / `stderr:` / tail, so an unmarked head+tail splice would silently
  // lose the label and the line naming the cause. Keep the label and first
  // tail line alongside the final tail lines, then bound each part before
  // joining so the marker and label cannot fall inside the char cut.
  const marker = t('... and {{count}} more', {
    count: String(lines.length - 5),
  });
  const keptLines =
    lines[1] === 'stderr:'
      ? [lines[0]!, marker, lines[1]!, lines[2]!, ...lines.slice(-2)]
      : [lines[0]!, marker, lines[1]!, ...lines.slice(-3)];
  const newlineCount = keptLines.length - 1;
  const perLineBudget = Math.max(
    1,
    Math.floor(
      (MAX_DETAIL_ERROR_CHARS - marker.length - newlineCount) /
        (keptLines.length - 1),
    ),
  );
  return keptLines
    .map((line, index) =>
      index === 1 ? line : truncateMiddleSafeUtf16(line, perLineBudget),
    )
    .join('\n');
}

type ServerAction =
  | 'view-tools'
  | 'view-resources'
  | 'approve'
  | 'reconnect'
  | 'toggle-disable'
  | 'authenticate'
  | 'clear-auth';

export const ServerDetailStep: React.FC<ServerDetailStepProps> = ({
  server,
  onViewTools,
  onViewResources,
  onApprove,
  onReconnect,
  onDisable,
  onAuthenticate,
  onClearAuth,
  onBack,
  isActive = true,
}) => {
  // 受门控（#4615）但未审批的 server 被 discovery 跳过，不会进入连接/认证流程，
  // 审批原因优先展示。
  const awaitingApproval =
    !!server && !server.isDisabled && !!server.approvalState;
  // 未连接且需要认证时，状态以"需要认证"展示，避免误导用户去排查连接问题。
  // requiresAuth 是加载时的快照，状态被实时推到 connected 后不再适用。
  const needsAuth =
    !!server &&
    !server.isDisabled &&
    !awaitingApproval &&
    !!server.requiresAuth &&
    server.status !== MCPServerStatus.CONNECTED;
  const statusColor = server
    ? server.isDisabled || awaitingApproval || needsAuth
      ? 'yellow'
      : getStatusColor(server.status)
    : 'gray';
  // Suppress the cause only for an OBSERVED auth failure. `needsAuth` also
  // covers "OAuth merely configured without a token", which is true for a
  // server that never spawned — gating on it would hide `spawn ENOENT` behind a
  // "needs authentication" label.
  const observedAuthFailure =
    !!server && mcpServerRequiresOAuth.get(server.name) === true;
  const showLastError =
    !!server &&
    !server.isDisabled &&
    !awaitingApproval &&
    !observedAuthFailure &&
    server.status === MCPServerStatus.DISCONNECTED;
  const rawErrorMessage = showLastError
    ? (server.errorMessage ?? getMCPServerLastError(server.name))
    : undefined;
  const errorSummary = rawErrorMessage
    ? formatDetailErrorSummary(rawErrorMessage)
    : undefined;

  // 根据服务器状态动态生成可用操作
  const actions = useMemo(() => {
    const result: Array<{
      key: string;
      label: string;
      value: ServerAction;
    }> = [];

    if (!server) {
      return result;
    }

    // 只在服务器未禁用且有工具时显示"查看工具"选项
    if (!server.isDisabled && (server.toolCount ?? 0) > 0) {
      result.push({
        key: 'view-tools',
        label: t('View tools'),
        value: 'view-tools',
      });
    }

    // 只在调用方接入了 onViewResources 回调、且服务器未禁用并有资源时显示
    // "查看资源"。onViewResources 是可选 prop：像扩展管理器（McpServerActionsView）
    // 这类同样复用 ServerDetailStep 的调用方，若未接入资源子视图就不应出现一个
    // 点了没反应的死操作。
    if (
      onViewResources &&
      !server.isDisabled &&
      (server.resourceCount ?? 0) > 0
    ) {
      result.push({
        key: 'view-resources',
        label: t('View resources'),
        value: 'view-resources',
      });
    }

    // 只在服务器未禁用且已断开连接时显示"重新连接"选项。受门控但未审批的 server
    // 被 discovery 跳过，重连无法推进（仍是 pending/rejected），故隐藏以与状态文案一致。
    if (
      !server.isDisabled &&
      !awaitingApproval &&
      server.status === 'disconnected'
    ) {
      result.push({
        key: 'reconnect',
        label: t('Reconnect'),
        value: 'reconnect',
      });
    }

    // 受门控但未审批的 server 显示"审批"按钮，让用户可以在 /mcp 中直接审批
    // 而不必等待启动时的弹窗。
    if (awaitingApproval && onApprove) {
      result.push({
        key: 'approve',
        label: t('Approve'),
        value: 'approve',
      });
    }

    // 始终显示启用/禁用选项（扩展提供的服务器走扩展级禁用记录）
    result.push({
      key: 'toggle-disable',
      label: server.isDisabled ? t('Enable') : t('Disable'),
      value: 'toggle-disable',
    });

    // 已认证的服务器显示"重新认证"，未认证的显示"认证"。审批未通过时认证同样无法推进，隐藏。
    if (!server.isDisabled && !awaitingApproval) {
      result.push({
        key: 'authenticate',
        label: server.hasOAuthTokens ? t('Re-authenticate') : t('Authenticate'),
        value: 'authenticate',
      });
    }

    // 只在存储有 OAuth 认证信息时显示“清空认证”选项
    if (!server.isDisabled && server.hasOAuthTokens) {
      result.push({
        key: 'clear-auth',
        label: t('Clear Authentication'),
        value: 'clear-auth',
      });
    }

    return result;
  }, [server, onViewResources, onApprove, awaitingApproval]);

  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onBack();
      }
    },
    { isActive },
  );

  if (!server) {
    return (
      <Box>
        <Text color={theme.status.error}>{t('No server selected')}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" gap={1}>
      {/* 服务器详情 */}
      <Box flexDirection="column">
        <Box>
          <Box width={LABEL_WIDTH}>
            <Text color={theme.text.primary}>{t('Status:')}</Text>
          </Box>
          <Box>
            <Text
              color={
                statusColor === 'green'
                  ? theme.status.success
                  : statusColor === 'yellow'
                    ? theme.status.warning
                    : theme.status.error
              }
            >
              {getStatusIcon(server.status)}{' '}
              {server.isDisabled
                ? t('disabled')
                : awaitingApproval
                  ? server.approvalState === 'rejected'
                    ? t('rejected — edit config to re-approve')
                    : t('needs approval')
                  : needsAuth
                    ? t('needs authentication')
                    : t(server.status)}
            </Text>
          </Box>
        </Box>

        <Box>
          <Box width={LABEL_WIDTH}>
            <Text color={theme.text.primary}>{t('Source:')}</Text>
          </Box>
          <Box>
            <Text color={theme.text.primary}>
              {server.source === 'user'
                ? t('User Settings')
                : server.source === 'project'
                  ? '.mcp.json'
                  : server.source === 'workspace'
                    ? t('Workspace Settings')
                    : server.source === 'system'
                      ? t('System Settings')
                      : t('Extension')}
            </Text>
          </Box>
        </Box>

        <Box>
          <Box width={LABEL_WIDTH}>
            <Text color={theme.text.primary}>{t('Command:')}</Text>
          </Box>
          <Box>
            <Text wrap="truncate">{formatServerCommand(server)}</Text>
          </Box>
        </Box>

        {(server.displayConfig ?? server.config).cwd && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('Working Directory:')}</Text>
            </Box>
            <Box>
              <Text wrap="truncate">
                {(server.displayConfig ?? server.config).cwd}
              </Text>
            </Box>
          </Box>
        )}

        {!server.isDisabled && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('Tools:')}</Text>
            </Box>
            <Box>
              <Text>
                {server.toolCount}{' '}
                {server.toolCount === 1 ? t('tool') : t('tools')}
                {!!server.invalidToolCount && server.invalidToolCount > 0 && (
                  <Text color={theme.status.warning}>
                    {' '}
                    ({server.invalidToolCount}{' '}
                    {server.invalidToolCount === 1
                      ? t('invalid')
                      : t('invalid')}
                    )
                  </Text>
                )}
              </Text>
            </Box>
          </Box>
        )}

        {!server.isDisabled && server.promptCount > 0 && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('Prompts:')}</Text>
            </Box>
            <Box>
              <Text>{server.promptCount}</Text>
            </Box>
          </Box>
        )}

        {!server.isDisabled && server.resourceCount > 0 && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('Resources:')}</Text>
            </Box>
            <Box>
              <Text>{server.resourceCount}</Text>
            </Box>
          </Box>
        )}

        {errorSummary && (
          <Box>
            <Box width={LABEL_WIDTH} flexShrink={0}>
              <Text color={theme.status.error}>{t('Error:')}</Text>
            </Box>
            <Box flexShrink={1}>
              <Text color={theme.status.error} wrap="wrap">
                {errorSummary}
              </Text>
            </Box>
          </Box>
        )}
      </Box>

      {/* 操作列表 */}
      <Box>
        <RadioButtonSelect<ServerAction>
          items={actions}
          isFocused={isActive}
          showNumbers={false}
          onSelect={(value: ServerAction) => {
            switch (value) {
              case 'view-tools':
                onViewTools();
                break;
              case 'view-resources':
                onViewResources?.();
                break;
              case 'approve':
                onApprove?.();
                break;
              case 'reconnect':
                onReconnect?.();
                break;
              case 'toggle-disable':
                onDisable?.();
                break;
              case 'authenticate':
                onAuthenticate?.();
                break;
              case 'clear-auth':
                onClearAuth?.();
                break;
              default:
                break;
            }
          }}
        />
      </Box>
    </Box>
  );
};
