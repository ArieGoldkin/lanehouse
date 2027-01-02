# Changelog

## 0.7.0

### New

- A Codex chat can lead a project too. It starts Claude and Codex lanes, answers their questions and checks their work. Choose Codex when you start a lead, or **Make project lead** in the menu of a Codex chat you already have. A Codex lead needs Full access, the default for new chats.
- **New project** starts with a lead when Claude or Codex is available. **Single chat** is one click away, and **New chat** still starts a single chat unless you choose a lead.
- A project without a lead offers **Start a lead** on its page and in the **+** menu.

### Better

- The first page begins with “Start a project” and says in one sentence what a lead does.
- A new lead’s empty chat says how it works with you and suggests two first messages.
- Your first message to a new lead waits until the chat really leads, and your text is kept. If that fails, the chat says so and offers **Try again** or **Continue as a single chat**.
- Codex lanes are told their role again when Codex shortens a long conversation.

## 0.6.0

### New

- Lanehouse has new colors, whichever accent you use. Dark is a deep charcoal with warm white text, and Light sets the sidebar, the page and floating windows more clearly apart. The dark terminal matches.

### Better

- The selected chat and project, and the answer you choose to a question, share one clear look in your accent color, and keep it while you point at them.
- You can see where the keyboard is on every filled button, selected item and grip, and on the divider between two chats.
- Text fields have a visible edge, and the hint in an empty field is easier to read.
- With high contrast colors, selected items, focus, buttons and switches can be told apart.
- The text and buttons of question and permission cards line up.
- The README has new pictures. The usage guide is corrected on which model a new chat starts with, and who hears the questions of a lane that another lane started.

### After the update

- The Mac app's start screen gets the new colors when you install the app again. See "Desktop app" in the README.

## 0.5.0

### New

- A new Claude chat offers your commands and plugin commands under `/` before your first message. The project's own commands follow with the first message.
- Codex chats have a `/` list too, with your enabled skills. Choose one and add your words after it.
- When an agent asks several questions, choosing an answer takes you to the next one. The numbers stay, so you can go back and change an answer before you send them all.
- Without Claude Code or Codex, the first page links to their install pages, and the forms say why an agent is greyed out.
- `lanehouse --help` lists the commands, and `lanehouse --version` prints the version.

### Better

- An agent you install while Lanehouse is open appears by itself when it is in a folder Lanehouse searches. For Codex that now includes `~/.local/bin`.
- The `/` list says when it is still loading or could not load, and lets you try again.

## 0.4.1

### Fixed

- The Mac app installs on the first try. Before, its first install stopped because the downloaded Electron archive “does not match the published SHA-256”.

## 0.4.0

### New

- Plan in a Codex chat now uses Codex’s own plan mode. Read its plan on a card, approve it, or keep planning with your feedback. The card is still there after a restart. An older Codex without this mode still plans with read-only access, without the card.
- Choose Accept edits for Codex in New chat and New lane too. Codex then changes files in the folder by itself, and asks before it works elsewhere or goes online.
- Every mode of Claude and Codex says in one line what the agent may do and when it asks.

### Better

- A project that remembers Accept edits now opens new Codex chats in that mode, not in Ask.
- Settings opens and closes smoothly, and Home, projects and chats fade in when you switch.
- The chats in the sidebar fade under the pointer, without blinking.
- If Codex adds a mode that Lanehouse can’t use yet, the menu shows its name as unavailable.

## 0.3.0

### New

- Start a project by its name: see where its folder will go, and create it with your first chat. Lanehouse also starts Git in it. New chat can create a missing folder too.
- Sign in to Claude Code or Codex with one button. It opens a terminal beside the chat with the command ready; you press Enter.
- Turn Ultracode on or off for a Claude chat under Model and mode, when Claude makes it available. It starts off, can use much more of your limit, and is remembered for each chat.
- Codex chats and lanes can use Ultra or Persistent effort when their model offers it.

### Better

- The effort menu of a Claude chat shows every level that its model and your own settings allow. A skill still can’t go above the level you chose.
- In New chat, “New worktree” is now called “In a separate copy”. To choose it from the + menu, use “Chat in another folder…”.
- The + menu says when Claude Code or Codex is not installed, and links to its install page.
- Starting with updates from this version, `lanehouse update` tells you when your Mac app needs rebuilding.

### Fixed

- Older Claude messages show each reply once and how its steps ended.
- When a reply fails after you sign in to Codex, your queued messages wait until you press **Resume queue**.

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
