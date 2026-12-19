/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Lives in the settings package (#19476) so the settings schema can import
// it after the schema itself moves there (#20665); the old path keeps
// working for its importers.
export * from '@qwen-code/settings/config/generation-config-settings.js';
