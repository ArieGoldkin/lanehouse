# Changelog

## Unreleased

- The effort menu of a Claude chat shows every level that its model and your own settings allow. A skill still can’t go above the level you chose.
- Starting with updates from this version, `lanehouse update` tells you when your Mac app needs rebuilding.

## 0.2.0

### Before you update

- The update changes your database, and 0.1.0 can’t open it afterwards. 0.1.0 also has no update command. Follow the steps in the README: stop Lanehouse, then make the backup.
- New Claude and Codex chats now start in Full access: the agent can use your logins, tools and network without asking first. Claude still follows your own ask and deny rules, and uses Auto if your settings turn off bypass. For Codex, Full access replaces the sandbox and approval settings in your config. You can pick a stricter mode in the chat’s mode menu.
- Lanehouse no longer puts its own sandbox around a chat. Each mode works as it does when you run the agent in a terminal. Chats you already have keep their mode, but can now reach your logins and MCP servers within it.

### New

- Use Lanehouse in its own Mac window, beside or instead of the browser, on Macs with Apple Silicon. You build the app from the checkout with one command.
- Review a lane’s changes, push its branch, and see its checks. Merge ready requests for GitHub and GitLab from Lanehouse.
- See helpers and background commands in a tray. Open one for details or stop it on its own.
- See when a new version is ready, and install it with `lanehouse update`. It checks GitHub for new versions at most once a day; you can turn that off in Settings.
- Open a plain terminal beside a chat while the agent keeps working.
- Dictate in English while you work. Words appear as you speak, and speech recognition runs on your device.
- Let a lead answer its lanes’ questions and see what a permission request asks for. Only you can allow or deny it.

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
