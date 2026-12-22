/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Moved to the serve package (#19476). No in-repo importer uses this path any
// more; the re-export stays only so the serve-boundary migration keeps the old
// path resolvable. Import and mock the module at its new path.
export * from '@qwen-code/serve/support/utils/housekeeping/throttledOnce.js';
