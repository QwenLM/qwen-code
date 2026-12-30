/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useContext, useState } from 'react';
import { Box, Text } from 'ink';
import Link from 'ink-link';
import stringWidth from 'string-width';
import { theme } from '../../semantic-colors.js';
import type { HistoryItemInfo } from '../../types.js';
import { ICON } from '../../constants.js';
import { RenderInline } from '../../utils/InlineMarkdownRenderer.js';
import {
  isSameContextFileSet,
  parseSystemNotice,
} from '../../utils/system-notice.js';
import { UIActionsContext } from '../../contexts/UIActionsContext.js';
import { ConfigContext } from '../../contexts/ConfigContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { MouseTarget } from '../shared/MouseTarget.js';
import { t } from '../../../i18n/index.js';

interface StatusMessageProps {
  text: string;
  prefix: string;
  prefixColor: string;
  textColor: string;
  children?: React.ReactNode;
  footer?: React.ReactNode;
}

interface StatusTextProps {
  presentation?: HistoryItemInfo['presentation'];
  text: string;
  linkUrl?: string;
  linkText?: string;
  onRunCommand?: (command: string) => void;
  workingDirectory?: string;
}

/**
 * Shared renderer for status-like history messages (info/warning/error/retry).
 * Keeps prefix spacing and wrapping behavior consistent across variants.
 */
export const StatusMessage: React.FC<StatusMessageProps> = ({
  text,
  prefix,
  prefixColor,
  textColor,
  children,
  footer,
}) => {
  if ((!text || text.trim() === '') && !footer) {
    return null;
  }

  const prefixWidth = stringWidth(prefix) + 1;

  return (
    <Box flexDirection="row">
      <Box width={prefixWidth} flexShrink={0}>
        <Text color={prefixColor}>{prefix}</Text>
      </Box>
      <Box flexGrow={1} flexDirection="column">
        {text && text.trim() !== '' && (
          <Text wrap="wrap" color={textColor}>
            <RenderInline text={text} />
            {children}
          </Text>
        )}
        {footer}
      </Box>
    </Box>
  );
};

