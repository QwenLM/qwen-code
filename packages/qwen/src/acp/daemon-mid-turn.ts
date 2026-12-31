/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type {
  AgentSideConnection,
  ContentBlock,
} from '@agentclientprotocol/sdk';
import type {
  MidTurnInputWaitResult,
  MidTurnQueueDrainResult,
} from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { MID_TURN_QUEUE_DRAIN_METHOD } from '@qwen-code/acp-protocol/child/methods.js';
import type {
  InterTurnDrainScope,
  ModelInputContentBlock,
} from '@qwen-code/core';
import { requestDaemon } from './child-protocol.js';
import { normalizeSessionId } from './session-id.js';

export type MidTurnContent = readonly ModelInputContentBlock[];

/** The kernel's queue of one session. */
export interface MidTurnQueue {
  isLive(sessionId: string): boolean;
  /** Queues the message for the turn that is running. */
  submit(
    sessionId: string,
    uuid: string,
    content: MidTurnContent,
  ): Promise<void>;
  /** Takes back a message the turn has not read; reports it as cancelled. */
  recall(sessionId: string, uuid: string): void;
}

export interface MidTurnEvent {
  kind: string;
  commandUuid?: string;
  state?: string;
  message?: unknown;
}

interface Queued {
  messages: MidTurnContent[];
  /** They travel in the user's own prompt, which must not be recalled. */
  inPrompt: boolean;
}

const REPLY_TIMEOUT_MS = 2_000;
const MAX_TIMEOUTS_IN_A_ROW = 3;

/**
 * Pulls the messages a user queued during a turn from the daemon once per tool
 * batch of the main agent, right before the kernel reads its in-process queue
 * for the next model request.
 *
 * The daemon forgets a message once it answers, so an answered message is held
 * here until the model gets it: at the next tool batch, or with the next prompt.
 */
export class DaemonMidTurnController {
  private connection?: Partial<Pick<AgentSideConnection, 'extMethod'>>;
  private queue?: MidTurnQueue;
  private timeouts = 0;
  private unavailable = false;
  private readonly held = new Map<string, MidTurnContent[]>();
  /** Queued in the kernel and not read yet, by session and message uuid. */
  private readonly queued = new Map<string, Map<string, Queued>>();
  /** In-flight `craft/midTurnSendNow` cancel count per session. */
  private readonly sendNowInFlight = new Map<string, number>();
  /** Incremented on session cleanup to drop stale replies from prior lifetimes. */
  private readonly generations = new Map<string, number>();

  connect(
    connection: Partial<Pick<AgentSideConnection, 'extMethod'>>,
    queue: MidTurnQueue,
  ): void {
    this.connection = connection;
    this.queue = queue;
  }

  beginSendNow(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    this.sendNowInFlight.set(key, (this.sendNowInFlight.get(key) ?? 0) + 1);
  }

  endSendNow(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    const remaining = (this.sendNowInFlight.get(key) ?? 0) - 1;
    if (remaining > 0) this.sendNowInFlight.set(key, remaining);
    else this.sendNowInFlight.delete(key);
  }

  clearSession(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    this.generations.set(key, this.generationOf(key) + 1);
    this.held.delete(key);
    this.queued.get(key)?.clear();
    this.queued.delete(key);
    this.sendNowInFlight.delete(key);
  }

  async beforeInterTurnDrain(scope: InterTurnDrainScope): Promise<void> {
    // Both user-facing subagents (agentId set) and internal forks (agentId
    // unset, e.g. forked skills and background helpers) share the root
    // sessionId and run with isSubagent=true; neither should drain user input
    // queued for the main session.
    if (scope.isSubagent) return;
    await this.pull(scope.sessionId, scope.signal);
  }

  /**
   * Takes what no turn has read, for the prompt that starts the next one. It is
   * held again if that prompt is cancelled before it starts.
   */
  takeHeld(sessionId: string, promptUuid: string): ModelInputContentBlock[] {
    const key = normalizeSessionId(sessionId);
    const messages = this.held.get(key) ?? [];
    this.held.delete(key);
    if (messages.length > 0) {
      this.track(key, promptUuid, { messages, inPrompt: true });
    }
    return messages.flat();
  }

  onThreadEvent(sessionId: string, event: MidTurnEvent): void {
    const key = normalizeSessionId(sessionId);
    const queued = this.queued.get(key);
    if (!queued) return;
    const message = event.message as
      | { type?: string; command_uuid?: string; state?: string }
      | undefined;
    if (message?.type === 'result' || event.kind === 'turnFailed') {
      // Left in the queue, a message would start a turn that answers no
      // prompt, and the kernel's ACP host drops the output of such a turn.
      for (const [uuid, { inPrompt }] of [...queued]) {
        if (!inPrompt) this.queue!.recall(sessionId, uuid);
      }
      return;
    }
    const lifecycle =
      event.kind === 'commandLifecycle'
        ? { uuid: event.commandUuid, state: event.state }
        : message?.type === 'command_lifecycle'
          ? { uuid: message.command_uuid, state: message.state }
          : undefined;
    if (!lifecycle?.uuid || lifecycle.state === 'queued') return;
    const entry = queued.get(lifecycle.uuid);
    if (!entry) return;
    queued.delete(lifecycle.uuid);
    if (queued.size === 0) this.queued.delete(key);
    if (lifecycle.state === 'cancelled' || lifecycle.state === 'discarded') {
      this.hold(key, entry.messages);
    }
  }

