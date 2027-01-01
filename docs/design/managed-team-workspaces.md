# Local team connections and workspace grants

[English](managed-team-workspaces.md) | [简体中文](managed-team-workspaces.zh-CN.md)

## Scope

Extend [team accounts](managed-team-accounts.md) on loopback only. Restore browser ACP and terminal upgrades for the authenticated administrator without making a Java ticket a replacement for the team session. No member command execution, private session sharing or network deployment.

## Decisions

Bind browser tickets to the issuing administrator session at the gateway. Require both checks and close connections on session invalidation. Keep personal mode unchanged.

Use the existing Java workspace access table for both reads and writes. Only the original administrator acting as workspace OWNER may assign READER or OPERATOR to a local member, or remove that grant. Keep OWNER immutable. The launcher explicitly enables the management endpoint only for teams. The gateway checks the target against the local directory, signs with the caller identity, and never exposes internal management endpoints through the generic proxy.

Members can query their authorized workspaces, not the administrator's workspace list. READER covers discovery, not file contents. OPERATOR can create an empty session in an explicitly named workspace. The server constructs a narrow create command rather than forwarding arbitrary inputs. Execution, session history and raw gateway access stay closed for members.

Disabled members can only have existing grants revoked. New team workspace sessions are private to the creator, even from the administrator. Within a signed-in workspace panel, retry an uncertain creation with the same key for that workspace. Clear the key on success or explicit rejection.

Workspace requests use the same default fetch mode as sign-in so WebKit retains the request origin under `no-referrer`. For empty sessions the gateway reads the selected workspace's default directory as the caller. Clients cannot choose a directory.

Revocation alone keeps private sessions intact. When the owner removes a workspace, the same transaction closes only untouched private sessions of revoked members. If any session still has an access grant, conversation history or ongoing work that blocks removal, the transaction rolls back.

Resource inventory and idle runtime release use the team administrator ID supplied by the launcher. Member sessions remain private. Personal mode continues to use `local-user`.

## Acceptance

Check startup and existing account regression, authenticated browser connections and revocation, independent accounts, reader/operator changes and removal, persistence, denied cross-workspace selection and personal-mode compatibility. Validate Java changes against H2 and MySQL 8.4 and inspect desktop and narrow views.

Check WebKit discovery after login, creation and retries in a subdirectory, removal and restoration after revocation, nonempty sessions blocking removal, and inventory and idle release for the administrator’s own private sessions only.
