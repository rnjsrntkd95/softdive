<p align="center">
  <img src="docs/images/icon.png" width="112" alt="Softdive" />
</p>

<h1 align="center">Softdive</h1>

<p align="center">
  <strong>English</strong> · <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <strong>Slightly slower, built to use all day.</strong><br/>
  A macOS voice desktop agent powered by your existing Antigravity or Claude subscription — no extra API billing.
</p>

---

Instead of chasing raw speed with heavy monthly API bills, Softdive trades a second or two for **comfort you can rely on all day**.
Keep a single translucent **Liquid Glass orb** floating at the top of your screen and hand off tasks naturally with your voice.

### At a Glance

| ① Speak | ② Act | ③ Confirm Only When It Matters |
| :---: | :---: | :---: |
| ![Voice presence](docs/images/en/voice-presence.png) | ![Micro-orb acting](docs/images/en/acting-bar.png) | ![Safety approval](docs/images/en/approval-card.png) |
| Responds immediately with a mint glow, subtle acoustic ripples, and a live caption underneath. | Condenses into a 28px micro-orb with a live step caption and crisp Liquid Glass click ripples. | Pauses only before irreversible actions such as payments or deletions. Leaves an empty crystal orb and summary when done. |

---

### Why Softdive?

- **Built for daily subscriptions** — Connects directly to your existing Antigravity or Claude subscription without separate action-model API charges. Optionally add a free-tier Gemini Live key for real-time voice input.
- **Quiet, out-of-the-way UI** — No bloated chat window or walls of text: just a compact Liquid Glass orb (micro-orb while acting, empty crystal orb on completion) and concise live captions.
- **Visual annotations & multi-monitor** — Draw persistent arrows, circles, rectangles, and paths directly on screen (dismiss with `Esc`, mouse movement, or click), and capture/control specific displays in dual-monitor setups.
- **Safe & collaborative control** — Pauses before payments, deletions, or final submissions. Keep input lock **ON** to prevent accidental input, or turn it **OFF** for Skydive-style auto-yield (pauses while you use the mouse/keyboard, then resumes from a fresh screenshot).
- **Isolated logins & Keychain security** — Signs in inside a dedicated `~/.softdive` home so your personal CLI configs and skills stay untouched, and stores optional voice keys in macOS Keychain.

<p align="center">
  <img src="docs/images/en/settings.png" width="380" alt="Softdive Settings" />
</p>

---

### Requirements

- **macOS** (Apple Silicon / Intel)
- **Xcode Command Line Tools** (`xcode-select --install`)
- **Bun** (`curl -fsSL https://bun.sh/install | bash`)
- **Antigravity CLI (`agy`)** or **Claude Code CLI (`claude`)**
- *(Optional)* **Gemini Live API key** for real-time voice input

---

### Shortcuts

| Shortcut | Action |
| :--- | :--- |
| <kbd>⌥</kbd> + <kbd>Space</kbd> | Hold to speak |
| <kbd>Esc</kbd> × 2 | Stop immediately (when input lock is off, moving the mouse or typing pauses briefly and resumes from a fresh frame; dismiss summaries/annotations with `Esc`, click, or mouse move) |
| <kbd>⌘</kbd> + <kbd>,</kbd> | Open Settings |

---

### Install & Update

```bash
git clone https://github.com/rnjsrntkd95/softdive.git
cd softdive
bun install
bun run install:mac
open /Applications/Softdive.app
```

`bun run install:mac` runs all three steps in one command:

1. `bun run setup:cert` — Creates a local self-signed code-signing certificate (`Softdive Local Dev`) in your login keychain once. *(Never committed to the repo; macOS prompts once via Touch ID or password to trust it.)*
2. `bun run build:mac` — Compiles the Swift menu bar app and signs it with that certificate. *(Automatically passes `-target <arch>-apple-macosx14.0` on macOS 15+ SDKs.)*
3. Installs the bundle to `/Applications/Softdive.app`.

Because the signing identity stays consistent across rebuilds, future updates preserve your **Accessibility, Screen Recording, and Microphone permissions**:

```bash
git pull && bun install && bun run install:mac
```

To build locally without installing to `/Applications`, run `bun run build:mac`.

---

### Provider Sign-In

After launching, press <kbd>⌘</kbd>+<kbd>,</kbd> and go to **Providers → `+ Add`** to connect Antigravity or Claude.

`bun install` initializes an isolated `~/.softdive` folder automatically (`~/.softdive/.gemini` for Antigravity and `CLAUDE_CONFIG_DIR=~/.softdive/.claude` for Claude, keeping the default macOS keychain intact). Run `bun run setup` to re-initialize.

If you prefer signing in from the terminal, use Softdive's wrapper commands so your personal CLI configs stay separate:

```bash
bun run login:agy
bun run login:claude
```

---

### License

[Apache License 2.0](LICENSE)
