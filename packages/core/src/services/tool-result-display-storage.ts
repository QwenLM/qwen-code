/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Public owner module for the lossless tool-result display envelope.
 *
 * The codec itself lives in the utils leaf layer
 * (`utils/tool-result-display-envelope.ts`) because the universal restoration
 * choke point `validateTranscriptRecord` is a utils module, and core utils must
 * not import runtime values upward from services (architecture lint rule
 * `no-core-utils-upward-import`). This services module is the stable public
 * entry point the recorder wires through; see the design doc
 * `docs/design/tool-result-display-dedup.md` for the full rationale.
 */
export {
  slimToolResultDisplay,
  restoreToolResultDisplayEnvelope,
  TOOL_RESULT_DISPLAY_ENVELOPE_MIN_BYTES,
  TOOL_RESULT_DISPLAY_ENVELOPE_MAX_BYTES,
} from '../utils/tool-result-display-envelope.js';
