/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import type {
  AutoModeDecision,
  AutoModeOutcome,
  FallbackToAskReason,
} from './autoMode.js';
import type { ClassifierResult } from './classifier.js';
import type { ToolCallRequestInfo } from '../core/turn.js';

export interface AutoApprovalStage {
  stage: ClassifierResult['stage'];
  model: string;
  status: 'running' | 'completed' | 'unavailable' | 'cancelled';
  startedAt: number;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface AutoApprovalSnapshot {
  id: string;
  source: AutoModeDecision['via'] | 'policy' | 'allow-rule';
  result: AutoModeOutcome['kind'] | 'reviewing' | 'cancelled';
  reasonCode?:
    | FallbackToAskReason
    | 'classifier_blocked'
    | 'destructive_command';
  durationMs?: number;
  stages: readonly AutoApprovalStage[];
}

// Keep pending call identity intact: the scheduler checks it after every await.
export class AutoApprovalReviews {
  private readonly reviews = new WeakMap<
    ToolCallRequestInfo,
    AutoApprovalReview
  >();
  private readonly suppressed = new WeakSet<AutoApprovalReview>();

  constructor(
    private readonly notify: () => void,
    private readonly onSnapshot?: (
      request: ToolCallRequestInfo,
      snapshot: AutoApprovalSnapshot,
      sessionId: string | undefined,
    ) => void,
    private readonly getSessionId?: () => string | undefined,
  ) {}

  private cancelReview(review: AutoApprovalReview, notify: boolean) {
    if (notify) {
      review.cancel();
      return;
    }
    this.suppressed.add(review);
    try {
      review.cancel();
    } finally {
      this.suppressed.delete(review);
    }
  }

  isCurrent(
    request: ToolCallRequestInfo,
    review: AutoApprovalReview | undefined,
  ) {
    return this.reviews.get(request) === review;
  }

  cancel(request: ToolCallRequestInfo, notify = true) {
    const review = this.reviews.get(request);
    if (review) this.cancelReview(review, notify);
  }

  retarget(previous: ToolCallRequestInfo, next: ToolCallRequestInfo) {
    const review = this.reviews.get(previous);
    if (!review) return;
    this.reviews.delete(previous);
    this.reviews.set(next, review);
  }

  retargetAndCancel(
    previous: ToolCallRequestInfo,
    next: ToolCallRequestInfo,
    notify = true,
  ) {
    this.retarget(previous, next);
    this.cancel(next, notify);
  }

  allow(request: ToolCallRequestInfo, explicit?: boolean) {
    this.start(request).policy('approved', explicit);
  }

  start(request: ToolCallRequestInfo) {
    this.cancel(request);
    const sessionId = this.getSessionId?.();
    const review = new AutoApprovalReview((snapshot) => {
      this.onSnapshot?.(request, snapshot, sessionId);
      if (!this.suppressed.has(review)) this.notify();
    });
    this.reviews.set(request, review);
    return review;
  }

  project = <T extends { request: ToolCallRequestInfo }>(call: T): T => {
    const autoApproval = this.reviews.get(call.request)?.snapshot;
    return autoApproval ? { ...call, autoApproval } : call;
  };
}

// Pinned selectors append a NUL-delimited endpoint. Only publish the SDK-sized label.
function modelLabel(model: string) {
  return model.split('\0', 1)[0].slice(0, 256);
}

export class AutoApprovalReview {
  private readonly id = randomUUID();
  private readonly start = Date.now();
  private stages: AutoApprovalStage[] = [];
  private closed = false;
  private signal?: AbortSignal;
  snapshot?: AutoApprovalSnapshot;

  constructor(
    private readonly publish: (snapshot: AutoApprovalSnapshot) => void,
  ) {}

  private emit(
    source: AutoApprovalSnapshot['source'],
    result: AutoApprovalSnapshot['result'],
    reasonCode?: AutoApprovalSnapshot['reasonCode'],
  ) {
    if (this.closed) return;
    this.closed = result !== 'reviewing';
    if (this.closed) this.signal?.removeEventListener('abort', this.cancel);
    this.snapshot = {
      id: this.id,
      source,
      result,
      stages: this.stages,
      ...(reasonCode && { reasonCode }),
      ...(this.closed && { durationMs: Math.max(0, Date.now() - this.start) }),
    };
    this.publish(this.snapshot);
  }

  policy(result: 'approved' | 'blocked', explicitAllow = false) {
    this.emit(explicitAllow ? 'allow-rule' : 'policy', result);
  }

  finish(decision: AutoModeDecision, outcome: AutoModeOutcome) {
    this.emit(
      decision.via,
      outcome.kind,
      outcome.kind === 'fallback'
        ? outcome.reason
        : outcome.kind === 'blocked'
          ? decision.via === 'blocked:destructive-command'
            ? 'destructive_command'
            : outcome.reason
          : undefined,
    );
  }

  begin(stage: AutoApprovalStage['stage'], model: string, signal: AbortSignal) {
    if (this.closed) return;
    if (!this.signal) {
      this.signal = signal;
      signal.addEventListener('abort', this.cancel, { once: true });
    }
    this.stages = [
      ...this.stages,
      {
        stage,
        model: modelLabel(model),
        startedAt: Date.now(),
        status: 'running',
      },
    ];
    if (signal.aborted) this.cancel();
    else this.emit('classifier', 'reviewing');
  }

  response = (model: string, usage?: GenerateContentResponseUsageMetadata) => {
    const current = this.stages.at(-1);
    if (this.closed || current?.status !== 'running') return;
    const next = { ...current, model: modelLabel(model) };
    for (const [key, count] of [
      ['inputTokens', usage?.promptTokenCount],
      ['outputTokens', usage?.candidatesTokenCount],
      ['totalTokens', usage?.totalTokenCount],
    ] as const) {
      if (
        typeof count === 'number' &&
        Number.isSafeInteger(count) &&
        count >= 0
      )
        next[key] = count;
    }
    this.stages = [...this.stages.slice(0, -1), next];
  };

  end(status: 'completed' | 'unavailable' | 'cancelled') {
    const current = this.stages.at(-1);
    if (this.closed || current?.status !== 'running') return;
    this.stages = [
      ...this.stages.slice(0, -1),
      {
        ...current,
        status,
        durationMs: Math.max(0, Date.now() - current.startedAt),
      },
    ];
    this.emit('classifier', status === 'cancelled' ? 'cancelled' : 'reviewing');
  }

  cancel = () => {
    this.end('cancelled');
    if (this.stages.length) this.emit('classifier', 'cancelled');
    this.closed = true;
    this.signal?.removeEventListener('abort', this.cancel);
  };
}
