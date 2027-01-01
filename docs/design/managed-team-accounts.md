# Local team accounts (S2–S3)

[English](managed-team-accounts.md) | [简体中文](managed-team-accounts.zh-CN.md)

## Scope

[S1](managed-local-team.md) uses a single administrator token. Keep its loopback and managed-only restrictions. Add local password login and a member directory, not workspace permissions or execution isolation. Never publish this preview through a proxy.

## Decisions

The launcher owns the locked private directory. Store salted scrypt verifiers with the S1 identities, not in browser storage or the public DTO. Only the operator with the original bearer can initialize the administrator password once. Thereafter use expiring, random in-memory bearer sessions; restart requires login. Revoke sessions on password change, reset or disable. No registration or promotion.

The Node gateway owns same-origin `/team/auth/{status,setup,login,logout,me,password}` and administrator-only `/team/users` routes. Only an authenticated administrator can enter the existing Managed gateway. Members can manage their own account only until S4. A server-injected HTML marker selects the team login flow before the normal standalone token flow. Personal and hosted entry points stay unchanged.

After administrator setup, run `qwen daemon restart` without `--token`. Team restart omits inherited `QWEN_SERVER_TOKEN` from both child commands. The setup token is not an administrator session. Before stopping, verify the recorded loopback process, original private team state and administrator password verifier, and confirm `needsSetup: false` at `/team/auth/status` without credentials. The replacement must also report completed setup before it is ready. If setup is incomplete, finish it first. For missing or inconsistent records, check the original directory and restart manually with the original `qwen serve --managed --team` arguments. Non-team token checks are unchanged.

## Preview limits

Use `qwen serve --managed --team --open-with-auth` on a private machine for setup. This option passes the initial token to the browser launcher. Later, sign in as `admin` or a member. Refresh requires a new login; server sessions expire after 12 hours. Team mode supports loopback HTTP only: TLS flags and `--allow-origin` are rejected. The browser ACP and terminal WebSockets carry only a Java ticket, so team mode rejects them until they can also prove the current team session. Fixed-token health and status clients cannot access the team gateway.

## Acceptance

Test two independent browsers, setup, creation, login, logout, password updates, disabled users, revocation and restart. Verify member requests never fall back to the administrator, the initial token is not accepted as a session, and personal mode still works. Check keyboard and narrow layouts. Workspace grants and long-lived execution isolation remain separate work.
