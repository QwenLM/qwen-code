# D51: Cold LOCAL Clone ownership

[English](managed-git-d51-ownership.md) | [简体中文](managed-git-d51-ownership.zh-CN.md)

## Gap and scope

[D48](managed-git-d48-wiring.md) can close ownership even before subscription succeeds. Neither close, elapsed time nor process disappearance proves quiescence. D51 supplies only internal SQL consumption and inventory encoding, not a RestartFence, Bean, public API or channel. Clone stays off.

## Storage and decision

V22 retains Batch 4 text narrowing (#23351), V23 session import (#22497), V25 disabled Skills (#23401) and V26 direct model selection (#23385) (main skipped V24 entirely). Non-compatible V27 and ManagedSchemaContract add one fixed gate (domain 1) per dedicated authoritative catalog and append-only claims; V27 (renumbered from our unreleased V24/V26 drafts) stays above every shipped migration so Flyway never sees an out-of-order migration. Older writers must not ignore the gate. Migration seeds generation 0 with no approval. Never recreate a missing gate. Changing tenant, actor, boot, host, policy or disk does not change the lock.

CloneOwnership locks the gate in a standalone managed transaction (explicit READ COMMITTED, 30-second timeout, rejecting ambient transactions), checks the history maximum and exact one-shot approval, inserts a strictly higher positive generation and unique instance (1–256 UTF-8 bytes, nonblank), advances the gate and clears approval together. A CHECK constraint pins `domain_id` to 1; `CloneInventoryDigest` rejects null or invalid tuples with `IllegalArgumentException`. Success is visible only after commit. Any uncertainty including a lost reply denies ownership; never resume or release a consumed claim.

## D52 boundary

Only after independent offline provisioning or complete reconciliation may D52, under the same gate lock, compare the expected predecessor with history and set the empty `approved_digest` to `CloneOwnership.approval(previousGeneration, generation, instanceId, CloneInventoryDigest.of(inventory))` for exactly one verified successor. The config adapter passes the verified tuple to persistence; `consume(generation, instanceId, digest)` must return true before proceeding. False or exception denies. Use ManagedSchemaKeys.key over the version tag then every Binding and Expected field in declaration order (canonical Linux paths, decimal integers, UUID text). A digest binds identity, not authenticity. No production code here sets approval. Keep old writers frozen through consumption; no online handover. D52 owns transaction drain, job and disk checks, continuous loss notification and adapting to D48. Any D52 reconcile run inside the consume transaction shares its 30-second timeout budget and should size an explicit budget if larger batches are drained. External authority must enforce one physical mapping, prevent rollback and protect history; SQL cannot detect a restored catalog alone.

## Acceptance and open work

Check fresh catalogs, V23 → V27 and V26 → V27 upgrades retaining session import, disabled Skills and direct model selection, V21 refusal of V22, V22 refusal of V23 and older catalogs (V23/V25/V26) refusal of V27, concurrent connections, restart after commit, stale generations, A→B→A, inventory substitution and absent approval on H2 and MySQL 8.4. Only one consumer may win. Real process loss, database drain and independent evidence remain unverified integration requirements.
