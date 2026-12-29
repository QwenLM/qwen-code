# Managed sidebar attention (D1)

[English](managed-sidebar-attention.md) | [简体中文](managed-sidebar-attention.zh-CN.md)

## Problem and scope

A running dot cannot tell users which other root session needs a decision or an answer. Consume the [D0 list snapshot](managed-session-attention.md) only in Managed navigation. No backend, generated contract, Legacy, overview, runtime or request changes.

## Design

Carry independent optional booleans `pendingApproval` and `pendingQuestion` through `java-managed-agent-provider.ts` into `ManagedAgentSessionSummary`. Only `true` contributes text. `false` clears that reason; omission is unknown, so neither inherit an earlier badge nor claim there is nothing pending. The snapshot grants no permission and can lag until list refresh.

`ManagedSessionsPage.tsx` and `managed-sidebar-bridge.ts` use the incoming list flags even if `updatedAt` has not advanced. Selected and background detail refreshes lack that projection; retain it only for the same session and workspace. Reapplying identical detail must leave the list reference stable to avoid a render loop.

`ManagedSessionNavigationRow` derives localized text from the current unselected row, not a session ID cache. Keep the host's identity-specific `productScope` remount and workspace list boundaries. Preserve the running indicator, title, phase and actions. Include both reasons in the button's natural accessible name without requiring hover. The selected session keeps its live controls. When host navigation is inactive, every row shows its list attention, including the previously selected session; reactivating hides it only on the selected row.

## Acceptance

Test both reasons together and separately, clearing and missing fields, selection and reuse across scopes, and toggling navigation active/inactive while the selected ID is unchanged. Compare isolated desktop and narrow browser captures in light and dark, check accessible names and no extra per-session reads. Run build, typecheck and the daemon-free managed-host gate. No open questions.
