import type { ComponentProps } from 'react';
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
  compression?: ComposerCompressionStripProps;
}

// The host decides whether to mount the stack (queue non-empty, a live goal, or
// compression controls present). The goal gate reads the strip's own
// `hasVisibleGoal` so `data-has-goal` cannot claim a goal the strip hides.
export function ComposerStatusStack({
  queued,
  goal,
  compression,
}: ComposerStatusStackProps) {
  const hasQueued =
    queued.prompts.length > 0 || (queued.shellCommands?.length ?? 0) > 0;
  const hasGoal = hasVisibleGoal(goal?.snapshot.goal);
  return (
    <div
      className={styles.root}
      data-testid="composer-status-stack"
      data-has-queued={hasQueued ? 'true' : undefined}
      data-has-goal={hasGoal ? 'true' : undefined}
    >
      <QueuedPromptDisplay {...queued} />
      {hasGoal && goal && <GoalStatusStrip {...goal} />}
      {compression && <ComposerCompressionStrip {...compression} />}
    </div>
  );
}
