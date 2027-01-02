/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { ICON } from '../constants.js';
import { fmtTokens, getSeriesColors } from './stats-helpers.js';
import { useSessionStats } from '../contexts/SessionContext.js';
import {
  computeGenerationRates,
  computeSessionStats,
} from '../utils/computeStats.js';
import { formatDuration } from '../utils/formatters.js';
import {
  getStatusColor,
  TOOL_SUCCESS_RATE_HIGH,
  TOOL_SUCCESS_RATE_MEDIUM,
  USER_AGREEMENT_RATE_HIGH,
  USER_AGREEMENT_RATE_MEDIUM,
} from '../utils/displayUtils.js';
import { t } from '../../i18n/index.js';

export interface SessionTabSection {
  key: string;
  node: React.ReactElement;
}

const WIDE_TWO_COL_MIN_WIDTH = 78;

export function useSessionTabSections(bodyWidth?: number): SessionTabSection[] {
  const SERIES_COLORS = getSeriesColors();
  const { stats } = useSessionStats();
  const { metrics } = stats;
  const computed = computeSessionStats(metrics);
  const now = new Date();
  const wallDuration = stats.sessionStartTime
    ? now.getTime() - stats.sessionStartTime.getTime()
    : 0;

  let totalInput = 0;
  let totalOutput = 0;
  let totalCached = 0;
  for (const m of Object.values(metrics.models)) {
    totalInput += m.tokens.prompt;
    totalOutput += m.tokens.candidates;
    totalCached += m.tokens.cached;
  }
  const cacheRate = totalInput > 0 ? (totalCached / totalInput) * 100 : 0;
  const generation = metrics.generation;
  const lastGeneration = generation?.last;
  const { lastTps, averageTtft, sessionTps } =
    computeGenerationRates(generation);

  const successColor = getStatusColor(computed.successRate, {
    green: TOOL_SUCCESS_RATE_HIGH,
    yellow: TOOL_SUCCESS_RATE_MEDIUM,
  });
  const agreementColor = getStatusColor(computed.agreementRate, {
    green: USER_AGREEMENT_RATE_HIGH,
    yellow: USER_AGREEMENT_RATE_MEDIUM,
  });

  const isWide = bodyWidth !== undefined && bodyWidth >= WIDE_TWO_COL_MIN_WIDTH;
  const leftColWidth = isWide
    ? Math.min(42, Math.floor((bodyWidth - 3) / 2))
    : undefined;
  const leftLabelWidth = isWide ? 18 : 26;
  const leftSubLabelWidth = leftLabelWidth - 2;
  const rightLabelWidth = isWide ? 26 : 26;
  const rightSubLabelWidth = rightLabelWidth - 2;

  const sessionIdNode = (
    <Box>
      <Box width={leftLabelWidth} flexShrink={0}>
        <Text color={theme.text.secondary}>{t('Session ID:')}</Text>
      </Box>
      <Text color={theme.text.primary} wrap="truncate-end">
        {stats.sessionId}
      </Text>
    </Box>
  );

  const interactionNode = (
    <Box flexDirection="column" marginTop={isWide ? 0 : 1}>
      <Text bold color={theme.text.primary}>
        {t('Interaction Summary')}
      </Text>
      <Box>
        <Box width={leftLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>{t('Tool Calls:')}</Text>
        </Box>
        <Text color={theme.text.primary}>
          {metrics.tools.totalCalls} ({' '}
          <Text color={theme.status.success}>
            ● {metrics.tools.totalSuccess}
          </Text>{' '}
          <Text color={theme.status.error}>× {metrics.tools.totalFail}</Text> )
        </Text>
      </Box>
      <Box>
        <Box width={leftLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>{t('Success Rate:')}</Text>
        </Box>
        <Text color={successColor}>{computed.successRate.toFixed(1)}%</Text>
      </Box>
      {computed.totalDecisions > 0 && (
        <Box>
          <Box width={leftLabelWidth} flexShrink={0}>
            <Text color={theme.text.secondary}>{t('User Agreement:')}</Text>
          </Box>
          <Text color={agreementColor}>
            {computed.agreementRate.toFixed(1)}%{' '}
            <Text color={theme.text.secondary}>
              ({computed.totalDecisions} {t('reviewed')})
            </Text>
          </Text>
        </Box>
      )}
      {(metrics.files.totalLinesAdded > 0 ||
        metrics.files.totalLinesRemoved > 0) && (
        <Box>
          <Box width={leftLabelWidth} flexShrink={0}>
            <Text color={theme.text.secondary}>{t('Code Changes:')}</Text>
          </Box>
          <Text color={theme.status.success}>
            +{metrics.files.totalLinesAdded}
          </Text>
          <Text color={theme.text.primary}> </Text>
          <Text color={theme.status.error}>
            -{metrics.files.totalLinesRemoved}
          </Text>
        </Box>
      )}
    </Box>
  );

  const performanceNode = (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color={theme.text.primary}>
        {t('Performance')}
      </Text>
      <Box>
        <Box width={leftLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>{t('Wall Time:')}</Text>
        </Box>
        <Text color={theme.text.primary}>{formatDuration(wallDuration)}</Text>
      </Box>
      <Box>
        <Box width={leftLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>{t('Agent Active:')}</Text>
        </Box>
        <Text color={theme.text.primary}>
          {formatDuration(computed.agentActiveTime)}
        </Text>
      </Box>
      <Box paddingLeft={2}>
        <Box width={leftSubLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>» {t('API Time:')}</Text>
        </Box>
        <Text color={theme.text.primary}>
          {formatDuration(computed.totalApiTime)}{' '}
          <Text color={theme.text.secondary}>
            ({computed.apiTimePercent.toFixed(1)}%)
          </Text>
        </Text>
      </Box>
      <Box paddingLeft={2}>
        <Box width={leftSubLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>» {t('Tool Time:')}</Text>
        </Box>
        <Text color={theme.text.primary}>
          {formatDuration(computed.totalToolTime)}{' '}
          <Text color={theme.text.secondary}>
            ({computed.toolTimePercent.toFixed(1)}%)
          </Text>
        </Text>
      </Box>
    </Box>
  );

  const tokensNode = (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color={theme.text.primary}>
        {t('Tokens')}
      </Text>
      <Box>
        <Box width={leftLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>{t('Input')}:</Text>
        </Box>
        <Text color={theme.status.warning}>{totalInput.toLocaleString()}</Text>
      </Box>
      <Box>
        <Box width={leftLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>{t('Output')}:</Text>
        </Box>
        <Text color={theme.status.warning}>{totalOutput.toLocaleString()}</Text>
      </Box>
      {totalCached > 0 && (
        <Box>
          <Box width={leftLabelWidth} flexShrink={0}>
            <Text color={theme.text.secondary}>{t('Cached')}:</Text>
          </Box>
          <Text color={theme.status.success}>
            {totalCached.toLocaleString()} ({cacheRate.toFixed(1)}%)
          </Text>
        </Box>
      )}
    </Box>
  );

  const generationNode = lastGeneration ? (
    <Box flexDirection="column" marginTop={isWide ? 0 : 1}>
      <Text bold color={theme.text.primary}>
        {t('Generation Metrics')} ({t('Latest Request')})
      </Text>
      <Box>
        <Box width={rightLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>{t('Model')}:</Text>
        </Box>
        <Text color={theme.text.primary} wrap="truncate-end">
          {lastGeneration.model}
        </Text>
      </Box>
      <Box>
        <Box width={rightLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>TTFT:</Text>
        </Box>
        <Text color={theme.text.primary}>
          {formatDuration(lastGeneration.ttftMs)}
        </Text>
      </Box>
      <Box>
        <Box width={rightLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>{t('Generation Time')}:</Text>
        </Box>
        <Text color={theme.text.primary}>
          {formatDuration(lastGeneration.generationDurationMs)}
        </Text>
      </Box>
      <Box>
        <Box width={rightLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>
            {t('Output (incl. Reasoning)')}:
          </Text>
        </Box>
        <Text color={theme.text.primary}>
          {lastGeneration.outputTokens.toLocaleString()}
        </Text>
      </Box>
      <Box>
        <Box width={rightLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>TPS:</Text>
        </Box>
        <Text color={theme.text.primary}>
          {lastTps === undefined ? '—' : `${lastTps.toFixed(1)} tok/s`}
        </Text>
      </Box>
      <Box paddingLeft={2}>
        <Box width={rightSubLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>» {t('Requests')}:</Text>
        </Box>
        <Text color={theme.text.primary}>{generation.timedRequests}</Text>
      </Box>
      <Box paddingLeft={2}>
        <Box width={rightSubLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>» {t('Average TTFT')}:</Text>
        </Box>
        <Text color={theme.text.primary}>
          {averageTtft === undefined ? '—' : formatDuration(averageTtft)}
        </Text>
      </Box>
      <Box paddingLeft={2}>
        <Box width={rightSubLabelWidth} flexShrink={0}>
          <Text color={theme.text.secondary}>» {t('Session TPS')}:</Text>
        </Box>
        <Text color={theme.text.primary}>
          {sessionTps === undefined ? '—' : `${sessionTps.toFixed(1)} tok/s`}
        </Text>
      </Box>
    </Box>
  ) : null;

  const modelEntries = Object.entries(metrics.models);
  const modelsNode =
    modelEntries.length > 0 ? (
      <Box flexDirection="column" marginTop={isWide && !lastGeneration ? 0 : 1}>
        <Text bold color={theme.text.primary}>
          {t('Models')}
        </Text>
        {modelEntries.map(([name, m], i) => (
          <Box key={name}>
            <Text color={SERIES_COLORS[i % SERIES_COLORS.length]}>
              {ICON.CIRCLE_FILLED + ' '}
            </Text>
            <Text color={theme.text.primary} wrap="truncate-end">
              {name}{' '}
              <Text color={theme.text.secondary}>
                {m.api.totalRequests} {t('reqs')} · {t('in')}=
                {fmtTokens(m.tokens.prompt)} · {t('out')}=
                {fmtTokens(m.tokens.candidates)}
              </Text>
            </Text>
          </Box>
        ))}
      </Box>
    ) : null;

  if (isWide) {
    return [
      { key: 'session-id', node: sessionIdNode },
      {
        key: 'session-columns',
        node: (
          <Box flexDirection="row" marginTop={1} width="100%">
            <Box flexDirection="column" width={leftColWidth} flexShrink={0}>
              {interactionNode}
              {performanceNode}
              {tokensNode}
            </Box>
            {(generationNode || modelsNode) && (
              <Box
                flexDirection="column"
                flexGrow={1}
                flexShrink={1}
                marginLeft={3}
              >
                {generationNode}
                {modelsNode}
              </Box>
            )}
          </Box>
        ),
      },
    ];
  }

  const sections: SessionTabSection[] = [
    { key: 'session-id', node: sessionIdNode },
    { key: 'interaction', node: interactionNode },
    { key: 'performance', node: performanceNode },
  ];
  if (generationNode) {
    sections.push({ key: 'generation', node: generationNode });
  }
  sections.push({ key: 'tokens', node: tokensNode });
  if (modelsNode) {
    sections.push({ key: 'models', node: modelsNode });
  }
  return sections;
}

export const SessionTab: React.FC<{ bodyWidth?: number }> = ({ bodyWidth }) => {
  const sections = useSessionTabSections(bodyWidth);
  return (
    <Box flexDirection="column">
      {sections.map((section) => (
        <Box key={section.key} flexDirection="column">
          {section.node}
        </Box>
      ))}
    </Box>
  );
};
