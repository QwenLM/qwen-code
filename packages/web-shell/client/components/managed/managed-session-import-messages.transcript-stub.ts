/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedSessionImportMessages } from './managed-session-import-messages';

const EMPTY = '' as never;
const STUB = new Proxy({} as ManagedSessionImportMessages, {
  get: () => EMPTY,
});

export const MANAGED_SESSION_IMPORT_MESSAGES = {
  en: STUB,
  'zh-CN': STUB,
  'zh-TW': STUB,
  ru: STUB,
  ar: STUB,
  ja: STUB,
};

export function useManagedSessionImportMessages(): ManagedSessionImportMessages {
  return STUB;
}