export const InfoMessage: React.FC<StatusTextProps> = ({
  text,
  linkUrl,
  linkText,
  presentation,
  onRunCommand,
  workingDirectory,
}) => {
  const uiActions = useContext(UIActionsContext);
  const config = useContext(ConfigContext);
  const settings = useContext(SettingsContext);
  const [dismissed, setDismissed] = useState(false);
  const [expanded, setExpanded] = useState(false);

  if (dismissed) {
    return null;
  }

  if (presentation === 'turn-receipt') {
    return (
      <Box flexDirection="row">
        <Text color={theme.status.success}>{'✓ '}</Text>
        <Text color={theme.ui.comment} dimColor>
          {text}
        </Text>
      </Box>
    );
  }

  if (presentation === 'subscription-success') {
    return (
      <Box flexDirection="column">
        {text.split('\n').map((line, index) =>
          index < 2 ? (
            <Box key={index} flexDirection="row">
              <Box width={2} flexShrink={0}>
                <Text color={theme.status.success}>✓</Text>
              </Box>
              <Text color={theme.text.primary}>{line.slice(2)}</Text>
            </Box>
          ) : (
            <Box key={index} paddingLeft={2}>
              <Text color={theme.text.secondary}>{line.trimStart()}</Text>
            </Box>
          ),
        )}
      </Box>
    );
  }

  const runCommand =
    onRunCommand ??
    (uiActions
      ? (command: string) => uiActions.handleFinalSubmit(command)
      : undefined);
  const cwd = workingDirectory ?? config?.getTargetDir();
  const parsed = !linkUrl
    ? parseSystemNotice(text, cwd)
    : { kind: 'plain' as const, text };

  if (parsed.kind === 'context-files') {
    const bannerVisible =
      Boolean(config) &&
      !settings?.merged?.ui?.hideBanner &&
      !config?.getScreenReader?.();
    const bannerContextFiles = bannerVisible
      ? (config?.getContextFilePaths?.() ?? [])
      : [];
    if (
      bannerVisible &&
      isSameContextFileSet(parsed.files, bannerContextFiles)
    ) {
      return null;
    }
    const summary = parsed.shortLabels.join(' · ');
    return (
      <Box flexDirection="column">
        <MouseTarget onClick={() => setExpanded((prev) => !prev)}>
          {({ hovered }) => (
            <Box flexDirection="row">
              <Box width={8} flexShrink={0}>
                <Text
                  color={theme.ui.comment}
                  backgroundColor={
                    hovered ? theme.background.surface : undefined
                  }
                >
                  context
                </Text>
              </Box>
              <Box flexShrink={1}>
                <Text
                  wrap="truncate-end"
                  color={hovered ? theme.text.primary : theme.text.secondary}
                  backgroundColor={
                    hovered ? theme.background.surface : undefined
                  }
                >
                  {summary}
                </Text>
              </Box>
              <Box flexShrink={0}>
                <Text
                  color={hovered ? theme.text.accent : theme.ui.comment}
                  backgroundColor={
                    hovered ? theme.background.surface : undefined
                  }
                >
                  {expanded ? '  ▾' : '  ▸'}
                </Text>
              </Box>
            </Box>
          )}
        </MouseTarget>
        {expanded &&
          parsed.files.map((filePath) => (
            <Box key={filePath} paddingLeft={8}>
              <Text color={theme.ui.comment}>{filePath}</Text>
            </Box>
          ))}
      </Box>
    );
  }

  if (parsed.kind === 'model-switch') {
    const detailRows: Array<{ label: string; value: string }> = [];
    if (parsed.baseUrl) {
      detailRows.push({ label: 'Base URL', value: parsed.baseUrl });
    }
    if (parsed.apiKey) {
      detailRows.push({ label: 'API key', value: parsed.apiKey });
    }
    const hasDetails = detailRows.length > 0;
    const providerMeta = [
      parsed.authType,
      parsed.provider ? `(${parsed.provider})` : undefined,
    ]
      .filter(Boolean)
      .join(' ');
    const runtimeLabel = parsed.isRuntime ? 'runtime ' : '';

    return (
      <Box flexDirection="column">
        <MouseTarget
          isActive={hasDetails}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {({ hovered }) => (
            <Box flexDirection="row">
              <Box width={8} flexShrink={0}>
                <Text
                  color={theme.ui.comment}
                  backgroundColor={
                    hovered ? theme.background.surface : undefined
                  }
                >
                  model
                </Text>
              </Box>
              <Box flexShrink={1}>
                <Text
                  wrap="truncate-end"
                  backgroundColor={
                    hovered ? theme.background.surface : undefined
                  }
                >
                  <Text color={theme.text.secondary}>
                    {`Switched to ${runtimeLabel}`}
                  </Text>
                  <Text color={theme.text.primary}>{parsed.model}</Text>
                  {parsed.scopeSuffix && (
                    <Text color={theme.ui.comment}>
                      {` ${parsed.scopeSuffix}`}
                    </Text>
                  )}
                  {providerMeta && (
                    <Text color={theme.ui.comment}>{` · ${providerMeta}`}</Text>
                  )}
                </Text>
              </Box>
              {hasDetails && (
                <Box flexShrink={0}>
                  <Text
                    color={hovered ? theme.text.accent : theme.ui.comment}
                    backgroundColor={
                      hovered ? theme.background.surface : undefined
                    }
                  >
                    {expanded ? '   ▾' : '   ▸'}
                  </Text>
                </Box>
              )}
            </Box>
          )}
        </MouseTarget>
        {expanded &&
          detailRows.map((row) => (
            <Box key={row.label} paddingLeft={8} flexDirection="row">
              <Box width={10} flexShrink={0}>
                <Text color={theme.ui.comment}>{row.label}</Text>
              </Box>
              <Box flexShrink={1}>
                <Text color={theme.text.secondary} wrap="truncate-end">
                  {row.value}
                </Text>
              </Box>
            </Box>
          ))}
      </Box>
    );
  }

  if (parsed.kind === 'app-update') {
    const summaryText = parsed.actionHint
      ? `${parsed.summary} (${parsed.actionHint})`
      : parsed.summary;
    return (
      <Box flexDirection="row">
        <Box width={8} flexShrink={0}>
          <Text color={theme.status.warning}>update</Text>
        </Box>
        <Box flexShrink={1}>
          <Text color={theme.text.secondary} wrap="truncate-end">
            {summaryText}
          </Text>
        </Box>
        {parsed.command && (
          <>
            <Box flexShrink={0}>
              <Text>{'   '}</Text>
            </Box>
            <MouseTarget
              isActive={Boolean(runCommand)}
              onClick={() => runCommand?.(parsed.command!)}
              flexShrink={0}
            >
              {({ hovered }) => (
                <Text
                  color={hovered ? theme.text.primary : theme.text.accent}
                  underline={hovered}
                  backgroundColor={
                    hovered ? theme.background.surface : undefined
                  }
                >
                  {parsed.command}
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
              backgroundColor={hovered ? theme.background.surface : undefined}
            >
              ×
            </Text>
          )}
        </MouseTarget>
      </Box>
    );
  }

  if (parsed.kind === 'extension-update' || parsed.kind === 'command-notice') {
    const tag = parsed.kind === 'extension-update' ? 'update' : parsed.tag;
    const tagColor =
      parsed.kind === 'extension-update'
        ? theme.status.warning
        : theme.text.accent;
    const summary =
      parsed.kind === 'extension-update' ? parsed.summary : parsed.body;
    return (
      <Box flexDirection="row">
        <Box width={8} flexShrink={0}>
          <Text color={tagColor}>{tag}</Text>
        </Box>
        <Box flexShrink={1}>
          <Text color={theme.text.secondary} wrap="truncate-end">
            {summary}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text>{'   '}</Text>
        </Box>
        <MouseTarget
          isActive={Boolean(runCommand)}
          onClick={() => runCommand?.(parsed.command)}
          flexShrink={0}
        >
          {({ hovered }) => (
            <Text
              color={hovered ? theme.text.primary : theme.text.accent}
              underline={hovered}
              backgroundColor={hovered ? theme.background.surface : undefined}
            >
              {parsed.command}
            </Text>
          )}
        </MouseTarget>
        <Box flexShrink={0}>
          <Text>{'   '}</Text>
        </Box>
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
  }

  if (parsed.kind === 'tagged-info') {
    return (
      <Box flexDirection="row">
        <Box width={8} flexShrink={0}>
          <Text color={theme.ui.comment}>{parsed.tag}</Text>
        </Box>
        <Box flexGrow={1} flexShrink={1}>
          <Text wrap="wrap" color={theme.text.secondary}>
            <RenderInline text={parsed.body} />
          </Text>
        </Box>
      </Box>
    );
  }

  if ((!text || text.trim() === '') && !linkUrl) {
    return null;
  }

  // Multi-line command reports (e.g. `/extensions list`) render at the standard
  // 2-col content baseline instead of being squeezed into the 8-col tag gutter.
  const isMultiLineReport = text.trim().includes('\n');
  if (isMultiLineReport) {
    const reportLines = text.split('\n');
    const firstNonEmpty = reportLines.findIndex((line) => line.trim() !== '');
    const hasHeading =
      firstNonEmpty >= 0 &&
      !reportLines[firstNonEmpty]!.startsWith(' ') &&
      reportLines[firstNonEmpty]!.trim().length <= 80;
    return (
      <Box flexDirection="column">
        {reportLines.map((line, index) =>
          index === firstNonEmpty && hasHeading ? (
            <Text key={index} bold color={theme.text.primary} wrap="wrap">
              <RenderInline text={line} />
            </Text>
          ) : (
            <Text key={index} color={theme.text.secondary} wrap="wrap">
              <RenderInline text={line} />
            </Text>
          ),
        )}
        {linkUrl && (
          <Link url={linkUrl}>
            <Text color={theme.text.link} underline>
              {linkText ?? linkUrl}
            </Text>
          </Link>
        )}
      </Box>
    );
  }

  return (
    <Box flexDirection="row">
      <Box width={8} flexShrink={0}>
        <Text color={theme.ui.comment}>info</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1} flexDirection="column">
        {text && text.trim() !== '' && (
          <Text wrap="wrap" color={theme.text.secondary}>
            <RenderInline text={text} />
          </Text>
        )}
        {linkUrl && (
          <Link url={linkUrl}>
            <Text color={theme.text.link} underline>
              {linkText ?? linkUrl}
            </Text>
          </Link>
        )}
      </Box>
    </Box>
  );
};

export const SuccessMessage: React.FC<StatusTextProps> = ({ text }) => (
  <StatusMessage
    text={text}
    prefix="✓"
    prefixColor={theme.status.success}
    textColor={theme.status.success}
  />
);

export const WarningMessage: React.FC<StatusTextProps> = ({ text }) => (
  <StatusMessage
    text={text}
    prefix={ICON.TRIANGLE}
    prefixColor={theme.status.warning}
    textColor={theme.status.warning}
  />
);

export const ErrorMessage: React.FC<StatusTextProps & { hint?: string }> = ({
  text,
  hint,
}) => (
  <StatusMessage
    text={
      text ===
      'Your login credentials are no longer valid. Run /auth to sign in again.'
        ? t(text)
        : text
    }
    prefix="✕"
    prefixColor={theme.status.error}
    textColor={theme.status.error}
  >
    {hint && <Text color={theme.text.secondary}> ({hint})</Text>}
  </StatusMessage>
);

export const RetryCountdownMessage: React.FC<StatusTextProps> = ({ text }) => (
  <StatusMessage
    text={text}
    prefix="↻"
    prefixColor={theme.text.secondary}
    textColor={theme.text.secondary}
  />
);

// Dim, tip-style notice for the vision bridge. The ◎ sits in the gutter as the
// sole prefix (the message text no longer carries its own glyph), and the body
// is rendered in secondary color so the disclosure reads as a hint rather than
// a primary INFO line.
export const VisionNoticeMessage: React.FC<StatusTextProps> = ({ text }) => (
  <StatusMessage
    text={text}
    prefix={ICON.BULLSEYE}
    prefixColor={theme.text.secondary}
    textColor={theme.text.secondary}
  />
);

// Mirrors Claude Code's away-summary rendering: a `※` prefix in a fixed
// 2-column gutter, then bold "recap: " label and italic content, all
// dim-colored. Rendered as a regular history item so it scrolls with
// the conversation instead of pinning above the input.
export const AwayRecapMessage: React.FC<StatusTextProps> = ({ text }) => (
  <Box flexDirection="row">
    <Box width={2} flexShrink={0}>
      <Text color={theme.text.secondary}>{ICON.REFERENCE}</Text>
    </Box>
    <Text wrap="wrap">
      <Text color={theme.text.secondary} bold>
        recap:{' '}
      </Text>
      <Text color={theme.text.secondary} italic>
        {text}
      </Text>
    </Text>
  </Box>
);
