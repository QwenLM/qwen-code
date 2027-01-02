# S5.2: Single delivery retry effects

[English](managed-delivery-retry-s5-2.md) | [简体中文](managed-delivery-retry-s5-2.zh-CN.md)

## Scope

Extend `ManagedStatusApiTest.channelDeliveryRetryEnforcesRbacOwnerOnlyAndIdempotency` without changing requests or product behavior. HTTP responses alone cannot establish whether a retry was queued. Reuse MockMvc, H2 and the store spy: a unique key can hide repeated enqueue calls. This does not test MySQL, Harness execution or external delivery.

## Acceptance

Check both fixture tenants before and after each request. The same-workspace `READER`, the other tenant, the `OPERATOR` targeting another actor’s private session and the already delivered target leave zero `planned` rows in `ma_delivery` and zero enqueue calls. The shared-session `OPERATOR` retry produces one call and one row matching tenant A, its channel, the shared session and `resentDeliveryId`. The row must be a `CHANNEL` delivery with the original `segment_id`. Replay and key conflict preserve that row identity and cumulative call count.

Neither tenant retains a receipt for any of the four rejected keys. For the delivered target, a fresh key yields `delivery_not_retryable`, while reusing the successful key yields `idempotency_conflict` (both HTTP 409).
