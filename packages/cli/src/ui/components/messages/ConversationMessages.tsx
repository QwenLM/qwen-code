/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text, useIsScreenReaderEnabled } from 'ink';
import stringWidth from 'string-width';
import {
  MarkdownDisplay,
  type MarkdownSourceCopyIndexOffsets,
} from '../../utils/MarkdownDisplay.js';
import { theme } from '../../semantic-colors.js';
import { themeManager } from '../../themes/theme-manager.js';
import { getUserMessageSurfaceBg } from '../../utils/surface-color.js';
import {
  SCREEN_READER_MODEL_PREFIX,
  SCREEN_READER_USER_PREFIX,
} from '../../textConstants.js';
import { t } from '../../../i18n/index.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { ErrorBoundary } from '../shared/ErrorBoundary.js';
import { ICON } from '../../constants.js';
import { sanitizeTerminalText } from '../../utils/textUtils.js';
import { formatDuration } from '../../utils/displayUtils.js';
import type { InlineImageData } from '../../types.js';
import { TerminalImage } from '../TerminalImage.js';
import { formatInlineImageOverflow } from '../../utils/inline-image-parts.js';

const debugLogger = createDebugLogger('THINK_RENDER');

export const THINKING_ICON = `${ICON.THEREFORE} `;
export const THINKING_ICON_PENDING = `${ICON.BECAUSE} `;

export const toggleKeyHint = 'ctrl+o';

interface UserMessageProps {
  text: string;
}

interface UserShellMessageProps {
  text: string;
}

interface AssistantMessageProps {
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
  isPending: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  sourceCopyText?: string;
}

interface AssistantMessageContentProps {
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
  isPending: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  sourceCopyText?: string;
}

interface ThinkMessageProps {
  text: string;
  isPending: boolean;
  /** When committed (not pending), whether to show the full reasoning. */
  expanded?: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  durationMs?: number;
  /**
   * VP mode only: the collapsed line is mouse-clickable, so the hint advertises
   * "click" in addition to the keyboard toggle. Non-VP has no click handler.
   */
  clickable?: boolean;
}

interface ThinkMessageContentProps {
  text: string;
  isPending: boolean;
  expanded?: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
}

interface PrefixedTextMessageProps {
  text: string;
  prefix: string;
  prefixColor: string;
  textColor: string;
  ariaLabel?: string;
  marginTop?: number;
  alignSelf?: 'auto' | 'flex-start' | 'center' | 'flex-end';
  backgroundColor?: string;
}

interface PrefixedMarkdownMessageProps {
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
  prefix: string;
  prefixColor: string;
  isPending: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  ariaLabel?: string;
  textColor?: string;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  sourceCopyText?: string;
}

interface ContinuationMarkdownMessageProps {
  text: string;
  images?: InlineImageData[];
  omittedImageCount?: number;
  isPending: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  basePrefix: string;
  textColor?: string;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  sourceCopyText?: string;
}

function getPrefixWidth(prefix: string): number {
  // Reserve one extra column so text never touches the prefix glyph.
  return stringWidth(prefix) + 1;
}

const PrefixedTextMessage: React.FC<PrefixedTextMessageProps> = ({
  text,
  prefix,
  prefixColor,
  textColor,
  ariaLabel,
  marginTop = 0,
  alignSelf,
  backgroundColor,
}) => {
  const prefixWidth = getPrefixWidth(prefix);

  return (
    <Box
      flexDirection="row"
      paddingY={0}
      marginTop={marginTop}
      alignSelf={alignSelf}
      backgroundColor={backgroundColor}
    >
      <Box width={prefixWidth} flexShrink={0}>
        <Text
          color={prefixColor}
          backgroundColor={backgroundColor}
          aria-label={ariaLabel}
        >
          {prefix}
        </Text>
      </Box>
      <Box flexGrow={1}>
        <Text wrap="wrap" color={textColor} backgroundColor={backgroundColor}>
          {text}
        </Text>
      </Box>
    </Box>
  );
};

