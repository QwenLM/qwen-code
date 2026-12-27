# Team approvals for sensitive changes

[English](2026-12-13-review-teams.md) | [简体中文](2026-12-13-review-teams.zh-CN.md)

## Trust and rollout

The required `Approval gate` currently accepts a writer after author and bot
exclusions. A machine account can have a human-looking login. Maintainers must
first curate two human-only organization teams, including any nested teams.
Keep service accounts out of both. Neither the PR branch nor its author can
supply the policy or the team rosters. The trusted workflow checks out the
default branch, reads repository variables, and uses the existing `CI_BOT_PAT`
only for read access to collaborator permissions and team members. The workflow
token still reads pull requests and posts commit statuses.

Leave `APPROVAL_GATE_TEAMS` unset to retain the current gate. Before enabling it,
verify that the token can list active members of both teams in the repository
owner's organization. Membership may require organization Members read access.
Set this repository variable to a JSON object with two distinct team slugs,
`{"reviewers":"<reviewer-team>","maintainers":"<maintainer-team>"}`, replacing
both placeholders. Review the membership with the maintainers first. No team is
inferred from a login, repository role or PR-supplied data.

## Policy and failures

A current writer on either team can approve ordinary changes. Only a writer on
the maintainer team can approve a PR with any of these conditions:

- Either side of a rename, addition, deletion or edit touches
  `.github/workflows/` (including releases and security checks), `.github/scripts/`,
  `.github/actions/`, `.github/CODEOWNERS` or `packages/core/src/`.
- More than 500 production lines changed, counting additions and deletions.
  Exclude documentation, tests, generated files and schemas. For a rename,
  count the change if either path is production. Unknown counts escalate.
- An unresolved review thread starts with a Critical from the configured bot,
  even on an outdated line. Check the visible `**[Critical]**` prefix or the
  trailing `<!-- qwen-review critical -->` marker when attribution is off.
  Contributor quotes cannot escalate a PR. The bot is `REVIEW_BOT_LOGIN`,
  defaulting to `qwen-code-review-bot`.
- The bot's latest submitted review ledger on the current head lists a
  body-only Critical. This covers findings moved into the body after a
  GitHub 422 or recorded without a path (`(unknown)`). A literal file with
  either placeholder name carries `k: 1` and uses thread resolution.
  Dismissing a review does not erase its ledger. When the current head has
  no ledger, check earlier revisions with the same diff for both fresh
  and preserved approvals. If an earlier Critical cannot be compared,
  require a maintainer.
  A new ledger on the current head can clear these findings. An incomplete or
  unreadable ledger requires a maintainer, including a finding record missing
  its severity or path. Plain review prose is never a signal.

Both tiers require one approval. Existing author, bot, dismissal, write-access,
signal-workflow, file-list completeness and no-op sync checks still apply.
Recheck eligibility separately for every open PR sharing the commit. The gate
posts pending before reading policy data. Invalid configuration, unreadable
teams and incomplete review evidence cannot grant approval. Merge groups keep
the existing PR-stage prerequisite.

With the policy enabled, even a comment-only submission by the configured
bot triggers a fresh check. Scheduled reconciliation covers held fork signals.
The unprivileged signal only identifies the PR. Editing the signal workflow
itself still requires an admin merge.

Changes to a team, configuration or thread resolution alone do not emit a
review signal. Re-evaluate affected open PRs using the existing `Approval gate`
dispatch on the default branch after these changes. To roll back, remove the
variable and re-evaluate open PRs. No permission or ruleset change is part of
this rollout.

## Audit and acceptance

Run this read-only audit privately. The first command summarizes direct
collaborators who can push. The second identifies the merge actors in a sample
of recently updated merged PRs. Check direct and inherited grants separately.
Review service duties and release access with the owners before considering
any role change. A missing merge in a short sample does not establish that
write access is unnecessary.

```bash
gh api 'repos/QwenLM/qwen-code/collaborators?affiliation=direct&per_page=100' --paginate --slurp |
  jq 'add | map(select(.permissions.push)) | group_by(.role_name) | map({role: .[0].role_name, count: length})'
gh api graphql -f query='query { repository(owner:"QwenLM",name:"qwen-code") { pullRequests(states:MERGED,first:100,orderBy:{field:UPDATED_AT,direction:DESC}) { nodes { mergedBy { login } } } } }' \
  --jq '[.data.repository.pullRequests.nodes[].mergedBy.login | select(. != null)] | unique'
```

Before rollout, use the gate fixtures to check the 500/501 boundary, renamed
sensitive paths, unresolved and resolved bot findings, preserved approvals,
team omissions and lookup failures. During rollout, dispatch on low-risk and
sensitive examples and confirm that one ordinary team approval passes only
the former. Confirm both pass with a maintainer approval.
