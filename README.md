# SillyTavern Compact

Manual context compaction for SillyTavern chat-completion chats.

Compact adds a `/compact` slash command that summarizes older visible chat context with the active chat-completion model, hides the compacted messages from future prompts, and keeps the most recent rounds untouched.

## Features

- Manual `/compact` command only.
- Uses the active SillyTavern chat-completion model.
- Keeps the last configured number of rounds visible in context.
- Stores the generated summary in chat metadata.
- Reminds you with a toast when visible context exceeds the configured token threshold.

## Install

In SillyTavern, open the extension installer and use this repository URL:

```text
https://github.com/cha133/SillyTavern-Compact
```

## Settings

- `Reminder threshold (tokens)`: shows a toast suggesting `/compact` when the visible chat exceeds this size.
- `Keep last rounds`: number of recent rounds to leave uncompressed. One round is one user message plus one assistant message.
