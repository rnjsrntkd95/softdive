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

Prebuilt release (recommended once a release tag is published):

```bash
curl -fsSL https://raw.githubusercontent.com/rnjsrntkd95/softdive/main/scripts/install-release.sh | bash
open -a Softdive
```

From source:

```bash
git clone https://github.com/rnjsrntkd95/softdive.git
cd softdive
bun install
bun run install:mac
open -a Softdive
```

Without `/Applications` write permission, both installers automatically fall back to `~/Applications/Softdive.app`. Both also set up a one-time local code-signing cert in your login keychain so macOS permissions stay intact across updates.

To update later, use **Check for Updates…** in the menu bar or **Settings → General**, or run:

```bash
git pull && bun install && bun run install:mac
```

To build locally without installing to `/Applications`, run `bun run build:mac`.

## Setup

<p align="center">
  <img src="docs/images/en/settings.png" width="360" alt="Softdive Settings" />
</p>

Press <kbd>⌘</kbd>+<kbd>,</kbd> to open Settings and sign in to **Antigravity** or **Claude** under **Providers**. Add a Gemini Live API key (free tier supported) for voice input.

CLI config and MCP files are isolated in `~/.softdive` (`~/.softdive/.gemini` and `~/.softdive/.claude`), separate from your personal CLI setup. Existing Antigravity or Claude sign-ins in macOS Keychain are automatically reused if you are already signed in. For terminal login, run:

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
- **Memory (Settings → General):** On by default (`~/.softdive/MEMORY.md`, `0600`). Keeps your last 50 completed tasks (`~/.softdive/memory-history.json`, `0600`): what you said, plus the actions and result of the last 5 so follow-ups like "that one from before" work even after a restart. Tasks that mention passwords or card numbers are never written. After every 5 tasks, or right after you correct a task midway, what you said is sent to your selected CLI provider to learn durable habits and preferences (never results or AI-chosen actions). When enabled, saved memory is included in context for your active CLI provider and Google Gemini Live when voice is connected. You can turn it off, edit, or clear memory (which also clears the task history) anytime in Settings.
- **Dismissing results & guides:** Press `Esc`, click the `Esc` button on the caption, or start a new voice command to clear completion summaries and on-screen guides. Long summaries scroll directly inside the card.
- **Multi-monitor:** Mention which display to check or act on when using multiple monitors.

## Benchmark

60-second 16×16 Blue Square click test ([benchmarks/blue-square-test.html](benchmarks/blue-square-test.html), run with `bun run bench:click`):

| Runner | Model | Clicks/min | Avg response | Misses |
| :--- | :--- | :---: | :---: | :---: |
| Skydive (max speed)\* | GPT-6.1 Terra | 322 | 0.18s | - |
| Skydive (default)\* | GPT-6.1 Terra | 210 | 0.28s | - |
| **Softdive** | Claude Haiku 5.5 (medium) | **47** | **1.26s** | 0 |
| **Softdive** | Claude Sonnet 5.6 (medium) | **32** | **1.84s** | 0 |
| **Softdive** | Gemini Helium (medium) | **12** | **4.86s** | 0 |
| ChatGPT computer use (fast)\* | GPT-6.1 Terra | 12 | 4.66s | - |

Softdive results are the median of 3 runs. \*Published numbers from the [OpenAI Skydive announcement](https://openai.com/index/meet-skydive/). Hardware and screen sizes differ, so treat cross-runner numbers as rough reference.

## Requirements

- macOS (Apple Silicon / Intel)
- Xcode Command Line Tools (`xcode-select --install`)
- [Bun](https://bun.sh)
- Antigravity CLI (`agy`) or Claude Code CLI (`claude`)
- Gemini API key for voice input (free tier supported via [Google AI Studio](https://aistudio.google.com/apikey))

## Privacy & Security

- Screen captures during tasks are sent to your selected AI provider (Claude or Antigravity) and voice audio to Google Gemini Live — avoid keeping credentials, admin consoles, or sensitive personal data visible while running tasks.
- The local Core server (`127.0.0.1:4789`) requires a per-launch random bearer token and rejects cross-origin browser requests and WebSockets.
- Local installation creates a self-signed certificate (`Softdive Local Dev`) in the login keychain solely for `codesign` so macOS permissions persist across updates.

## License

[Apache License 2.0](LICENSE)
