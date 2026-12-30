/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SwarmBoardMessage,
  SwarmBoardMessageType,
  SwarmDirectMessageRecord,
  SwarmMemberRecord,
  SwarmOpenFailEntry,
  SwarmPlanDocument,
  SwarmWorkItem,
} from './types.js';

export const SWARM_BOARD_MESSAGE_TYPES = [
  'post',
  'fact',
  'fail',
  'patch_summary',
] as const;

export function isSwarmBoardMessageType(
  value: unknown,
): value is SwarmBoardMessageType {
  return (
    typeof value === 'string' &&
    (SWARM_BOARD_MESSAGE_TYPES as readonly string[]).includes(value)
  );
}

export interface ValidatedPostGrounding {
  readonly messageType?: SwarmBoardMessageType;
  readonly scope?: string;
  readonly basis?: string;
  readonly resolvesFailSeqs?: number[];
  readonly groundedRefs: number[];
  readonly warnings: string[];
}

/**
 * Deterministic write-time grounding for typed evidence posts (`fact`, `fail`,
 * `patch_summary`), `#seq` references, and `resolves_fail_seqs`.
 */
export function validatePostGrounding(input: {
  readonly messageType?: SwarmBoardMessageType;
  readonly scope?: string;
  readonly basis?: string;
  readonly resolvesFailSeqs?: readonly number[];
  readonly parsedRefs: readonly number[];
  readonly existingPosts: readonly SwarmBoardMessage[];
}): ValidatedPostGrounding {
  const existingHead =
    input.existingPosts.length > 0
      ? input.existingPosts[input.existingPosts.length - 1]!.seq
      : 0;

  if (
    input.messageType !== undefined &&
    !isSwarmBoardMessageType(input.messageType)
  ) {
    throw new Error(
      `Invalid message_type "${String(input.messageType)}". Must be one of: ${SWARM_BOARD_MESSAGE_TYPES.join(', ')}.`,
    );
  }

  const messageType = input.messageType;
  const scope = input.scope?.trim() || undefined;
  const basis = input.basis?.trim() || undefined;

  if ((messageType === 'fact' || messageType === 'fail') && !basis) {
    throw new Error(
      `Typed "${messageType}" posts require a non-empty \`basis\` citing concrete evidence (file:line, command, or test output).`,
    );
  }

  const groundedRefs: number[] = [];
  const invalidRefs: number[] = [];
  for (const refSeq of input.parsedRefs) {
    if (Number.isSafeInteger(refSeq) && refSeq >= 1 && refSeq <= existingHead) {
      groundedRefs.push(refSeq);
    } else {
      invalidRefs.push(refSeq);
    }
  }

  const warnings: string[] = [];
  const isStrictEvidenceType =
    messageType === 'fact' ||
    messageType === 'fail' ||
    messageType === 'patch_summary';
  if (invalidRefs.length > 0) {
    const formatted = invalidRefs.map((s) => `#${s}`).join(', ');
    if (isStrictEvidenceType) {
      throw new Error(
        `Invalid #seq reference(s) ${formatted}: must be within 1..${existingHead} (current board head).`,
      );
    }
    warnings.push(
      `Ignored out-of-range #seq reference(s) ${formatted} (board head is #${existingHead})`,
    );
  }

  let resolvesFailSeqs: number[] | undefined;
  if (input.resolvesFailSeqs && input.resolvesFailSeqs.length > 0) {
    const postBySeq = new Map<number, SwarmBoardMessage>();
    for (const p of input.existingPosts) {
      postBySeq.set(p.seq, p);
    }
    const deduped = new Set<number>();
    for (const seq of input.resolvesFailSeqs) {
      if (!Number.isSafeInteger(seq) || seq < 1 || seq > existingHead) {
        throw new Error(
          `Invalid resolves_fail_seqs entry #${String(seq)}: must be within 1..${existingHead}.`,
        );
      }
      const target = postBySeq.get(seq);
      if (!target || target.messageType !== 'fail') {
        throw new Error(
          `Cannot resolve #${seq}: target post is not a FAIL post.`,
        );
      }
      deduped.add(seq);
    }
    resolvesFailSeqs = [...deduped].sort((a, b) => a - b);
  }

  return {
    ...(messageType ? { messageType } : {}),
    ...(scope ? { scope } : {}),
    ...(basis ? { basis } : {}),
    ...(resolvesFailSeqs ? { resolvesFailSeqs } : {}),
    groundedRefs,
    warnings,
  };
}

export function computeOpenFails(
  posts: readonly SwarmBoardMessage[],
): SwarmOpenFailEntry[] {
  const resolved = new Set<number>();
  for (const post of posts) {
    for (const seq of post.resolvesFailSeqs ?? []) {
      resolved.add(seq);
    }
  }
  const open: SwarmOpenFailEntry[] = [];
  for (const post of posts) {
    if (post.messageType !== 'fail') continue;
    if (resolved.has(post.seq)) continue;
    open.push({
      seq: post.seq,
      agent: post.agent,
      ...(post.scope ? { scope: post.scope } : {}),
      ...(post.basis ? { basis: post.basis } : {}),
      text: post.text,
    });
  }
  return open;
}

