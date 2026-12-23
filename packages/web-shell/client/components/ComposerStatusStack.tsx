import type { ComponentProps } from 'react';
import { GoalStatusStrip, type GoalStatusStripProps } from './GoalStatusStrip';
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
// compression controls present); the goal strip renders only while the snapshot
// still carries a goal. Keeping these gates here would duplicate the host's
// mount condition.
export function ComposerStatusStack({
  queued,
  goal,
  compression,
}: ComposerStatusStackProps) {
  const hasQueued =
    queued.prompts.length > 0 || (queued.shellCommands?.length ?? 0) > 0;
  const hasGoal = Boolean(goal?.snapshot.goal);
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
