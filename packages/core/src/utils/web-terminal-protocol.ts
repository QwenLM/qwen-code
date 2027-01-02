/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** PTY admission error code shared by PTY backends, registry, daemon and Web Shell. */
export const PTY_CAPACITY_LIMIT_CODE = 'QWEN_PTY_ACTIVE_LIMIT';

/** WebSocket close reason used while another terminal create is in flight. */
export const TERMINAL_CREATING_CLOSE_REASON = 'Terminal is being created';
