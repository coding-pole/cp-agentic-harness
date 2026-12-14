# Connecting GitHub issues

The harness uses the GitHub command line tool (`gh`) for issues and labels. It never holds a token itself.

## What you check, in order

1. **`gh` exists.** If not, tell the user to install the GitHub CLI (an operator action: it changes their machine).
2. **The user is logged in.** `gh auth status` says so and prints no secret.
3. **The repository.** Default: the profile's `repository.id`. Ask only when the issues live elsewhere.
4. **The labels.** The harness marks a ticket's status with `cp:*` labels (draft, ready, in-progress, in-review) and marks epics with an `epic` label. Offer to create them (`cp tracker setup-labels`; it is idempotent and only adds labels). `cp tracker test` reports the ones still missing.

## Operator action (the user does it, you say why)

- **Log in.** The user runs `gh auth login` in their own terminal, and chooses the account that can write to the repository. Say why: the harness opens and updates issues as them, and a token must never pass through the conversation.

Never ask for a token, never accept one if the user pastes it (say you can't use it and ask them to log in themselves), and never print or read it.

## The profile section

```yaml
tracker:
  kind: github
  github: { repo: owner/repo }    # omit to use repository.id
  status_map: { draft: "cp:draft", ready: "cp:ready", in-progress: "cp:in-progress", in-review: "cp:in-review" }
  sync: { comments: true, pr_link: true }
```

Always write the `status_map` for GitHub: without it the profile falls back to the Linear state names, which `cp tracker test` rejects. Every mapped status must be a `cp:*` label; a done ticket is a closed issue and needs no row. The names above are right for almost everyone: show them in plain words, and change a row only when the user asks.

## After a switch

Releases map to milestones, epics to labelled parent issues and tickets to issues. Existing file tickets are moved by the backlog migration, not by hand.
