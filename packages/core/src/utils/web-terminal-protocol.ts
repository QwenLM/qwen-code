/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * PTY admission failure token emitted by bun-pty and formatted/inspected by
 * the web terminal registry, daemon and Web Shell.
 */
export const PTY_CAPACITY_LIMIT_CODE = 'QWEN_PTY_ACTIVE_LIMIT';

/**
 * WebSocket close reason emitted by the daemon terminal route for any
 * retryable creation attempt (in-flight creation or concurrency saturation).
 */
export const TERMINAL_CREATING_CLOSE_REASON = 'Terminal is being created';
