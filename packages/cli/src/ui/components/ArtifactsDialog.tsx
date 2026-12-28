/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Text } from 'ink';
import { t } from '../../i18n/index.js';
import {
  useArtifactPicker,
  type ArtifactDialogProps,
} from '../hooks/use-artifact-picker.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import { DialogFrame } from './shared/DialogFrame.js';
import { TerminalImage } from './TerminalImage.js';

export function ArtifactsDialog(
  props: ArtifactDialogProps & { width: number },
) {
  const width = Math.max(1, props.width - 4);
  const picker = useArtifactPicker(props, width);
  useKeypress(picker.handleKey, { isActive: true });
  return (
    <DialogFrame paddingY={0}>
      <Text bold color={theme.text.primary} wrap="truncate-end">
        {picker.title}
      </Text>
      {picker.preview ? (
        <TerminalImage
          data={{
            type: 'terminal_image',
            filePath: picker.preview,
            mimeType: 'image/png',
          }}
          config={props.config}
          contentWidth={width}
          availableTerminalHeight={Math.max(1, props.height - 6)}
        />
      ) : (
        picker.rows.map((row) => (
          <Text
            key={row.key}
            color={row.selected ? theme.status.success : theme.text.primary}
          >
            {row.heading && (
              <Text bold color={theme.text.secondary}>
                {row.heading}
                {'\n'}
              </Text>
            )}
            {row.text}
          </Text>
        ))
      )}
      <Text wrap="truncate-middle" color={theme.text.secondary}>
        {picker.details}
      </Text>
      {(picker.error || picker.warning) && (
        <Text wrap="truncate-end" color={theme.status.warning}>
          {picker.error || picker.warning}
        </Text>
      )}
      <Text wrap="truncate-end" color={theme.text.secondary}>
        {picker.preview ? t('Esc Back') : picker.footer}
      </Text>
    </DialogFrame>
  );
}
