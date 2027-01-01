# Managed workspace sidebar ordering

[English](2026-12-31-managed-workspace-order.md) | [简体中文](2026-12-31-managed-workspace-order.zh-CN.md)

## Problem and scope

The original sidebar filled label-sorted local slots with daemon-ranked directories. Managed groups lacked drag and menu actions. Support arbitrary interleaving in hybrid mode and managed reordering in standalone mode. Do not change discovery pagination, the default workspace or session selection.

## Ownership

- `WorkspaceOrderController` exposes POST `/api/agent/web-shell/v1/workspaces/order/query` and `/set` with `workspaceIds`, advertised by `capabilities.workspaceOrder`. `ManagedWorkspaceOrderStore` stores a tenant/actor preference in V31 `ma_actor_workspace_order`, deduplicates and filters unreadable or removed IDs on write and rechecks visibility on read, accepting up to 1000 IDs of at most 128 characters each. Missing actors receive 401. Concurrent saves keep last-write-wins semantics and return 200; 409 is reserved for a concurrent removal that leaves nothing to update. Reload retrieves the order, not live synchronization. Only older servers use provider-scoped browser fallback. An empty server list resets ranks. Reading only filters unreadable IDs (revoked grants or removed workspaces); the next save drops them, so a restore after an unsaved removal keeps its old rank.
- Local directories stay with the daemon. `use-mixed-workspace-order.ts` stores only repeated `local` / `managed` tags under a browser key scoped to daemon and provider. Never forward local paths to Java. No migration of experimental identity lists.
- `MixedWorkspaceList.tsx` and `SessionSortMenu.tsx` use the same projection: default label slots, then saved slots filled from each independently ranked source. Skip excess slots, append remaining rows, and do not rewrite storage on discovery. When reordering, preserve the saved indices of managed IDs on unloaded pages. The local list is complete, so send only current project paths to the daemon. Local projects can still be reordered when the provider has no workspace binding.

## Interaction and acceptance

`ManagedWorkspaceNavigation` handles drops inside the React portal. Drag and Move up/down move one row; compare visible subsequences before and after. A layout-only move sends no writes. Otherwise persist only the changed source and commit the layout on success. If the write fails or is canceled, preserve the previous layout and restore the previous order without compensating writes. A failed source read must not block the other source. Disable reordering during search and filtering.

Verify both drop directions, touch actions, reload, account isolation, pagination, empty ranks, local reordering without workspace binding and after removal, and failed or canceled writes. Test Java contract, ACL and migration separately. Cross-device layout and concurrent edit merging are out of scope. No open decisions.
