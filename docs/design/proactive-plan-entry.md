# Proactive Plan entry for ambiguous changes

[English](proactive-plan-entry.md) | [简体中文](proactive-plan-entry.zh-CN.md)

## Problem

The core prompt and the entry tool require an explicit request in every mode.
During a migration, the agent can end up asking about each dependency and
editing in between, even when the user needs to review the whole cutover.

## Decision

In `default`, `auto-edit` and `auto`, guide the model to use Plan before
making changes when unresolved scope or competing approaches could cause
substantial rework. Reassess if repeated questions reveal such a decision
mid-task. Ask directly about an isolated detail. Keep research, requests for
a written plan alone and work with a clear approach in the current mode.
Respect a declined or manually exited Plan. In `yolo`, require an explicit
request or confirmation to enter Plan.

Align the core prompt, Proactive output style and Plan tool descriptions.
Use the existing runtime permission snapshot and available tools. A question
count would also capture unrelated questions and required approvals.
The model decides when to call the tool, so the main risk is an unnecessary
pause. Approval resumes the selected execution permission, which defaults
to the mode saved on entry.

## Verification

Check the instructions sent to the model and exercise entry and approval
from all four modes. Unsolicited YOLO entry must stay in YOLO. Check that
the Proactive style still favors immediate action on routine work and that
the approval step covers configuration changes as well as code.
