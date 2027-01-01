/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { routingMessages } from './inbox-case-routing-messages';

export function InboxCaseRouting({
  routing,
}: {
  routing: DaemonInboxCase['modelRouting'];
}) {
  const { language } = useI18n();
  if (!routing) return null;
  const label = routingMessages(language);
  const {
    outcome,
    poolId,
    modelServiceId,
    reasoningEffort,
    fallbackReason,
    pauseReason,
    pauseCause,
    skipped,
  } = routing;
  return (
    <details className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      <summary className="cursor-pointer py-1 font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring">
        {label(outcome)}
      </summary>
      {poolId && (
        <div>
          {label('pool')}: <bdi>{poolId}</bdi>
        </div>
      )}
      {modelServiceId && (
        <div>
          {label('model')}: <bdi>{modelServiceId}</bdi>
        </div>
      )}
      {reasoningEffort && (
        <div>
          {label('effort')}: <bdi>{reasoningEffort}</bdi>
        </div>
      )}
      {fallbackReason && (
        <div>
          {label('fallback')}: {label(fallbackReason)}
        </div>
      )}
      {(pauseReason || pauseCause) && (
        <div>
          {label('pause')}: {pauseReason && label(pauseReason)}
          {pauseReason && pauseCause && ' — '}
          {pauseCause && label(pauseCause)}
        </div>
      )}
      {skipped && skipped.length > 0 && (
        <div>
          {label('skipped')}
          <ul className="list-disc ps-4">
            {skipped.map((candidate, index) => (
              <li key={index}>
                <bdi>{candidate.modelServiceId}</bdi>
                {candidate.reasoningEffort && (
                  <>
                    {' '}
                    ({label('effort')}: <bdi>{candidate.reasoningEffort}</bdi>)
                  </>
                )}
                {' — '}
                {label(candidate.reason)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </details>
  );
}