  private isSendNowInFlight(key: string): boolean {
    return (this.sendNowInFlight.get(key) ?? 0) > 0;
  }

  private generationOf(key: string): number {
    return this.generations.get(key) ?? 0;
  }

  private async pull(sessionId: string, signal?: AbortSignal): Promise<void> {
    const key = normalizeSessionId(sessionId);
    const generation = this.generationOf(key);
    const connection = this.connection;
    if (
      !hasExtMethod(connection) ||
      !this.queue?.isLive(sessionId) ||
      signal?.aborted ||
      this.isSendNowInFlight(key)
    ) {
      return;
    }
    if (!this.unavailable) {
      await this.request(connection, sessionId, key, generation, signal);
    }
    // A message that arrives after a cancel, close, or send-now waits for the
    // next prompt rather than entering a turn that is ending.
    if (
      this.generationOf(key) !== generation ||
      signal?.aborted ||
      !this.queue.isLive(sessionId) ||
      this.isSendNowInFlight(key)
    ) {
      return;
    }
    const pending = this.held.get(key);
    if (!pending?.length) return;
    this.held.delete(key);
    for (let i = 0; i < pending.length; i++) {
      if (
        this.generationOf(key) !== generation ||
        !this.queue.isLive(sessionId)
      ) {
        return;
      }
      if (signal?.aborted || this.isSendNowInFlight(key)) {
        this.holdFront(key, pending.slice(i));
        return;
      }
      await this.submit(sessionId, key, generation, pending[i]!);
    }
  }

  /** Waits for the answer for a while; a late one is held all the same. */
  private async request(
    connection: Pick<AgentSideConnection, 'extMethod'>,
    sessionId: string,
    key: string,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const answered = requestDaemon(connection, MID_TURN_QUEUE_DRAIN_METHOD, {
      sessionId,
    }).then(
      (reply) => {
        this.timeouts = 0;
        this.unavailable = false;
        if (
          this.generationOf(key) === generation &&
          this.queue?.isLive(sessionId)
        ) {
          this.hold(key, parseReply(reply));
        }
      },
      (error: unknown) => {
        if ((error as { code?: unknown } | undefined)?.code === -32601) {
          this.unavailable = true;
        }
      },
    );
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      answered,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          // A client that never answers must not slow down every tool batch.
          this.timeouts += 1;
          if (this.timeouts >= MAX_TIMEOUTS_IN_A_ROW) this.unavailable = true;
          resolve();
        }, REPLY_TIMEOUT_MS);
        onAbort = resolve;
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }

  private async submit(
    sessionId: string,
    key: string,
    generation: number,
    content: MidTurnContent,
  ): Promise<void> {
    // Always a new uuid: the kernel ignores one it has seen, and a message
    // that was taken back is submitted again.
    const uuid = randomUUID();
    const queued = this.track(key, uuid, {
      messages: [content],
      inPrompt: false,
    });
    try {
      await this.queue!.submit(sessionId, uuid, content);
    } catch {
      if (queued.delete(uuid)) {
        if (queued.size === 0 && this.queued.get(key) === queued) {
          this.queued.delete(key);
        }
        if (
          this.generationOf(key) === generation &&
          this.queue?.isLive(sessionId)
        ) {
          this.holdFront(key, [content]);
        }
      }
    }
  }

  private track(key: string, uuid: string, entry: Queued): Map<string, Queued> {
    let queued = this.queued.get(key);
    if (!queued) this.queued.set(key, (queued = new Map()));
    return queued.set(uuid, entry);
  }

  private hold(key: string, messages: MidTurnContent[]): void {
    if (messages.length === 0) return;
    const held = this.held.get(key);
    if (held) held.push(...messages);
    else this.held.set(key, [...messages]);
  }

  private holdFront(key: string, messages: MidTurnContent[]): void {
    if (messages.length === 0) return;
    const held = this.held.get(key);
    if (held) held.unshift(...messages);
    else this.held.set(key, [...messages]);
  }
}

function hasExtMethod(
  connection: Partial<Pick<AgentSideConnection, 'extMethod'>> | undefined,
): connection is Pick<AgentSideConnection, 'extMethod'> {
  return typeof connection?.extMethod === 'function';
}

/** Reads `items`, or from an older host the plain `messages`. */
function parseReply(
  reply: MidTurnQueueDrainResult | MidTurnInputWaitResult,
): MidTurnContent[] {
  if (!reply || typeof reply !== 'object') return [];
  const { items, messages } = reply as Partial<MidTurnQueueDrainResult>;
  const contents = Array.isArray(items)
    ? items.map((item: { content?: ContentBlock[] } | null) =>
        (item?.content ?? []).map(toModelBlock),
      )
    : Array.isArray(messages)
      ? messages.map((text) => [textBlock(String(text))])
      : [];
  return contents.filter((content) =>
    content.some((block) => block.type !== 'text' || block.text.trim() !== ''),
  );
}

function toModelBlock(block: ContentBlock): ModelInputContentBlock {
  switch (block.type) {
    case 'text':
      return textBlock(block.text);
    case 'image':
      return {
        type: 'image',
        source: {
          type: 'base64',
          mediaType: block.mimeType,
          data: block.data,
        },
      } as ModelInputContentBlock;
    case 'resource':
      if ('text' in block.resource) {
        return textBlock(`@${block.resource.uri}\n${block.resource.text}`);
      }
      break;
    default:
  }
  return textBlock('[Attachment could not be processed]');
}

function textBlock(text: string): ModelInputContentBlock & { type: 'text' } {
  return { type: 'text', text };
}
