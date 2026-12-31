/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MouseEvent } from 'react';
import { base64ToBlob } from '../../utils/base64';
import { requestToast } from '../ToastHost';
import { androidSaveBridge, saveOnAndroid, MAX_BYTES } from './android-save';

export async function savePreview(
  event: MouseEvent<HTMLAnchorElement>,
  source: Blob | string,
) {
  const bridge = androidSaveBridge();
  if (!bridge) return;
  event.preventDefault();
  event.stopPropagation();
  const link = event.currentTarget;
  const root = link.closest('[data-web-shell-root]');
  try {
    let blob = source;
    if (typeof blob === 'string') {
      const comma = blob.indexOf(',');
      const match =
        comma > 0 &&
        /^data:(image\/[\w.+-]+);base64$/i.exec(blob.slice(0, comma));
      if (!match || blob.length - comma - 1 > Math.ceil(MAX_BYTES / 3) * 4) {
        throw new Error('Open Web Shell in a browser to save this image.');
      }
      blob = base64ToBlob(blob.slice(comma + 1), match[1]);
    }
    await saveOnAndroid(bridge, blob, link.download);
  } catch (error) {
    requestToast(
      'error',
      error instanceof Error ? error.message : 'Could not save the file.',
      root,
    );
  }
}
