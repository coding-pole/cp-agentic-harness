# Changes above ticket level

An answer during grooming sometimes changes a document above the ticket. Which document owns what:

| The change | Lands in |
| --- | --- |
| Add, drop or move a capability or an epic | the release document |
| Vision, goals, non-goals, personas | the vision (say why a lower level isn't enough) |
| A technical decision with alternatives | an ADR, and the architecture when the structure changes |
| An NFR target | the NFR document |

## Flow

1. **Write the delta.** Write the new text of the one section that changes, with the reason and why a lower level can't hold it. Call the doc-change propose helper with those. It records the proposal and a patch against the document as it is now; nothing changes yet.
2. **Show it.** Tell the user in plain words what the section says now, what it would say, and why. Ask for approval with AskUserQuestion: "Approve" or "Change: say what" or "Don't change the document".
3. **Approve.** For an approval the user gave in this conversation, apply the proposal (relay: conversation). It changes only that section, raises the document's version and adds a history entry naming the grooming. The readiness commit carries it. If the document was accepted, it now counts as changed since accepted and needs accepting again before the next freeze; tell the user so.
4. **Refuse or stale.** When the user declines, reject the proposal and carry on within the documents. When the helper reports that the document changed after the proposal, show the current text and propose again.

One section per proposal. A second section is a second proposal and a second approval. Never edit the document yourself.
