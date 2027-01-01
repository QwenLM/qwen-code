/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import { getConfigValue } from '../index.js';
import { parseBoolean, parseObjectGateValue } from './gateParseUtils.js';

export const PDF_WASM_FEATURE_GATE = 'pdf_wasm';
export const PDF_WASM_FEATURE_ENV = `${BRAND_FIXED_ENV_PREFIX}ENABLE_PDF_WASM`;

/** Controls only the bundled fallback; native image/text reading remains available. */
export function isPdfWasmEnabled(setting?: boolean): boolean {
  const environmentEnabled = parseBoolean(process.env[PDF_WASM_FEATURE_ENV]);
  const localEnabled = environmentEnabled ?? setting;
  if (localEnabled !== undefined) return localEnabled;
  const remoteEnabled = parseObjectGateValue(
    getConfigValue(PDF_WASM_FEATURE_GATE),
  )?.['enabled'];
  return typeof remoteEnabled === 'boolean' ? remoteEnabled : false;
}
