/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useComputeNodesMessages } from './compute-nodes-messages';

export function WorkerRegistrationSteps({ step }: { step: 1 | 2 | 3 }) {
  const copy = useComputeNodesMessages();
  return (
    <ol className="grid grid-cols-3 gap-2 text-xs">
      {copy.registrationSteps.map((label, index) => (
        <li
          key={label}
          aria-current={step === index + 1 ? 'step' : undefined}
          className={`border-t-2 pt-1.5 ${step === index + 1 ? 'border-primary font-semibold text-foreground' : 'border-border text-muted-foreground'}`}
        >
          {index + 1}. {label}
        </li>
      ))}
    </ol>
  );
}
