/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import type { ExtendedSystemInfo } from '../systemInfo.js';
import { getSystemInfoFields } from '../systemInfoFields.js';
import { t } from '../../i18n/index.js';

type AboutBoxProps = ExtendedSystemInfo & {
  width?: number;
  /** Omit outer border and redundant title when embedded inside SettingsDialog. */
  embedded?: boolean;
};

export const AboutBox: React.FC<AboutBoxProps> = ({
  width,
  embedded = false,
  ...props
}) => {
  const fields = getSystemInfoFields(props);

  const rows = (
    <>
      {!embedded && (
        <Box marginBottom={1}>
          <Text bold color={theme.text.primary}>
            {t('Status')}
          </Text>
        </Box>
      )}
      {fields.map((field) => (
        <Box
          key={field.label}
          flexDirection="row"
          marginTop={field.label === t('Auth') ? 1 : 0}
        >
          <Box width="35%" flexShrink={0}>
            <Text color={theme.ui.comment}>{field.label}</Text>
          </Box>
          <Box flexShrink={1}>
            <Text color={theme.text.primary} wrap="truncate-end">
              {field.value}
            </Text>
          </Box>
        </Box>
      ))}
    </>
  );

  if (embedded) {
    return (
      <Box flexDirection="column" width={width}>
        {rows}
      </Box>
    );
  }

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width={width}
    >
      {rows}
    </Box>
  );
};
