# S07 spike: linear-cli 4.1.0 and gh 2.95.0 against scratch workspaces

Run 2026-12-09. linear-cli **4.1.0** (the stage file was written against 4.0.0), `gh` 2.95.0. Scratch: Linear workspace `runready`, team `RUN`; GitHub repo `coding-pole/cp-harness-scratch`. All commands ran with `NO_COLOR=1`. Everything created is prefixed `cp-spike`. No credential was read or printed.

## Verdict

Both trackers can implement the S03 interface. Two gaps, both with a fallback:

| Gap | Finding | Fallback chosen (V2-D19, V2-D20) |
| --- | --- | --- |
| linear `issue create` and `milestone create` have no `--json` | Create prints `✓ Created issue RUN-2: <title>` plus the URL. A milestone prints its ID in text. | Parse the issue key with a strict pattern; read milestones back with `milestone list --json`. Every create is followed by (or preceded by) a read-by-client-ID, so a changed output format fails closed. |
| the scratch team has no `In Review` state | `issue update --state "In Review"` exits **3** ("Workflow state not found … Valid states: …"). The default Linear team ships Backlog, Todo, In Progress, Done, Canceled, Duplicate. | `status_map.in-review` is validated by `cp tracker test`. If the mapped state doesn't exist, the adapter falls back to the first state of type `started` (In Progress) and `cp tracker test` says so in plain words. |
| linear search is an index | `issue query --search` returned the new issue at once (3 of 3 probes within about a second of the create), but a search index can lag in general. | The adapter does not use search for idempotency. It uses `linear api` with a GraphQL `description: {contains: <clientId>}` filter, which is a database filter, not the search index. |

Everything else the stage file listed as "not documented" exists or is reachable: relations (`issue relation add|list|delete`), sub-issues (`issue view --json` has `children` and `parent`), workflow states (`team states <KEY> --json`), so `linear api` is needed only for the client-ID lookup.

## linear-cli

Global: `--no-input` (never prompt), `--workspace <slug>`. Exit codes: 0 ok, 1 other (including GraphQL errors), 2 usage, **3 not found**, **4 auth**, **5 unavailable / timeout / rate limited / server error (a create or update may still have taken effect)**, 130 cancelled.

Observed: unknown `--workspace` and a bad `LINEAR_API_KEY` both exit 4 (`✗ Failed to view issue: You need to authenticate to access this operation.`). `issue view RUN-999` exits 3 (`Issue not found: RUN-999`).

### Commands and their JSON

| Purpose | Command | Output |
| --- | --- | --- |
| reachability, auth | `linear --no-input team list --json` | `[ {id, key, name, ...} ]` |
| workflow states | `linear --no-input team states RUN --json` | `[ {id, name, type, position} ]`, `type` in backlog, unstarted, started, completed, canceled, duplicate |
| list projects | `linear --no-input project list --team RUN --json --limit all` | `[ {id, name, description, status{name,type}, url, teams[{key}]} ]` |
| create project | `linear --no-input project create --team RUN --name=<n> --description=<d> --json -y` | `{id, slugId, name, url}` |
| list milestones | `linear --no-input milestone list --project <id> --json` | `[ {id, name, targetDate, project{id,name}} ]` |
| create milestone | `linear --no-input milestone create --project <id> --name=<n> --description=<d> -y` | text: `✓ Created milestone <name>` + `ID: <uuid>` (no `--json`) |
| find tickets | `linear --no-input issue query --team RUN --project <id> --limit all --json` | `[ {identifier, title, url, state{name,type}, project{id,name}, projectMilestone{id,name}, labels[], updatedAt, ...} ]`, no description |
| read one | `linear --no-input issue view RUN-2 --json` | `{identifier, title, description, url, state{name,type}, project{name}, projectMilestone{name}, labels[], parent, children[], relations[], inverseRelations[{type, issue{identifier}}], attachments[{url}], comments[{body}], updatedAt}` |
| create | `linear --no-input issue create --team RUN --title=<t> --description-file - --project <id> --milestone=<name> --state=<name> -y` (body on stdin) | text: `✓ Created issue RUN-2: <title>` + URL |
| update | `linear --no-input issue update RUN-2 --title=<t> --description-file - [--state=<name>] [--milestone=<name>]` | text |
| cancel | `linear --no-input issue cancel RUN-2` | text |
| comment | `linear --no-input issue comment add RUN-2 --body-file - -y` | text |
| list comments | `linear --no-input issue comment list RUN-2 --json` | `[ {id, body, url, ...} ]` |
| link PR | `linear --no-input issue link RUN-2 <https url>` | text; the URL shows as an `attachments[]` entry (`title: coding-pole/cp-harness-scratch#1` for a PR URL) |
| blocked-by | `linear --no-input issue relation add RUN-3 blocked-by RUN-2` / `relation delete …` | text. `RUN-3`'s `inverseRelations` then holds `{type:"blocks", issue:{identifier:"RUN-2"}}`. |
| sub-issue | `linear --no-input issue create … --parent RUN-2` | sub-issue; `view --json` shows `parent` and `children[]` |
| find by client ID | `linear --no-input api 'query($c: String!){ issues(first: 20, filter:{description:{contains:$c}}) { nodes { identifier description project{id} } pageInfo{hasNextPage endCursor} } }' --variables-json '{"c":"<clientId>"}'` | `{"data":{"issues":{"nodes":[...]}}}` |