export function formatOpenFailsLine(
  openFails: readonly SwarmOpenFailEntry[],
): string {
  if (openFails.length === 0) return 'Open FAILs: none';
  const items = openFails.map((f) => {
    const scopePart = f.scope ? `${f.scope}: ` : '';
    const snippet = f.text.replace(/\s+/g, ' ').trim().slice(0, 80);
    return `#${f.seq} (${scopePart}${snippet})`;
  });
  return `Open FAILs (${openFails.length}): ${items.join('; ')}`;
}

export function isHighPriorityBoardPost(
  post: SwarmBoardMessage,
  member: SwarmMemberRecord,
): boolean {
  if (post.agent === member.name) return false;
  if (post.messageType === 'fail') {
    return (
      post.all ||
      post.mentions.includes(member.name) ||
      member.mentionsOnly === false
    );
  }
  return post.mentions.includes(member.name);
}

export function buildMidTurnBoardSteerText(
  memberName: string,
  urgentPosts: readonly SwarmBoardMessage[],
): string {
  const formatted = urgentPosts
    .map((p) => {
      const badge =
        p.messageType && p.messageType !== 'post'
          ? ` [${p.messageType.toUpperCase()}]`
          : '';
      const scope = p.scope ? ` (scope: ${p.scope})` : '';
      const basis = p.basis ? `\nBasis: ${p.basis}` : '';
      return `#${p.seq}${badge}${scope} @${p.agent}:\n${p.text}${basis}`;
    })
    .join('\n\n');
  return [
    `[Swarm Mid-Turn Steer for @${memberName}]`,
    'High-priority board message(s) arrived while you are working:',
    '',
    formatted,
    '',
    'Adjust immediately if this invalidates your current work or blocks your approach.',
  ].join('\n');
}

export function buildMidTurnDirectSteerText(
  memberName: string,
  dm: SwarmDirectMessageRecord,
): string {
  return [
    `[Swarm Urgent Direct Message #${dm.seq} for @${memberName} from @${dm.from}]`,
    dm.text,
    `(Reply via send_direct_message(to: "${dm.from}") or post_message if action is needed.)`,
  ].join('\n');
}

export function formatPlanReadSummary(plan: SwarmPlanDocument | null): string {
  if (!plan) return 'No Swarm plan has been published yet.';
  const lines: string[] = [
    `Swarm Plan (rev ${plan.revision})`,
    `Goal: ${plan.goal || '(unset)'}`,
  ];
  if (plan.goalSummary) {
    lines.push(`Summary: ${plan.goalSummary}`);
  }
  const items = Object.values(plan.workItems);
  if (items.length === 0) {
    lines.push('Work items: none');
    return lines.join('\n');
  }

  const assignedInThreads = new Set<string>();
  if (plan.threads.length > 0) {
    lines.push('Threads:');
    for (const thread of plan.threads) {
      lines.push(`- [${thread.id}] ${thread.title}`);
      for (const itemId of thread.workItemIds) {
        const item = plan.workItems[itemId];
        if (!item) continue;
        assignedInThreads.add(itemId);
        lines.push(`  - ${formatWorkItemLine(item)}`);
      }
    }
  }

  const ungrouped = items.filter((item) => !assignedInThreads.has(item.id));
  if (ungrouped.length > 0) {
    lines.push(plan.threads.length > 0 ? 'Other work items:' : 'Work items:');
    for (const item of ungrouped) {
      lines.push(`- ${formatWorkItemLine(item)}`);
    }
  }
  return lines.join('\n');
}

function formatWorkItemLine(item: SwarmWorkItem): string {
  const owners =
    item.owners.length > 0
      ? item.owners.map((o) => `@${o}`).join(', ')
      : 'unassigned';
  const extras: string[] = [item.status, `owners=${owners}`];
  if (item.submissionState !== 'not_submitted') {
    extras.push(`sub=${item.submissionState}`);
  }
  if (item.verificationState !== 'unverified') {
    extras.push(`verify=${item.verificationState}`);
  }
  if (item.blockedReason) {
    extras.push(`blocked="${item.blockedReason}"`);
  }
  return `${item.id}: ${item.title} [${extras.join(', ')}]`;
}

export function buildStallWatchdogPrompt(
  memberName: string,
  promptDeltas: Readonly<Record<string, number>>,
  unfinishedItems: readonly SwarmWorkItem[],
): string {
  const deltaEntries = Object.entries(promptDeltas)
    .map(([name, delta]) => `@${name}=+${delta}`)
    .join(', ');
  const itemLines = unfinishedItems
    .slice(0, 12)
    .map((item) => `- ${formatWorkItemLine(item)}`);
  const remainingNote =
    unfinishedItems.length > 12
      ? [`- ... and ${unfinishedItems.length - 12} more unfinished item(s)`]
      : [];

  return [
    `[Swarm Stall Watchdog for @${memberName}]`,
    'All Swarm workers are idle/stopped and unfinished plan work items remain.',
    ...(deltaEntries
      ? [`Prompt deltas since last watchdog check: ${deltaEntries}`]
      : []),
    ...(itemLines.length > 0
      ? ['Unfinished work items:', ...itemLines, ...remainingNote]
      : []),
    'Check `swarm(action: "status")` and `read_board`, then either nudge a peer, update `swarm_plan`, or wrap up.',
  ].join('\n');
}
