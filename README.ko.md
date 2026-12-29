<p align="center">
  <img src="docs/images/icon.png" width="104" alt="Softdive" />
</p>

<h1 align="center">Softdive</h1>

<p align="center">
  <a href="README.md">English</a> · <strong>한국어</strong>
</p>

<p align="center">
  기존 Claude · Antigravity 구독으로 Mac을 말로 조작하는 오픈소스 앱입니다.
</p>

| 1. 말하기 | 2. 실행 | 3. 확인 |
| :---: | :---: | :---: |
| ![말하기](docs/images/voice-presence.png) | ![실행](docs/images/acting-bar.png) | ![확인](docs/images/approval-card.png) |
| `⌥Space`를 누르고 원하는 작업을 말합니다. | 화면을 보며 클릭, 입력, 웹 조작을 진행합니다. | 결제나 삭제처럼 중요한 단계에서만 멈추고 물어봅니다. |

## 설치 및 업데이트

```bash
git clone https://github.com/rnjsrntkd95/softdive.git
cd softdive
bun install
bun run install:mac
open /Applications/Softdive.app
```

`bun run install:mac`은 로그인 키체인에 로컬 서명 인증서를 1회 생성(최초 Touch ID 또는 비밀번호 확인)한 뒤 `/Applications/Softdive.app`에 설치합니다.

업데이트 시에는 아래 명령을 실행하면 macOS 권한(손쉬운 사용 · 화면 기록 · 마이크)이 유지됩니다.

```bash
git pull && bun install && bun run install:mac
```

`/Applications` 설치 없이 로컬 빌드만 하려면 `bun run build:mac`을 실행하세요.

## 초기 설정

<p align="center">
  <img src="docs/images/settings.png" width="360" alt="Softdive 설정" />
</p>

실행 후 <kbd>⌘</kbd>+<kbd>,</kbd> 설정창의 **프로바이더**에서 **Antigravity** 또는 **Claude**에 로그인합니다. 음성 입력을 위해 Gemini Live API 키(무료 티어 지원)도 함께 등록합니다.

개인 CLI 설정과 섞이지 않도록 `~/.softdive` 폴더에 분리 로그인합니다(`~/.softdive/.gemini`, `~/.softdive/.claude`). 터미널에서 로그인할 때는 아래 명령을 사용하세요.

```bash
bun run login:agy
bun run login:claude
```

`~/.softdive` 폴더를 다시 초기화하려면 `bun run setup`을 실행하세요.

## 사용법 및 단축키

| 단축키 | 동작 |
| :--- | :--- |
| <kbd>⌥</kbd> + <kbd>Space</kbd> | 길게 눌러 말하기 (작업 중 눌러서 지시 수정 가능) |
| <kbd>Esc</kbd> × 2 | 실행 중인 작업 즉시 중단 |
| <kbd>⌘</kbd> + <kbd>,</kbd> | 설정창 열기 (모델 · 추론 깊이 · 언어 · 입력 잠금) |

- **작업 중 입력 잠금 (설정 → 일반):** 기본 켜짐. 끄면 작업 중 마우스나 키보드를 건드렸을 때 잠시 멈췄다가, 손을 떼면 바뀐 화면에서 이어서 진행합니다.
- **완료 요약 · 화면 표시 닫기:** `Esc`, 클릭, 마우스 이동으로 닫습니다.
- **듀얼 모니터:** 디스플레이를 지정해 캡처·조작할 수 있습니다.

## 요구 사항

- macOS (Apple Silicon / Intel)
- Xcode Command Line Tools (`xcode-select --install`)
- [Bun](https://bun.sh)
- Antigravity CLI (`agy`) 또는 Claude Code CLI (`claude`)
- 음성 입력용 Gemini API 키 ([Google AI Studio](https://aistudio.google.com/apikey) 무료 티어 사용 가능)

## 라이선스

[Apache License 2.0](LICENSE)
