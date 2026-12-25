/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  LifecycleNotifications,
  LifecycleRequests,
} from './families/lifecycle.js';

// A name is missing here until its family has types; `methods.ts` has them all.
export type DaemonToChildRequests = LifecycleRequests;
export type ChildToDaemonNotifications = LifecycleNotifications;

export type ParamsOf<Map, M extends keyof Map> = Map[M] extends {
  params: infer P;
}
  ? P
  : never;

export type ResultOf<Map, M extends keyof Map> = Map[M] extends {
  result: infer R;
}
  ? R
  : never;

/** What a child implements; one that lacks a method leaves its key out. */
export type ChildRequestHandlers = {
  [M in keyof DaemonToChildRequests]: (
    params: ParamsOf<DaemonToChildRequests, M>,
  ) => Promise<ResultOf<DaemonToChildRequests, M>>;
};