const PrefixedMarkdownMessage: React.FC<PrefixedMarkdownMessageProps> = ({
  text,
  images,
  omittedImageCount,
  prefix,
  prefixColor,
  isPending,
  availableTerminalHeight,
  contentWidth,
  ariaLabel,
  textColor,
  sourceCopyIndexOffsets,
  sourceCopyText,
}) => {
  const hasPrefix = prefix.length > 0;
  const prefixWidth = hasPrefix ? getPrefixWidth(prefix) : 0;
  const bodyWidth = contentWidth - prefixWidth;
  const imageHeightBudget =
    availableTerminalHeight !== undefined && images?.length
      ? Math.max(
          1,
          Math.floor(
            availableTerminalHeight /
              (images.length + (text.length > 0 ? 1 : 0)),
          ),
        )
      : availableTerminalHeight;

  return (
    <Box flexDirection="row">
      {hasPrefix && (
        <Box width={prefixWidth} flexShrink={0}>
          <Text color={prefixColor} aria-label={ariaLabel}>
            {prefix}
          </Text>
        </Box>
      )}
      <Box flexGrow={1} flexDirection="column">
        {text.length > 0 && (
          <MarkdownDisplay
            text={text}
            isPending={isPending}
            availableTerminalHeight={availableTerminalHeight}
            contentWidth={bodyWidth}
            textColor={textColor}
            sourceCopyIndexOffsets={sourceCopyIndexOffsets}
            sourceCopyText={sourceCopyText}
          />
        )}
        {images?.map((image, index) => (
          <TerminalImage
            key={index}
            image={image}
            contentWidth={bodyWidth}
            availableTerminalHeight={imageHeightBudget}
          />
        ))}
        {omittedImageCount !== undefined && omittedImageCount > 0 && (
          <Text dimColor>{formatInlineImageOverflow(omittedImageCount)}</Text>
        )}
      </Box>
    </Box>
  );
};

const ContinuationMarkdownMessage: React.FC<
  ContinuationMarkdownMessageProps
> = ({
  text,
  images,
  omittedImageCount,
  isPending,
  availableTerminalHeight,
  contentWidth,
  basePrefix,
  textColor,
  sourceCopyIndexOffsets,
  sourceCopyText,
}) => {
  const prefixWidth = basePrefix.length > 0 ? getPrefixWidth(basePrefix) : 0;
  const bodyWidth = contentWidth - prefixWidth;
  const imageHeightBudget =
    availableTerminalHeight !== undefined && images?.length
      ? Math.max(
          1,
          Math.floor(
            availableTerminalHeight /
              (images.length + (text.length > 0 ? 1 : 0)),
          ),
        )
      : availableTerminalHeight;

  return (
    <Box flexDirection="column" paddingLeft={prefixWidth}>
      {text.length > 0 && (
        <MarkdownDisplay
          text={text}
          isPending={isPending}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={bodyWidth}
          textColor={textColor}
          sourceCopyIndexOffsets={sourceCopyIndexOffsets}
          sourceCopyText={sourceCopyText}
        />
      )}
      {images?.map((image, index) => (
        <TerminalImage
          key={index}
          image={image}
          contentWidth={bodyWidth}
          availableTerminalHeight={imageHeightBudget}
        />
      ))}
      {omittedImageCount !== undefined && omittedImageCount > 0 && (
        <Text dimColor>{formatInlineImageOverflow(omittedImageCount)}</Text>
      )}
    </Box>
  );
};

export const UserMessage: React.FC<UserMessageProps> = ({ text }) => {
  const screenReader = useIsScreenReaderEnabled();
  const userBarBg = screenReader ? undefined : getUserMessageSurfaceBg();
  return (
    <Box
      marginTop={1}
      marginBottom={1}
      paddingX={1}
      width="100%"
      backgroundColor={userBarBg}
    >
      <PrefixedTextMessage
        text={text}
        prefix=">"
        prefixColor={theme.text.accent}
        textColor={
          theme.background.surface
            ? themeManager.getActiveTheme().defaultColor
            : theme.text.primary
        }
        ariaLabel={SCREEN_READER_USER_PREFIX}
        backgroundColor={userBarBg}
      />
    </Box>
  );
};

export const UserShellMessage: React.FC<UserShellMessageProps> = ({ text }) => {
  const commandToDisplay = text.startsWith('!') ? text.substring(1) : text;

  return (
    <PrefixedTextMessage
      text={commandToDisplay}
      prefix="$"
      prefixColor={theme.text.link}
      textColor={theme.text.primary}
    />
  );
};

