/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// First char must be alphanumeric: without it the class admits flag-shaped
// values like `--help`/`-x`, which are interpolated into CLI invocations
// downstream and misparsed as options (measured: a tampered plan carrying
// host "--help" turned the welded issue-context call into a help print).
export const HOSTNAME_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?$/;
