/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelInputSource } from '@qwen-code/channel-base';
import { testBotMention } from './mention.js';
import type { GithubNoticeInput } from './pr-ci-failure.js';

type GithubAuthor = { login?: string; type?: string } | null | undefined;

export function isMachineAuthor(user: GithubAuthor): boolean {
  return user?.type === 'Bot' || user?.login?.endsWith('[bot]') === true;
}

export function githubInputSource(
  user: GithubAuthor,
  explicitMention: boolean,
): ChannelInputSource {
  if (!user?.login || isMachineAuthor(user)) return 'automated';
  return explicitMention ? 'human-mention' : 'human';
}

export function githubBatchInputSource(
  comments: ReadonlyArray<{ comment: { user?: GithubAuthor; body?: string } }>,
  botUsername: string | null,
  identifyNotice: (event: GithubNoticeInput, body: string) => void,
): ChannelInputSource {
  const sources = comments.map(({ comment }) => {
    const body = comment.body ?? '';
    const isExplicitMention =
      !!botUsername && testBotMention(body, botUsername);
    const event: GithubNoticeInput = {
      senderId: (comment.user?.login ?? 'unknown').toLowerCase(),
      isExplicitMention,
      inputSource: githubInputSource(comment.user, isExplicitMention),
    };
    identifyNotice(event, body);
    return event.inputSource;
  });
  if (sources.includes('human-mention')) return 'human-mention';
  return sources.includes('human') ? 'human' : 'automated';
}
