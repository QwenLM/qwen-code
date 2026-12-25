/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as methods from '../src/child/methods.js';
import type {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  CHANNEL_LIVENESS_META_KEY,
  CHANNEL_STARTUP_PROFILE_META_KEY,
  SESSION_RETIREMENT_RECEIPT_META_KEY,
} from '../src/child/meta-keys.js';

type Names<T> = T extends string ? T : T[keyof T];

/** Every private method and notification name of the protocol. */
export type MethodName = Names<(typeof methods)[keyof typeof methods]>;

/** What the daemon offers in its handshake and a child may leave out. */
export type OptionalCapability =
  | typeof ACTIVE_WORK_HEARTBEAT_META_KEY
  | typeof CHANNEL_LIVENESS_META_KEY
  | typeof CHANNEL_STARTUP_PROFILE_META_KEY
  | typeof SESSION_RETIREMENT_RECEIPT_META_KEY;

/** What a case needs the model to do. Each child has tools of its own for it. */
export interface Actions {
  readFile: { path: string };
}

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

export interface Launch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * How the conformance cases start one ACP child and what it does not do yet.
 * A child's team keeps this next to the child, as the default export of a
 * module, and runs the cases with QWEN_ACP_CONFORMANCE_CHILD set to its path.
 */
export interface ChildUnderTest {
  name: string;
  /**
   * The command that starts the child. `env` has the variables the daemon
   * sets and an isolated HOME; every model request must go to `modelBaseUrl`.
   */
  launch(sandbox: {
    home: string;
    cwd: string;
    modelBaseUrl: string;
    env: Record<string, string>;
  }): Launch | Promise<Launch>;
  /** The child's tool call for each action; leave out what it has no tool for. */
  toolCalls: {
    [A in keyof Actions]?: (input: Actions[A]) => ToolCall;
  };
  /**
   * What the child does not support yet, each with the reason or a link. A
   * listed case passes only while the child really lacks it: it answers the
   * request with -32601, or never sends the request or notification.
   */
  unsupported: {
    capabilities?: Partial<Record<OptionalCapability, string>>;
    daemonToChildRequests?: Partial<Record<MethodName, string>>;
    childToDaemonRequests?: Partial<Record<MethodName, string>>;
    childToDaemonNotifications?: Partial<Record<MethodName, string>>;
  };
  /** How long to wait for a message from the child; 10 seconds by default. */
  waitMs?: number;
}
