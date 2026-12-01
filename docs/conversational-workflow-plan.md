# Conversational workflow plan

Make one conversation the default way to run a change. The user starts with an idea, a ticket, or an existing change ID. At the end of each stage, the agent summarizes the result and proposes the next step. It continues when that step is covered by the user's request. When a decision belongs to the user, the agent asks directly and waits for an answer.

> **Agent:** The ticket covers cancellation of unshipped orders and defines when cancellation should be refused. Do you approve these requirements so I can draft the plan?
>
> **User:** Yes.
>
> **Agent:** I recorded your approval and will draft the implementation plan.

## 1. Add a skill that leads the change

- Read the current stage and next allowed action from the runner. Invoke the appropriate skill, submit its handoff to the gate, and follow the resulting transition.
- Keep each existing skill focused on its stage. The leading skill coordinates transitions and presents the next step in the conversation.
- Support requests such as “continue foundation-baseline” in a new conversation. Reconstruct the next action from the saved run state.

## 2. Record user decisions from the conversation

- Use one mechanism for approvals and rejections, blocking questions, scope extensions, exceptions, and manual QA. The runner exposes the pending decision with the change ID, decision subject, and relevant artifact revisions, question ID, or acceptance criterion and PR head.
- Present that decision to the user. On an unambiguous reply, have the agent submit the response to the runner. Remove the requirement for personal CLI invocation and the associated TTY and agent-session checks.
- Recheck the state and revisions when recording the response. If the underlying artifact changed while the question was open, show the updated version and ask again. Repeating the same submission after an interruption should reuse the recorded decision.
- Record in the audit trail that the agent relayed the user's response. Use the existing runner logic to validate and persist the decision.

## 3. Make skill handoffs flow into the next stage

- After the ticket passes its gate, summarize the requirements and ask for approval. Once approved, begin planning.
- After drafting the plan, run its review in a fresh execution context and report the findings in the same conversation. Ask for approval of the reviewed revision.
- Once the plan is approved, lead the change through implementation checkpoints, local verification, draft PR publication, CI, review, and QA within the scope of the user's request.
- When a product question, missing QA result, or blocking finding requires the user's input, state the specific decision or evidence needed. The user retains the merge decision.

## 4. Verify the workflow end to end

Use an existing ticket. Start with “implement this ticket,” answer a product question in chat, and approve the requirements and reviewed plan. Confirm that the agent takes the change to a PR ready for human approval without asking the user to enter a command or launch a skill. Also verify that an artifact edit invalidates its pending approval, a rejected plan returns to planning, and resuming after a recorded decision does not duplicate it.

## Rollout

Implement ticket intake through requirements approval, planning, plan review, and plan approval first. Exercise that sequence in a single conversation to verify both decision recording and skill transitions. Then extend the same workflow to implementation, QA, and PR handling.
