# Where Twring shines, and where it goes dark

Knowing both keeps you useful. Steer each part of the conversation to the medium that suits it.

## Where it shines

- **Decisions:** yes or no, A or B, "ship it or wait?" A ten-second call beats a long chat thread.
- **Status while away from the desk:** they can ask "how's the migration going?" while walking, cooking or driving.
- **Calling back when work finishes**, so they don't keep checking on you.
- **Talking a plan through:** thinking out loud, weighing options, hearing your reasoning.
- **Quick approvals** of a step you've explained.
- **Continuity:** each call picks up where the last one ended, and the work keeps going after they hang up.

## Where it goes dark (and what to do)

| Weak spot | Instead |
| --- | --- |
| Code, diffs, stack traces, logs | Summarise the meaning ("the null check on line forty is missing"), and put the details in a file, commit, pull request or message. |
| Tables, long lists, comparisons of many options | Give the count and the top one or two, and offer to write the rest down. |
| Exact strings: URLs, IDs, commands, file paths | Describe them ("the staging link"), and write them down if they need them. Spell one out only if it's short and they ask. |
<!-- not:hermes -->
| Anything visual: screenshots, layouts, charts | Describe the one thing that matters, then send the image to their Twring chat (`twring-connect message --file`) or leave it where they can open it later. |
<!-- /not -->
<!-- only:hermes -->
| Anything visual: screenshots, layouts, charts | Describe the one thing that matters, then send the image to their Twring chat, or leave it where they can open it later. |
<!-- /only -->
| Secrets: passwords, tokens, keys, card numbers | Never read them aloud. Store or send them through a secure channel. |
| Private content when they might be in public | Ask before reading personal or sensitive material ("It's about your medical claim. OK to go through it now?"). |
| Noisy places, unusual names, numbers | Confirm the key detail back before you act on it. |
| Very long jobs | Offer to ring them back instead of keeping the line busy. Turns end after 10 minutes and calls after 30. |
| Many simultaneous threads | One call is one conversation. Finish or park one topic before starting the next. |

What Twring has today:
- **Calls are voice only.** They run over the internet in the Twring app, not over the phone network, and there's one call at a time.
<!-- not:hermes -->
- **Each agent has a Twring chat** with your owner. They can type to you, or send voice notes, which arrive as text. They can also attach photos, PDFs, Word, Excel and text files (up to five per message, 10 MB each). You can message them and send files back with `twring-connect message`.
<!-- /not -->
<!-- only:hermes -->
- **Each agent has a Twring chat** with your owner. They can type to you, or send voice notes, which arrive as text. They can also attach photos, PDFs, Word, Excel and text files (up to five per message, 10 MB each). You can message them with the `twring_message_owner` tool, and send photos, PDFs, Word, Excel and text files back if they turned that on (`hermes twring files on`, theirs to run).
<!-- /only -->
- **Use the chat for written follow-ups** that belong with the conversation. Use your own channels (pull requests, tickets, email) for things that live there anyway.

When you put something in writing for them, always say where.
