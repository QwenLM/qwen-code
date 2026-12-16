/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { writeStderrLine, writeStdoutLine } from '../utils/stdioHelpers.js';
import { commandMetadata } from './command-metadata.js';

export const usageCommand: CommandModule = {
  ...commandMetadata.usage,
  builder: (parser) =>
    parser
      .strict()
      .option('json', {
        type: 'boolean',
        describe: 'Print subscription usage as JSON',
        demandOption: true,
      })
      .check(
        ({ json }) =>
          json === true || 'Use qwen usage --json to query subscription usage.',
      ),
  async handler() {
    const session = new QwenSubscriptionSession();
    try {
      const usage = await session.getUsage();
      writeStdoutLine(JSON.stringify(usage));
    } catch (error) {
      const signedOut =
        !session.isSignedIn() ||
        (error instanceof SubscriptionOAuthError && error.status === 401);
      writeStderrLine(
        signedOut
          ? 'Sign in to Qwen Subscription with /auth to view usage.'
          : 'Could not load Qwen Subscription usage. Please try again.',
      );
      process.exitCode = 1;
    }
  },
};
