<p align="center">
  <img src="docs/images/icon.png" width="104" alt="Softdive" />
</p>

<h1 align="center">Softdive</h1>

<p align="center">
  <strong>English</strong> · <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  Control macOS by voice using your existing Claude or Antigravity subscription.
</p>

| 1. Speak | 2. Act | 3. Confirm |
| :---: | :---: | :---: |
| ![Speak](docs/images/en/voice-presence.png) | ![Act](docs/images/en/acting-bar.png) | ![Confirm](docs/images/en/approval-card.png) |
| Hold `⌥Space` and say what to do. | Watches the screen and performs clicks, typing, or web actions. | Stops to ask before risky actions like payments or deletions. |

## Install

```bash
git clone https://github.com/rnjsrntkd95/softdive.git
cd softdive
bun install
bun run install:mac
open /Applications/Softdive.app
```

`bun run install:mac` creates a one-time local code-signing cert in your login keychain (macOS asks once via Touch ID or password), builds `Softdive.app`, and installs it to `/Applications`.

Update later without losing macOS permissions:

```bash
git pull && bun install && bun run install:mac
```

To build locally without installing to `/Applications`, run `bun run build:mac`.

## Setup

<p align="center">
  <img src="docs/images/en/settings.png" width="360" alt="Softdive Settings" />
</p>

Press <kbd>⌘</kbd>+<kbd>,</kbd> to open Settings and sign in to **Antigravity** or **Claude** under **Providers**. Add a Gemini Live API key (free tier supported) for voice input.

Sign-in state is isolated in `~/.softdive` (`~/.softdive/.gemini` and `~/.softdive/.claude`), separate from your personal CLI setup. For terminal login, run:

```bash
bun run login:agy
bun run login:claude
```

Run `bun run setup` if you need to re-initialize `~/.softdive`.

## Usage & Shortcuts

| Shortcut | Action |
| :--- | :--- |
| <kbd>⌥</kbd> + <kbd>Space</kbd> | Hold to speak (also works mid-task to redirect what Softdive is doing) |
| <kbd>Esc</kbd> × 2 | Stop the running task immediately |
| <kbd>⌘</kbd> + <kbd>,</kbd> | Open Settings (model, reasoning effort, language, input lock) |

- **Input lock (Settings → General):** On by default to block accidental mouse/keyboard input. Turn it off to pause automatically whenever you move the mouse or type, then resume after you stop.
- **Dismissing results & guides:** Press `Esc`, click, or move the mouse to clear completion summaries and on-screen arrows/highlights.
- **Multi-monitor:** Mention which display to check or act on when using multiple monitors.

## Requirements

- macOS (Apple Silicon / Intel)
- Xcode Command Line Tools (`xcode-select --install`)
- [Bun](https://bun.sh)
- Antigravity CLI (`agy`) or Claude Code CLI (`claude`)
- Gemini API key for voice input (free tier supported via [Google AI Studio](https://aistudio.google.com/apikey))

## License

[Apache License 2.0](LICENSE)