export const AssistantMessage: React.FC<AssistantMessageProps> = ({
  text,
  images,
  omittedImageCount,
  isPending,
  availableTerminalHeight,
  contentWidth,
  sourceCopyIndexOffsets,
  sourceCopyText,
}) => (
  <PrefixedMarkdownMessage
    text={text}
    images={images}
    omittedImageCount={omittedImageCount}
    prefix=""
    prefixColor={theme.text.primary}
    ariaLabel={SCREEN_READER_MODEL_PREFIX}
    isPending={isPending}
    availableTerminalHeight={availableTerminalHeight}
    contentWidth={contentWidth}
    sourceCopyIndexOffsets={sourceCopyIndexOffsets}
    sourceCopyText={sourceCopyText}
  />
);

export const AssistantMessageContent: React.FC<
  AssistantMessageContentProps
> = ({
  text,
  images,
  omittedImageCount,
  isPending,
  availableTerminalHeight,
  contentWidth,
  sourceCopyIndexOffsets,
  sourceCopyText,
}) => (
  <ContinuationMarkdownMessage
    text={text}
    images={images}
    omittedImageCount={omittedImageCount}
    isPending={isPending}
    availableTerminalHeight={availableTerminalHeight}
    contentWidth={contentWidth}
    basePrefix=""
    sourceCopyIndexOffsets={sourceCopyIndexOffsets}
    sourceCopyText={sourceCopyText}
  />
);

const BRIEF_THOUGHT_THRESHOLD_MS = 1_000;

const ThinkBody: React.FC<{
  text: string;
  isPending: boolean;
  expanded: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
}> = ({ text, isPending, expanded, availableTerminalHeight, contentWidth }) => {
  if (!expanded) return null;

  return (
    <Box paddingLeft={2} flexDirection="column">
      <ErrorBoundary
        fallback={(err) => (
          <Text color={theme.text.secondary} dimColor>
            {sanitizeTerminalText(err.message)}
          </Text>
        )}
        onError={(error, info) => {
          debugLogger.error(
            `[THINK_RENDER_ERROR] ${error.message}\n${info.componentStack ?? ''}\n${error.stack ?? ''}`,
          );
        }}
      >
        <MarkdownDisplay
          text={text}
          isPending={isPending}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={contentWidth - 2}
          textColor={theme.text.secondary}
          showSourceCopyHints={false}
        />
      </ErrorBoundary>
    </Box>
  );
};

export const ThinkMessage: React.FC<ThinkMessageProps> = ({
  text,
  isPending,
  expanded = false,
  availableTerminalHeight,
  contentWidth,
  durationMs,
  clickable = false,
}) => {
  const durationSuffix =
    durationMs != null ? ` ${formatDuration(durationMs)}` : '';
  const completedLabel =
    durationMs == null
      ? null
      : durationMs < BRIEF_THOUGHT_THRESHOLD_MS
        ? t('Thought briefly')
        : `${t('Thought for')} ${formatDuration(durationMs)}`;

  if (!isPending && !expanded) {
    const label = completedLabel ?? t('Thinking');
    const hint = clickable
      ? t('(click or {{keyHint}} to expand)', { keyHint: toggleKeyHint })
      : t('({{keyHint}} to expand)', { keyHint: toggleKeyHint });
    return (
      <Text color={theme.text.secondary} italic>
        {THINKING_ICON}
        {label} {hint}
      </Text>
    );
  }

  const label = isPending
    ? `${t('Thinking')}…${durationSuffix}`
    : (completedLabel ?? `${t('Thinking')}…`);
  const collapseHint =
    !isPending && expanded
      ? ` ${t('({{keyHint}} to collapse)', { keyHint: toggleKeyHint })}`
      : '';

  return (
    <Box flexDirection="column">
      <Text color={theme.text.secondary} italic>
        {isPending ? THINKING_ICON_PENDING : THINKING_ICON}
        {label}
        {collapseHint}
      </Text>
      <ThinkBody
        text={text}
        isPending={isPending}
        expanded={expanded}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={contentWidth}
      />
    </Box>
  );
};

export const ThinkMessageContent: React.FC<ThinkMessageContentProps> = ({
  text,
  isPending,
  expanded = false,
  availableTerminalHeight,
  contentWidth,
}) => (
  <ThinkBody
    text={text}
    isPending={isPending}
    expanded={expanded}
    availableTerminalHeight={availableTerminalHeight}
    contentWidth={contentWidth}
  />
);
