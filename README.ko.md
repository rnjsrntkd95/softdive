<p align="center">
  <img src="docs/images/icon.png" width="112" alt="Softdive" />
</p>

<h1 align="center">Softdive</h1>

<p align="center">
  <a href="README.md">English</a> · <strong>한국어</strong>
</p>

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
| ![음성 호출](docs/images/voice-presence.png) | ![마이크로 오브 실행](docs/images/acting-bar.png) | ![안전 승인](docs/images/approval-card.png) |
| 말하면 민트 빛과 잔잔한 파동 링으로 바로 반응하고 아래에 실시간 자막이 표시됩니다. | 작업 중에는 작은 마이크로 오브로 응축되며 현재 단계 캡션과 클릭 리플이 표시됩니다. | 결제·삭제 같은 중요한 순간에만 멈추고 먼저 묻습니다. 완료 후에는 빈 유리 오브와 요약이 남습니다. |

---

### 왜 Softdive인가요?

- **부담 없이 매일 오래** — 기존 Antigravity · Claude 구독을 그대로 연결해 추가 API 과금 없이 쓸 수 있습니다. 실시간 음성이 필요하면 무료 티어 Gemini Live 키만 선택 등록하세요.
- **시선을 방해하지 않는 디자인** — 복잡한 채팅창이나 긴 글 없이, 작은 유리 물방울 오브(실행 중 마이크로 오브, 완료 시 빈 유리 오브)와 짧은 실시간 자막으로 상태를 보여줍니다.
- **화면 안내 표시 & 멀티 모니터** — 필요한 위치를 화살표·원·사각형으로 화면 위에 직접 표시해 두고(`Esc`, 마우스 이동, 클릭으로 닫기), 듀얼 모니터 환경에서도 디스플레이를 지정해 캡처·조작할 수 있습니다.
- **안전하고 자연스러운 협업** — 결제·삭제 같은 중요한 순간에만 멈춰 먼저 묻고, 입력 잠금을 켜 두면 오조작을 차단하며 끄면 사용자 마우스·키보드 조작 시 잠시 대기했다가 새 화면으로 이어서 진행합니다.
- **깔끔하게 분리된 로그인 환경** — 개인 AI 설정·스킬을 건드리지 않도록 Softdive 전용 홈에 분리 로그인하며, 음성 키는 macOS 키체인에 안전하게 저장됩니다.

<p align="center">
  <img src="docs/images/settings.png" width="380" alt="Softdive 설정창" />
</p>

---

### 요구 사항

- **macOS** (Apple Silicon / Intel)
- **Xcode Command Line Tools** (`xcode-select --install`)
- **Bun** (`curl -fsSL https://bun.sh/install | bash`)
- **Antigravity CLI (`agy`)** 또는 **Claude Code CLI (`claude`)**
- *(선택)* 실시간 음성 입력용 **Gemini Live API 키**

---

### 단축키

| 단축키 | 동작 |
| :--- | :--- |
| <kbd>⌥</kbd> + <kbd>Space</kbd> | 길게 눌러 말하기 |
| <kbd>Esc</kbd> × 2 | 작업 즉시 중단 (입력 잠금 해제 시 마우스·키보드 조작하면 잠시 대기 후 재개 · 완료 요약/안내 표시는 Esc, 클릭, 마우스 이동으로 닫기) |
| <kbd>⌘</kbd> + <kbd>,</kbd> | 설정창 열기 |

---

### 시작하기 (설치 및 업데이트)

```bash
git clone https://github.com/rnjsrntkd95/softdive.git
cd softdive
bun install
bun run install:mac
open /Applications/Softdive.app
```

`bun run install:mac`은 다음 과정을 한 번에 처리합니다.

1. `bun run setup:cert` — macOS 로그인 키체인에 로컬 자체 서명 인증서(`Softdive Local Dev`)를 1회 생성합니다. *(저장소에 포함되지 않으며, 최초 1회 키체인 신뢰 등록을 위해 Touch ID 또는 비밀번호 확인이 뜹니다.)*
2. `bun run build:mac` — Swift 앱 번들을 빌드하고 위 로컬 인증서로 서명합니다. *(macOS 15+ SDK 환경에서는 자동으로 `-target <arch>-apple-macosx14.0`을 적용합니다.)*
3. `/Applications/Softdive.app`에 설치합니다.

이후 업데이트할 때는 아래 명령만 실행하면 되며, 서명 인증서가 유지되므로 **손쉬운 사용 · 화면 기록 · 마이크 권한이 초기화되지 않습니다.**

```bash
git pull && bun install && bun run install:mac
```

앱만 로컬 빌드해 테스트하려면 `bun run build:mac`을 실행하세요.

---

### 프로바이더 로그인

실행 후 <kbd>⌘</kbd>+<kbd>,</kbd> 설정창의 **프로바이더 → `+ 추가`**에서 Antigravity 또는 Claude에 로그인하면 바로 사용할 수 있습니다.

`bun install` 실행 시 Softdive 전용 폴더(`~/.softdive`)가 자동 초기화됩니다. Antigravity는 `~/.softdive/.gemini`, Claude는 `CLAUDE_CONFIG_DIR=~/.softdive/.claude`로 분리하며 macOS 기본 키체인은 그대로 사용합니다. 다시 초기화하려면 `bun run setup`을 실행하세요.

터미널에서 직접 로그인할 때는 개인 설정과 섞이지 않도록 기본 `agy login` / `claude auth login` 대신 아래 명령을 사용해 주세요.

```bash
bun run login:agy
bun run login:claude
```

---

### 라이선스

[Apache License 2.0](LICENSE)
