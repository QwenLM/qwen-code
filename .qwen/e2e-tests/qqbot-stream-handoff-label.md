# QQ streamed reply attribution after a failed send

Hold a send carrying an earlier turn's sealed prefix open. Start a successor turn and give its buffered chunk a different sender label. Fail the earlier send permanently, then let the successor deliver the recovered text.

Check the actual outgoing message for the earlier sender label, the earlier prefix exactly once and the successor text. Check a handoff without an existing successor stash as a control. The stream regression drives these turns using the adapter and a fake outbound transport.
