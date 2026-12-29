# Changelog

## 0.2.0

### Before you update

- New Claude and Codex chats now start in Full access: the agent can use your logins, tools and network without asking first, unless your own Claude or Codex settings say otherwise. You can pick a stricter mode in the chat’s mode menu.
- Lanehouse no longer puts its own sandbox around a chat. Each mode works as it does when you run the agent in a terminal.
- 0.1.0 has no update command, so do this one by hand with the steps in the README.

### New

- Use Lanehouse in its own Mac window, beside or instead of the browser. You build the app from the checkout with one command.
- Review a lane’s changes, push its branch, and see its checks. Merge ready requests for GitHub and GitLab from Lanehouse.
- See helpers and background commands in a tray. Open one for details or stop it on its own.
- See when a new version is ready, and install it with `lanehouse update`.
- Open a plain terminal beside a chat while the agent keeps working.
- Dictate while you work. Words appear as you speak, and speech recognition runs on your device.
- Let a lead read and answer questions or permission requests from its lanes.

### Better

- After a restart, chats that were cut off say so and go on with one click. Nothing starts by itself.
- See when a chat is starting, retrying, waiting on a usage limit, or shortening its context. You can still read earlier replies.
- Use slash commands anywhere in a message and read the full details of a long command before you approve it.
- Keep up to twelve chats working and see why Lanehouse refuses to start another.

### Fixed

- Lanehouse ignores Bun settings in the folder it starts in, so a cloned project can’t run code through them.
- Your place in a chat stays put while new text arrives and you read earlier replies.
- Codex tells you when it is signed out and keeps the message you were trying to send.
- Lanehouse keeps your shell’s search path when the shell is slow or fails.
