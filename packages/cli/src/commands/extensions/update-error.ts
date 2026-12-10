/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { t } from '../../i18n/index.js';
import { getErrorMessage } from '../../utils/errors.js';

export function getExtensionUpdateErrorMessage(error: unknown): string {
  if (
    error instanceof Error &&
    'code' in error &&
    error.code === 'extension_credential_unavailable'
  ) {
    return t('Check your Git credentials and retry the update.');
  }
  return getErrorMessage(error);
}
