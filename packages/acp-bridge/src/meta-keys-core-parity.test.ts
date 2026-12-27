/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as protocol from '@qwen-code/acp-protocol/child/meta-keys.js';
import { QWEN_AGENT_MESSAGE_META_KEY } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import {
  SESSION_AUTOMATIC_MEMORY_META_KEY,
  SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY,
} from '@qwen-code/qwen-code-core/memory/automatic-memory-policy.js';
import { SESSION_EXECUTION_ENGINE_META_KEY } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { SESSION_PROMPT_RECONCILIATION_META_KEY } from '@qwen-code/qwen-code-core/services/session-prompt-reconciliation.js';
import {
  DAEMON_TRACEPARENT_META_KEY,
  DAEMON_TRACESTATE_META_KEY,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import {
  TURN_TIMING_META_KEY,
  TURN_TIMING_REQUEST_META_KEY,
} from '@qwen-code/qwen-code-core/telemetry/turn-timing.js';
import {
  INVOCATION_CONTEXT_META_KEY,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
} from '@qwen-code/qwen-code-core/utils/invocation-context.js';
import { expect, it } from 'vitest';

// Core defines these keys itself and must not depend on the protocol package,
// and the protocol package must not depend on core. This package sees both.
it('spells the keys core defines as the protocol does', () => {
  expect({ ...protocol }).toMatchObject({
    DAEMON_TRACEPARENT_META_KEY,
    DAEMON_TRACESTATE_META_KEY,
    INVOCATION_CONTEXT_META_KEY,
    PRIVATE_PARENT_CAPABILITY_META_KEY,
    QWEN_AGENT_MESSAGE_META_KEY,
    SESSION_AUTOMATIC_MEMORY_META_KEY,
    SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY,
    SESSION_EXECUTION_ENGINE_META_KEY,
    SESSION_PROMPT_RECONCILIATION_META_KEY,
    TURN_TIMING_META_KEY,
    TURN_TIMING_REQUEST_META_KEY,
  });
});
