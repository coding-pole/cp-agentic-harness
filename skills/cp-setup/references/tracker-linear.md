# Connecting Linear

The harness talks to Linear through the `linear` command line tool (linear-cli by schpet), version **4.0.0 or newer**. It never holds a key itself.

## What you check, in order

1. **The tool exists and is new enough.** Check that `linear` is on the path and that its version is 4.0.0 or newer.
2. **The user is logged in.** `linear auth whoami` answers with the account, and prints no secret. It is the only auth check you make.
3. **The team.** Use the team list the tool shows, and recommend the team the user works in. The profile stores the team **key** (for example `ENG`), and a workspace slug only when the user has more than one workspace.
4. **The states.** `cp tracker test` lists the team's workflow states and says which harness status has no match.

## Operator actions (the user does these, you say why)

- **Install the tool**, when it is missing or older than 4.0.0. This is the one command you may show, because it changes the user's machine outside what the agent is allowed to do. Say it plainly and mention that you can install it if they allow it:
  - macOS or Linux with Homebrew: `brew install schpet/tap/linear`
  - otherwise the install steps are in the tool's own README (the schpet/linear-cli project).
- **Log in.** The user runs `linear auth login` in their own terminal, or sets `LINEAR_API_KEY` in their own environment. Say why: the harness reads and writes tickets as the user, and a key must never pass through the conversation.

Never ask for the key, never accept it if the user pastes it (say you can't use it and ask them to log in themselves), and never print or read it.

## The profile section

```yaml
tracker:
  kind: linear
  linear: { team: ENG }          # workspace: <slug> only for several workspaces
  status_map: { draft: "Backlog", ready: "Todo", in-progress: "In Progress", in-review: "In Review", done: "Done" }
  sync: { comments: true, pr_link: true }
```

## Mapping the statuses

Propose by name first: draft to Backlog, ready to Todo, in-progress to In Progress, in-review to In Review, done to Done. A default Linear team has no "In Review" state: say so, and offer to add one in Linear, or to map in-review to In Progress (the adapter does this by itself and `cp tracker test` says so). Show the table in plain words and let the user change any row.

## After a switch

Releases map to Linear projects, epics to project milestones and tickets to issues. Existing file tickets are moved by the backlog migration, not by hand.
