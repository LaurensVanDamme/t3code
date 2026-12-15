# Voice conversation

Talk with the agent in the current thread, hands-free. Replies are read aloud as they stream, and when the agent is done T3 Code listens for your answer and sends it. It's the same thread as when you type, so the agent keeps its full context, and you can switch between talking and typing at any time. Available on web and desktop.

## Before you start

Voice conversation uses the same pieces as [read aloud](./composer.md#read-replies-aloud) and [dictation](./voice-input.md):

- A voice in **Settings → Voice → Read aloud**. Starting without one offers to open that setting.
- A transcription destination in **Settings → Voice → Transcribe with**.

The first time, your browser or the desktop app asks for microphone access.

## Start and stop

- Press the voice conversation button beside the microphone in the composer.
- Or run **Start voice conversation** from the command palette.
- Or bind **Composer: Start or End Voice Conversation** in [Keybindings](./keybindings.md). It has no default shortcut.

Do the same again to end it, or say just "stop", "voice off" or "end conversation" when it listens; a cue confirms it ended. A longer sentence such as "stop using that library" is sent to the agent as usual. It runs in one thread at a time; starting it in another thread ends it in the first. Leaving the thread ends it too; opening Settings doesn't. It's available once a thread has started, not in a new draft. While it's on, hover the button to see whether it's listening, speaking or waiting for the agent.

## Taking turns

- Replies are read sentence by sentence as they stream. Code blocks are skipped.
- When the agent finishes and everything has been read, a short cue plays: T3 Code is listening. Start talking within the listen window (5 seconds by default), or a second cue plays and it stops listening until the next reply.
- When you pause, what you said is sent. After a send you have a few more seconds to add a follow-up without waiting for the cue.
- Anything you send while the agent is working [steers](./composer.md#send-while-the-agent-is-working) the running turn when the agent supports it, so it hears you right away. Otherwise it's queued and sent when the turn ends.

While it listens, the composer is recording, just as with dictation. Press `Esc` to stop listening, or just start typing: the microphone stops and what you type is sent when you press `Enter`.

It only listens when the composer is empty and no approval or question from the agent is waiting. Answer those as usual; it listens again after the next reply. It also waits until dictation can record right away: if the microphone button still has setup to finish, such as a model download, press it once first.

## Interrupting

Talk over a reply to stop it, then keep talking: what you say, from your first word, is captured and sent like any other turn, and the rest of that reply is not read.

Typing and sending a message also stops the reply being read, and the rest of that reply is not read.

If your own speakers keep interrupting the agent, use headphones. Echo cancellation filters out a voice played from an environment better than a system voice.

## What the agent is told

Each message you send in the thread while voice conversation is on tells the agent to answer briefly and conversationally, the way it would speak, and to say what it's about to do before starting longer work. The note isn't shown in the thread. Older T3 Code servers ignore it, so the conversation still works but replies keep their usual written style.

## Settings

**Settings → Voice → Voice conversation** has two timings, saved on this device:

- **Listen after a reply**: how long it waits for you to start talking after a reply.
- **Pause before sending**: how long you can pause before what you said is sent. Raise it if your messages get sent mid-sentence.

Changes apply from the next time it listens.
