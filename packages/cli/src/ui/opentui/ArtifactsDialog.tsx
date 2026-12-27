/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import { t } from '../../i18n/index.js';
import {
  useArtifactPicker,
  type ArtifactDialogProps,
} from '../hooks/use-artifact-picker.js';
import { renderTerminalImage } from '../utils/terminal-image-renderer.js';
import { truncateToWidth } from '../utils/textUtils.js';
import { DialogFrame, dialogContentWidth } from './dialogs-shared.js';
import { toOriginalKey } from './key-map.js';
import { statusLineStyledText } from './status-line-text.js';
import { C } from './theme.js';

export function OpenTuiArtifactsDialog(props: ArtifactDialogProps) {
  const width = dialogContentWidth(useTerminalDimensions().width);
  const picker = useArtifactPicker(props, width);
  useKeyboard((key) => picker.handleKey(toOriginalKey(key)));
  const image =
    picker.preview &&
    renderTerminalImage({
      display: {
        type: 'terminal_image',
        filePath: picker.preview,
        mimeType: 'image/png',
      },
      stdoutIsTTY: false,
      contentWidth: width,
      availableTerminalHeight: Math.max(1, props.height - 6),
    });
  return (
    <DialogFrame bodyLayout={{ compact: true, border: true }}>
      <text fg={C.text} attributes={1}>
        {truncateToWidth(picker.title, width)}
      </text>
      {image ? (
        image.kind === 'ansi' ? (
          image.lines.map((line, i) => (
            <text
              key={i}
              content={statusLineStyledText(line, { dim: false })}
            />
          ))
        ) : (
          <text fg={C.yellow}>
            {t(
              'PNG preview unavailable. Press Esc, then Enter to open locally.',
            )}
          </text>
        )
      ) : (
        picker.rows.map((row) => (
          <box key={row.key} flexDirection="column">
            {row.heading && (
              <text fg={C.dim} attributes={1}>
                {row.heading}
              </text>
            )}
            <text fg={row.selected ? C.green : C.text}>{row.text}</text>
          </box>
        ))
      )}
      <text fg={C.dim}>{truncateToWidth(picker.details, width)}</text>
      {(picker.error || picker.warning) && (
        <text fg={C.yellow}>
          {truncateToWidth(picker.error || picker.warning, width)}
        </text>
      )}
      <text fg={C.dim}>
        {truncateToWidth(picker.preview ? t('Esc Back') : picker.footer, width)}
      </text>
    </DialogFrame>
  );
}
