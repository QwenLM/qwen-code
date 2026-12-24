/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  scheduledDeliveryId,
  type ScheduledDeliveryStage,
} from '@qwen-code/acp-bridge/status';

export interface ChannelDeliveryAuthorizationTarget {
  channelName: string;
  type: 'user' | 'chat';
  id: string;
}

interface PromptAuthorization {
  sessionId: string;
  deliveryId: string;
  target: ChannelDeliveryAuthorizationTarget;
}

interface ScheduledTaskAuthorization {
  targetKeys: ReadonlySet<string>;
  oneShotAfter?: number;
  lastConsumedAt: number;
}

type ScheduledTaskRegistration = {
  sessionId: string;
  taskId: string;
  recurring: boolean;
  lastFiredAt?: number;
} & (
  | { target: ChannelDeliveryAuthorizationTarget }
  | { targets: readonly ChannelDeliveryAuthorizationTarget[] }
);

type DeliveryAuthorizationRequest = {
  sessionId: string;
  deliveryId: string;
  promptId?: string;
  taskId?: string;
  firedAt?: number;
  stage?: ScheduledDeliveryStage;
} & (
  | {
      source: 'prompt' | 'scheduled';
      target: ChannelDeliveryAuthorizationTarget;
    }
  | {
      source: 'scheduled';
      targets: readonly ChannelDeliveryAuthorizationTarget[];
    }
);

function authorizationKey(
  workspaceCwd: string,
  sessionId: string,
  id: string,
): string {
  return JSON.stringify([workspaceCwd, sessionId, id]);
}

function targetsEqual(
  left: ChannelDeliveryAuthorizationTarget,
  right: ChannelDeliveryAuthorizationTarget,
): boolean {
  return (
    left.channelName === right.channelName &&
    left.type === right.type &&
    left.id === right.id
  );
}

function targetKey(target: ChannelDeliveryAuthorizationTarget): string {
  return JSON.stringify([target.channelName, target.type, target.id]);
}

function isExactTargetSet(
  requested: readonly string[],
  authorized: ReadonlySet<string>,
): boolean {
  return (
    requested.length > 0 &&
    requested.length === authorized.size &&
    new Set(requested).size === requested.length &&
    requested.every((key) => authorized.has(key))
  );
}

export class ChannelDeliveryAuthorizationStore {
  readonly #prompts = new Map<string, ChannelDeliveryAuthorizationTarget>();
  readonly #scheduledTasks = new Map<string, ScheduledTaskAuthorization>();
  /** Per task, the fires that still owe a final message, with its targets. */
  readonly #owedFinals = new Map<string, Map<number, ReadonlySet<string>>>();

  authorizePrompt(
    workspaceCwd: string,
    authorization: PromptAuthorization,
  ): void {
    this.#prompts.set(
      authorizationKey(
        workspaceCwd,
        authorization.sessionId,
        authorization.deliveryId,
      ),
      authorization.target,
    );
  }

  revokePrompt(
    workspaceCwd: string,
    sessionId: string,
    deliveryId: string,
  ): void {
    this.#prompts.delete(authorizationKey(workspaceCwd, sessionId, deliveryId));
  }

  registerScheduledTask(
    workspaceCwd: string,
    authorization: ScheduledTaskRegistration,
  ): void {
    const key = authorizationKey(
      workspaceCwd,
      authorization.sessionId,
      authorization.taskId,
    );
    const current = this.#scheduledTasks.get(key);
    const targets =
      'targets' in authorization
        ? authorization.targets
        : [authorization.target];
    const keys = targets.map(targetKey);
    // A consumed one-shot can still owe a final after its registration is gone.
    const previousTargets =
      current?.targetKeys ?? this.#owedFinals.get(key)?.values().next().value;
    if (previousTargets && !isExactTargetSet(keys, previousTargets)) {
      this.#owedFinals.delete(key);
    }
    this.#scheduledTasks.set(key, {
      targetKeys: new Set(keys),
      oneShotAfter: authorization.recurring
        ? undefined
        : (authorization.lastFiredAt ?? 0),
      lastConsumedAt: current?.lastConsumedAt ?? authorization.lastFiredAt ?? 0,
    });
  }

  hasScheduledTask(
    workspaceCwd: string,
    sessionId: string,
    taskId: string,
  ): boolean {
    const key = authorizationKey(workspaceCwd, sessionId, taskId);
    return this.#scheduledTasks.has(key);
  }

  revokeScheduledTask(
    workspaceCwd: string,
    sessionId: string,
    taskId: string,
  ): void {
    const key = authorizationKey(workspaceCwd, sessionId, taskId);
    this.#scheduledTasks.delete(key);
    this.#owedFinals.delete(key);
  }

  consume(
    workspaceCwd: string,
    request: DeliveryAuthorizationRequest,
  ): boolean {
    if (request.source === 'prompt') {
      if (request.promptId !== request.deliveryId) return false;
      const key = authorizationKey(
        workspaceCwd,
        request.sessionId,
        request.deliveryId,
      );
      const target = this.#prompts.get(key);
      if (!target || !targetsEqual(target, request.target)) return false;
      this.#prompts.delete(key);
      return true;
    }

    if (
      typeof request.taskId !== 'string' ||
      typeof request.firedAt !== 'number' ||
      !Number.isFinite(request.firedAt) ||
      request.deliveryId !==
        scheduledDeliveryId(request.taskId, request.firedAt, request.stage)
    ) {
      return false;
    }
    const key = authorizationKey(
      workspaceCwd,
      request.sessionId,
      request.taskId,
    );
    const authorization = this.#scheduledTasks.get(key);
    const targets = 'targets' in request ? request.targets : [request.target];
    const targetKeys = targets.map(targetKey);
    if (request.stage === 'final') {
      const owed = this.#owedFinals.get(key);
      const owedTargets = owed?.get(request.firedAt);
      // A later fire may already have been delivered, and a one-shot is no
      // longer registered; an edit made since still decides the targets.
      if (
        !owed ||
        !owedTargets ||
        !isExactTargetSet(targetKeys, authorization?.targetKeys ?? owedTargets)
      ) {
        return false;
      }
      owed.delete(request.firedAt);
      if (owed.size === 0) this.#owedFinals.delete(key);
      return true;
    }
    if (
      !authorization ||
      request.firedAt <= authorization.lastConsumedAt ||
      !isExactTargetSet(targetKeys, authorization.targetKeys)
    ) {
      return false;
    }
    if (request.stage === 'interim') {
      const owed = this.#owedFinals.get(key) ?? new Map();
      this.#owedFinals.set(
        key,
        owed.set(request.firedAt, authorization.targetKeys),
      );
    }
    // PATCH anchors a new one-shot at the edit minute. A recurring fire
    // already in progress must not consume the next slot's registration.
    if (
      authorization.oneShotAfter === undefined ||
      request.firedAt <= authorization.oneShotAfter
    ) {
      authorization.lastConsumedAt = request.firedAt;
    } else {
      this.#scheduledTasks.delete(key);
    }
    return true;
  }
}
