<p align="center">
  <img src="docs/images/icon.png" width="112" alt="Softdive" />
</p>

<h1 align="center">Softdive</h1>

<p align="center">
  <strong>조금 느려도, 훨씬 오래 씁니다.</strong><br/>
  별도 API 과금 없이, 기존 구독으로 매일 쓰는 macOS 음성 에이전트
</p>

---

속도에만 매달려 매달 큰돈을 쓰기보다, 한두 초의 여유와 바꾼 **오래 쓰는 편안함**에 집중했습니다.
화면 위 투명한 **유리 물방울 오브** 하나만 띄워 두고, 말로 편하게 일을 맡겨 보세요.

### 한눈에 보기

| ① 부르기 | ② 실행 | ③ 중요 순간만 확인 |
| :---: | :---: | :---: |
| ![음성 호출](docs/images/voice-presence.png) | ![리퀴드 바 실행](docs/images/acting-bar.png) | ![안전 승인](docs/images/approval-card.png) |
| 말하면 민트 빛과 잔잔한 파동 링으로 바로 반응합니다. | 원이 정중앙에서 리퀴드 바로 늘어나며 알아서 처리합니다. | 결제·삭제 같은 중요한 순간에만 멈추고 먼저 묻습니다. |

---

### 왜 Softdive인가요?

- **부담 없이 매일 오래** — 기존 Antigravity · Claude 구독을 그대로 연결해 추가 API 과금 없이 쓸 수 있습니다. 음성은 무료 티어 Gemini Live 키 또는 내장 로컬 STT(`TinyASR`, `Qwen3-ASR`, `Cohere Transcribe 2 Nano`, `Whisper Large V3 Turbo`) 중 선택할 수 있습니다. 로컬 모델은 `~/.softdive/voice/models`, 격리 런타임은 `~/.softdive/voice/venv`에 저장됩니다.
- **시선을 방해하지 않는 디자인** — 복잡한 채팅창이나 긴 글 없이, 작은 유리 물방울 오브와 리퀴드 바만으로 상태를 보여줍니다.
- **긴 작업도 안심하고** — 결제·삭제 같은 중요한 순간에만 멈춰 먼저 묻고, `"승인"` / `"중단"` 한마디 또는 `Esc` 두 번으로 바로 제어할 수 있습니다.
- **깔끔하게 분리된 로그인 환경** — 개인 AI 설정·스킬을 건드리지 않도록 Softdive 전용 홈에 분리 로그인하며, 음성 키는 macOS 키체인에 안전하게 저장됩니다.

<p align="center">
  <img src="docs/images/settings.png" width="380" alt="Softdive 설정창" />
</p>

---

### 단축키

| 단축키 | 동작 |
| :--- | :--- |
| <kbd>⌥</kbd> + <kbd>Space</kbd> | 길게 눌러 말하기 |
| <kbd>Esc</kbd> × 2 또는 마우스 이동 | 작업 즉시 중단 |
| <kbd>⌘</kbd> + <kbd>,</kbd> | 설정창 열기 |

---

### 시작하기

```bash
bun install
bun run build:mac
open macos/build/Softdive.app
```

실행 후 <kbd>⌘</kbd>+<kbd>,</kbd> 설정창의 **프로바이더 → `+ 추가`**에서 Antigravity 또는 Claude에 로그인하면 바로 사용할 수 있습니다.

`bun install` 실행 시 Softdive 전용 폴더(`~/.softdive`)가 자동 초기화됩니다. Antigravity는 `~/.softdive/.gemini`, Claude는 `CLAUDE_CONFIG_DIR=~/.softdive/.claude`로 분리하며 macOS 기본 키체인은 그대로 사용합니다. 다시 초기화하려면 `bun run setup`을 실행하세요.

터미널에서 직접 로그인할 때는 개인 설정과 섞이지 않도록 기본 `agy login` / `claude auth login` 대신 아래 명령을 사용해 주세요.

```bash
bun run login:agy
bun run login:claude
```

직접 빌드해 자주 업데이트한다면 `bun run setup:cert`를 1회 실행해 두세요. 로컬 macOS 키체인에만 자체 서명 인증서가 생성되며(저장소에 포함되지 않음), 이후 재빌드해도 권한이 초기화되지 않습니다.
