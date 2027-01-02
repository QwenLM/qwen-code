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

Revocation alone keeps private sessions intact. When the owner removes a workspace, the same transaction may close revoked members' idle private sessions, preserving their history. The preview and removal both check the session journal for unfinished work and reject sessions with an armed wake, live harness placement or claim, pending harness request, or staged runtime delivery. A terminal Turn and an expired writer lease alone cannot prove that the input has settled. Removal rechecks under lock and rolls back if any active session is shared, its creator still has access, or work remains unsettled.

Resource inventory and idle runtime release use the team administrator ID supplied by the launcher. Member sessions remain private. Personal mode continues to use `local-user`.

## Acceptance

Check startup and existing account regression, authenticated browser connections and revocation, independent accounts, reader/operator changes and removal, persistence, denied cross-workspace selection and personal-mode compatibility. Validate Java changes against H2 and MySQL 8.4 and inspect desktop and narrow views.

Check WebKit discovery after login, creation and retries in a subdirectory, and removal and restoration after revocation. Verify that settled history survives removal, that unsettled input blocks removal without recording a close, and that only the administrator’s own private sessions appear in inventory and qualify for idle release. Saving a role must preserve focus if the administrator has moved to another field.
