/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelInputSource } from '@qwen-code/channel-base';
import { testBotMention } from './mention.js';

type GithubAuthor = { login?: string; type?: string } | null | undefined;

export function isMachineAuthor(user: GithubAuthor): boolean {
  return user?.type === 'Bot' || user?.login?.endsWith('[bot]') === true;
}

export function isConfiguredCiBotAuthor(
  login: string,
  trustedCiBotLogin: string | undefined,
): boolean {
  return (
    typeof trustedCiBotLogin === 'string' &&
    !!trustedCiBotLogin &&
    login.toLowerCase() === trustedCiBotLogin.toLowerCase()
  );
}

export function githubInputSource(
  user: GithubAuthor,
  explicitMention: boolean,
  trustedCiBotLogin: string | undefined,
): ChannelInputSource {
  if (
    !user?.login ||
    isMachineAuthor(user) ||
    isConfiguredCiBotAuthor(user.login, trustedCiBotLogin)
  ) {
    return 'automated';
  }
  return explicitMention ? 'human-mention' : 'human';
}

export function githubBatchInputSource(
  comments: ReadonlyArray<{ comment: { user?: GithubAuthor; body?: string } }>,
  botUsername: string | null,
  trustedCiBotLogin: string | undefined,
): ChannelInputSource {
  const sources = comments.map(({ comment }) =>
    githubInputSource(
      comment.user,
      !!botUsername && testBotMention(comment.body ?? '', botUsername),
      trustedCiBotLogin,
    ),
  );
  if (sources.includes('human-mention')) return 'human-mention';
  return sources.includes('human') ? 'human' : 'automated';
}
