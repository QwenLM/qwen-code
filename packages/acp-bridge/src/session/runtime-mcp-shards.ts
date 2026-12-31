/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HarnessChannel } from '../channel/channel-lifecycle.js';
import type {
  ShardBroadcastTarget,
  ShardBroadcastContext,
} from '../channel/channel-broadcast.js';
import { SERVE_CONTROL_EXT_METHODS } from '../status.js';

/**
 * Owns the per-workspace runtime-MCP desired state replay into shards and the
 * mutation queue that orders add/remove/manage against replay. Revisions
 * prevent an older in-flight replay from certifying newer configuration;
 * failures are retried by the next fresh-session attempt.
 */
export function createRuntimeMcpShardSynchronizer<
  T extends ShardBroadcastTarget,
>(options: {
  enabled: boolean;
  configs: ReadonlyMap<string, Record<string, unknown>>;
  disabled: ReadonlySet<string>;
  revision: () => number;
  timeoutMs: number;
  context: ShardBroadcastContext<T>;
}) {
  const syncedRevisions = new WeakMap<HarnessChannel, number>();

  // Serialize desired-state mutations and replays so a slow add cannot land
  // after a concurrent remove returned `not_present` (resurrecting a deleted
  // server) and a replay cannot re-add a server a concurrent disable excluded.
  let mutationTail: Promise<unknown> = Promise.resolve();
  const serialize = <R>(fn: () => Promise<R>): Promise<R> => {
    const run = mutationTail.then(fn, fn);
    mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const synchronize = (info: T): Promise<void> => {
    // Fast path before enqueueing: a shard already synced at the current
    // revision (or sharding disabled) needs no replay, so an unrelated hung
    // MCP manage/add/remove must not head-of-line block its fresh sessions.
    // Revision only advances inside queued transactions, so equality means
    // this harness is consistent; any in-flight change either fan-outs to this
    // live shard or targets a new unsynced harness (which misses this check).
    if (!options.enabled) return Promise.resolve();
    if (syncedRevisions.get(info.harness) === options.revision()) {
      return Promise.resolve();
    }
    // Nothing to replay: a brand-new shard is never in `syncedRevisions`, so
    // without this it queues behind an unrelated MCP mutation (up to the manage
    // deadline) only to discover the desired set is empty. Keyed on "nothing to
    // replay" — the revision comparison above still runs.
    let replayable = false;
    for (const name of options.configs.keys()) {
      if (!options.disabled.has(name)) {
        replayable = true;
        break;
      }
    }
    if (!replayable) return Promise.resolve();
    return serialize(async () => {
      if (!options.enabled) return;
      const revision = options.revision();
      if (syncedRevisions.get(info.harness) === revision) return;
      // Disabled servers are excluded on every shard by `manageMcpServer`;
      // adding them here would be rejected by the child and poison
      // fresh-session admission, so they are never replayed.
      const configs = Array.from(options.configs).filter(
        ([name]) => !options.disabled.has(name),
      );
      if (configs.length === 0) {
        if (options.revision() === revision) {
          syncedRevisions.set(info.harness, revision);
        }
        return;
      }
      await options.context.withWorkspaceControl(info.harness, async () => {
        for (const [name, config] of configs) {
          if (options.disabled.has(name) || !options.configs.has(name))
            continue;
          try {
            const response: Record<string, unknown> =
              await options.context.invokeChannel(
                info,
                SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
                { name, config },
                options.timeoutMs,
              );
            if (response['skipped'] === true) {
              const reason = String(response['reason'] ?? 'not accepted');
              // The direct-add path treats these two as soft refusals and
              // returns them rather than failing the request. Throwing here
              // would fail every later fresh create on this shard identically,
              // because the revision is only stamped after a whole successful
              // loop and nothing marks the shard ineligible.
              if (
                reason === 'budget_warning_only' ||
                reason === 'runtime_name_conflict'
              ) {
                options.context.onWarning(
                  `qwen serve: runtime MCP ${name} was skipped on ACP shard ${info.id}: ${reason}`,
                );
                continue;
              }
              throw new Error(
                `runtime MCP ${name} was skipped while synchronizing ACP shard ${info.id}: ${reason}`,
              );
            }
            if (
              response['name'] !== name ||
              typeof response['toolCount'] !== 'number'
            ) {
              throw new Error(
                `runtime MCP ${name} returned an invalid add response on ACP shard ${info.id}`,
              );
            }
          } catch (error) {
            options.context.onWarning(
              `qwen serve: runtime MCP ${name} synchronization failed on ACP shard ${info.id}: ${error instanceof Error ? error.message : String(error)}`,
            );
            throw error;
          }
        }
        if (options.revision() === revision) {
          syncedRevisions.set(info.harness, revision);
        }
      });
    });
  };

  return { synchronize, serialize };
}
