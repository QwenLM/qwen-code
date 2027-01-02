import type { ComponentProps, ReactNode } from 'react';
import { GoalStatusStrip, type GoalStatusStripProps } from './GoalStatusStrip';
import { hasVisibleGoal } from '../utils/goalGate';
import { QueuedPromptDisplay } from './QueuedPromptDisplay';
import {
  ComposerCompressionStrip,
  type ComposerCompressionStripProps,
} from './composer/ComposerCompressionStrip';
import styles from './ComposerStatusStack.module.css';

export interface ComposerStatusStackProps {
  queued: ComponentProps<typeof QueuedPromptDisplay>;
  goal?: GoalStatusStripProps;
  prPrecompress?: ReactNode;
  compression?: ComposerCompressionStripProps;
}

// The host decides whether to mount the stack (queue non-empty, a live goal,
// PR pre-compression status, or compression controls present). The goal gate
// reads the strip's own `hasVisibleGoal` so `data-has-goal` cannot claim a
// goal the strip hides.
export function ComposerStatusStack({
  queued,
  goal,
  prPrecompress,
  compression,
}: ComposerStatusStackProps) {
  const hasQueued =
    queued.prompts.length > 0 ||
    (queued.shellCommands?.length ?? 0) > 0 ||
    Boolean(queued.banner) ||
    Boolean(queued.error);
  const hasGoal = hasVisibleGoal(goal?.snapshot.goal);
  const hasPrPrecompress = Boolean(prPrecompress);
  return (
    <div
      className={styles.root}
      data-testid="composer-status-stack"
      data-has-queued={hasQueued ? 'true' : undefined}
      data-has-goal={hasGoal ? 'true' : undefined}
      data-has-pr-precompress={hasPrPrecompress ? 'true' : undefined}
    >
      <QueuedPromptDisplay {...queued} />
      {hasGoal && goal && <GoalStatusStrip {...goal} />}
      {prPrecompress}
      {compression && <ComposerCompressionStrip {...compression} />}
    </div>
  );
}
