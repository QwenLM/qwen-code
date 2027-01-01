/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertManagedSessionChildRunKindEnabled,
  assertManagedSessionDomainEnabled,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';

// H3: background admissions exist only while the child_run domain's shell
// kind is enabled for commits; otherwise the turn keeps its foreground
// refusals. The domain itself never joins the plain enabled list — its
// admission is per kind — so this reads the kind gate (#13856).
export function childRunAdmissionsEnabled(): boolean {
  try {
    assertManagedSessionChildRunKindEnabled('shell');
    return true;
  } catch {
    return false;
  }
}

// H3: Monitor admissions exist only while the monitor_run domain is
// enabled for commits; otherwise the turn keeps its monitor refusals.
export function monitorRunAdmissionsEnabled(): boolean {
  try {
    assertManagedSessionDomainEnabled('monitor_run');
    return true;
  } catch {
    return false;
  }
}

// H4b: child-agent admissions exist only while the child_run domain's
// child_agent kind is enabled for commits; H3's shell keeps its own gate,
// so this never reads the plain domain list.
export function childAgentAdmissionsEnabled(): boolean {
  try {
    assertManagedSessionChildRunKindEnabled('child_agent');
    return true;
  } catch {
    return false;
  }
}

// H4d-b: session message admissions exist only while the session_message
// domain is enabled for commits.
export function sessionMessageAdmissionsEnabled(): boolean {
  try {
    assertManagedSessionDomainEnabled('session_message');
    return true;
  } catch {
    return false;
  }
}

// #13803 (K1/K4): workflow-child admissions exist only while the
// child_run domain's workflow kind is enabled for commits — its own
// reader beside the child agent's, so the two kinds' enablement stays
// decoupled in code even while the gate lists both.
export function childWorkflowAdmissionsEnabled(): boolean {
  try {
    assertManagedSessionChildRunKindEnabled('workflow');
    return true;
  } catch {
    return false;
  }
}

// H4e-b3: the member board tools exist only while the session_command
// domain is enabled for commits.
export function sessionCommandAdmissionsEnabled(): boolean {
  try {
    assertManagedSessionDomainEnabled('session_command');
    return true;
  } catch {
    return false;
  }
}

export function teamPlanAdmissionsEnabled(): boolean {
  try {
    assertManagedSessionDomainEnabled('team_plan');
    return true;
  } catch {
    return false;
  }
}

// H4e-b1: the team tools, and the agent tool's `name`, exist only while
// both lead-side team domains are enabled for commits.
export function teamAdmissionsEnabled(): boolean {
  try {
    assertManagedSessionDomainEnabled('team_state');
    assertManagedSessionDomainEnabled('team_task');
    return true;
  } catch {
    return false;
  }
}