Flags with untrusted values are passed as `--flag=value` so a value that starts with `-` is never read as a flag.

### Latency of search and the idempotent create

`issue query --search cp-spike-c-2` found the issue three times in a row right after its create. The GraphQL `contains` filter found `cp-spike-c-1` at once. Neither shows lag at one-second resolution, but the adapter relies on the GraphQL filter only, and on a read-back loop (up to three tries, 1.5 s apart) after exit 5. Planning already records `published[]` (client ID → ref) after each ticket, so a retried freeze maps onto the first result even if the index were late.

## gh 2.95.0

Exit codes are coarse: 0 ok, 1 for everything else (not found, auth, network). The adapter classifies by stderr: `HTTP 401` / `gh auth login` / `Bad credentials` → auth; `Could not resolve to an` / `HTTP 404` → not found; `HTTP 5xx`, `HTTP 429`, `rate limit`, `error connecting`, `dial tcp`, `timeout` → unavailable.

| Purpose | Command | Output |
| --- | --- | --- |
| reachability | `gh api repos/<o>/<r> --jq .full_name` | text |
| milestones | `gh api "repos/<o>/<r>/milestones?state=all&per_page=100" --paginate` | `[ {number, title, description, state} ]` |
| create milestone | `gh api repos/<o>/<r>/milestones -f title=<t> -f description=<d>` | `{number, title, ...}` |
| list tickets | `gh issue list -R <o>/<r> -m <milestone title> -s all -L 500 --json number,title,state,stateReason,labels,milestone,body,updatedAt` | JSON array |
| read | `gh issue view 2 -R <o>/<r> --json number,title,body,state,stateReason,labels,milestone,url,updatedAt,comments` | JSON object, `milestone{number,title,description}` |
| create | `gh issue create -R <o>/<r> --title=<t> --body-file - --milestone=<m> --label=<l>` | the issue URL on the last stdout line |
| update | `gh issue edit 2 -R … --title=<t> --body-file - --add-label=… --remove-label=…` | URL |
| close / reopen | `gh issue close 2 -R … -r completed` (`-r "not planned"` for cancelled) / `gh issue reopen 2 -R …` | text |
| comment | `gh issue comment 2 -R … --body-file -` | comment URL |
| labels | `gh label create cp:ready -R … --force --description …` | text, idempotent |
| sub-issue attach | `gh api repos/<o>/<r>/issues/1/sub_issues -F sub_issue_id=<issue .id>` (`.id` from `gh api repos/<o>/<r>/issues/2 --jq .id`) | issue JSON |
| sub-issue list | `gh api repos/<o>/<r>/issues/1/sub_issues` | `[ {number, title} ]` |
| parent | `gh api repos/<o>/<r>/issues/2/parent` | issue JSON (404 when none) |

