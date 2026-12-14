# Product planning and grooming

Planning turns an idea (or an existing product) into a frozen package: accepted documents and a backlog of draft tickets for one release. Grooming turns the draft tickets into tickets that are ready to build. Both are conversations with your agent. The runner keeps the planning state and the checks, so nothing is written by hand and you are never asked to type a command.

## Start

Say what you want in your own words:

- "Let's plan the MVP."
- "Plan the next release."
- "Document this existing project and plan the next release."
- "Continue planning the MVP."

`cp-product` works out the release ID, the kind (`poc`, `mvp` or `release`) and whether the product is new or already exists. It proposes defaults and confirms them with one question. Planning state is kept in the repository, so you can stop and continue in a later session.

## The flow

| Step | Skill | Result | You decide |
| --- | --- | --- | --- |
| Vision | `cp-vision` | `product/prd.md`: vision, problem, users, goals, non-goals | Accept the vision |
| Release | `cp-release` | `product/releases/<release>.md`: goal, success criteria, epics, out of scope, exit criteria | Accept the scope and the epics |
| Non-functional requirements | `cp-nfr` | `product/nfr.md`: `NFR-n` with a measurable target each | Accept the requirements |
| Tech | `cp-tech-stack-selector`, `cp-architecture` | `tech/stack.md`, `tech/architecture.md`, decision records in `tech/adr/` | Accept the choices |
| Backlog | `cp-backlog` | A draft ticket list per epic, as vertical slices with dependencies | Accept the list |
| Freeze | `cp-product` | The tickets are published to the tracker and one local commit holds the package | Say go |

A `poc` needs fewer documents than an `mvp`. A later `release` reuses the vision, requirements and tech documents, and asks for each one: "unchanged, or revise?" The release document and the backlog are always new.

After each document the agent summarizes it and asks you to accept. A document you edit after accepting is shown as changed since accepted, and needs accepting again before the freeze. The freeze checks every document, publishes the draft tickets (safe to repeat after a crash), and makes one local commit. It never pushes.

## Existing products

For a product that already exists, the agent first reads the code, the docs and the tracker, read-only, and drafts the stack, architecture and requirements from what it finds. Every inferred statement cites its evidence, such as a path or a ticket. Gaps become questions, asked one at a time with a recommended answer. Then planning of the next release continues as above.

## Moving a repository from the older harness

A repository that used `cp-workflow@1` has a PRD, a roadmap and maybe a tech stack file. Finish or abandon every open change first, upgrade the harness, then ask the agent to migrate. `cp-migrate` shows what each old file becomes, asks for the release ID and kind, writes the new layout (the old files move to `context/.v1-archive/`, nothing is deleted), and then leads you through accepting the migrated documents and freezing the package. [versioning.md](versioning.md#upgrade-from-05x) lists the steps.

## Grooming

Ask to groom a ticket, a list, an epic or a release: "Groom the checkout epic." For each ticket `cp-groom`:

1. reads the ticket, its epic, the referenced documents and, where needed, the code (read-only);
2. completes the outcome, scope, exclusions and acceptance criteria, where each criterion says how it is verified (`test`, `ui-qa` or `manual`);
3. turns product gaps into questions for you, one at a time with a recommended answer;
4. proposes a document change when the right place for a change is above the ticket;
5. shows you the ticket summary and asks whether it is ready.

Your "yes" records a readiness approval bound to the ticket's exact content. A ticket edited afterwards is no longer ready, and delivery asks you to confirm it again, showing the difference. In a batch, the agent grooms all tickets first and then shows them one by one or as a list where you can confirm several at once.

**Work with no ticket.** "Fix the cart rounding bug" is drafted as a ticket in the conversation, created in the tracker (in the `unplanned` release unless you name an epic), groomed and confirmed, and then delivered like any other ticket.

## Trackers

Tickets live in the repository (`files`, the default), in GitHub Issues or in Linear. The agent connects a tracker in conversation, checks the tool and the login, and maps the harness statuses (draft, ready, in progress, in review, done) onto the tracker's own. The only things you do yourself are installing the Linear tool, if it is missing, and logging in to GitHub or Linear: the harness never asks for a key or a token. Moving an existing file backlog to a tracker keeps the ready tickets ready when their content did not change.

[implementation.md](implementation.md) describes what happens after a ticket is ready.