Find by client ID: list the release milestone's issues (`gh issue list -m …`, a direct read with no search index) and parse each body's `cp-meta` block. GitHub's issue search index is eventually consistent, so it is not used.

## Interface mapping

`<cfg>` is the profile: Linear `tracker.linear.team`, GitHub `tracker.github.repo` (default `repository.id`). Refs are `linear:RUN-2` and `github:2`.

| Method | Linear | GitHub |
| --- | --- | --- |
| `ping` | `team list --json` (and the configured team exists) | `gh api repos/<repo> --jq .full_name` |
| `listReleases` | `project list --team <team> --json --limit all`, keep projects whose description carries `<!-- cp-release:<id> -->` | milestones list, keep those whose description carries the same marker |
| `ensureRelease` | find by marker, else `project create --team <team> --name=<title> --description=<desc + marker> --json -y` | find by marker, else create milestone with `-f title -f description` |
| `ensureEpic` | `milestone list --project <id> --json`, find the name starting `E-n · `, else `milestone create --project <id> --name="E-n · <title>"` | `issue list -m <milestone> -l epic -s all`, find the title starting `E-n · `, else `issue create --label=epic --label=cp:draft --milestone=<m> --title="E-n · <title>"` |
| `listTickets` | `issue query --team <team> [--project <id>] [--milestone=<name>] --limit all --json`, status from the state name | `issue list -m <milestone> -s all -L 500 --json …`, skip issues labelled `epic` |
| `getTicket` | `issue view <key> --json`; sections and meta parsed from `description` | `issue view <n> -R <repo> --json …` |
| `createTicket` | lookup by client ID (GraphQL filter), else `issue create … --description-file -` and `issue relation add <key> blocked-by <dep>` per dependency. After exit 5, read back by client ID before any retry. | lookup by client ID in the milestone, else `issue create … --body-file -`, then attach as a sub-issue of the epic issue |
| `updateTicket` | `issue update <key> --title=… --description-file - [--milestone=…]`; dependencies kept in line as relations (added, and removed with `issue relation delete` when the harness changes them) | `issue edit <n> --title=… --body-file -` |
| `setStatus` | `issue update <key> --state=<mapped name>` (skip when equal); cancelled → `issue cancel`; missing state falls back by type | labels `cp:<status>` swapped with `issue edit --add-label --remove-label`; done → `issue close -r completed` and no `cp:` label; cancelled → `issue close -r "not planned"`; back from closed → `issue reopen` |
| `comment` | `issue comment list <key> --json`, skip if the marker is there, else `issue comment add <key> --body-file - -y` | `issue view <n> --json comments`, skip if the marker is there, else `issue comment <n> --body-file -` |
| `linkPr` | `issue view` attachments, skip if the URL is there, else `issue link <key> <url>` | a comment `PR: <url>` with marker `<!-- cp:pr:<url> -->` |
| dependency (read) | the `cp-meta` block (a `blocked-by` relation is also written for display) | the `cp-meta` block (a `Depends on: #n` line at the top of the body is also written for display) |
| `states` / `cp tracker test` | `team states <team> --json`, check every `status_map` value exists | labels list (`gh label list`), check `epic` and the `cp:*` labels |

Cleanup after the spike: all four Linear issues (RUN-2, RUN-3, RUN-4) are Canceled and project `cp-spike MVP` is Canceled (Linear has no hard delete from the CLI without the trash step; they are recognisable by the prefix). On GitHub, issues #1 and #2 are closed, milestone `cp-spike mvp` is closed, and the labels `epic`, `cp:draft`, `cp:ready`, `cp:in-progress`, `cp:in-review` remain (they are the labels `setup-labels` creates, harmless to keep).

## Decisions raised

- **V2-D19** (changed by the maintainer to "read both"). Dependencies are read from the native form (Linear `blocked-by` relation in `inverseRelations`, GitHub `Depends on: #n` line) when it is readable, and it wins over the `cp-meta` block, which is the mirror and the fallback. A harness write brings `cp-meta` back in line.
- **V2-D20.** A `status_map` state that doesn't exist in the Linear team falls back to the first state of the same type (`in-review` → In Progress when the team has no In Review) and `cp tracker test` reports it.
