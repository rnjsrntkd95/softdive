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

릴리즈 설치 (릴리즈 태그 발행 후):

```bash
curl -fsSL https://raw.githubusercontent.com/rnjsrntkd95/softdive/main/scripts/install-release.sh | bash
open -a Softdive
```

소스 빌드 설치:

```bash
git clone https://github.com/rnjsrntkd95/softdive.git
cd softdive
bun install
bun run install:mac
open -a Softdive
```

`/Applications` 쓰기 권한이 없으면 `~/Applications/Softdive.app`에 자동 설치됩니다. 두 방식 모두 로그인 키체인에 로컬 서명 인증서를 1회 생성해 업데이트 후에도 macOS 권한(손쉬운 사용 · 화면 기록 · 마이크)이 유지됩니다.

업데이트는 메뉴바의 **업데이트 확인…** 또는 **설정 → 일반**에서 바로 진행하거나, 소스 설치 사용자는 아래 명령을 실행하세요.

```bash
git pull && bun install && bun run install:mac
```

`/Applications` 설치 없이 로컬 빌드만 하려면 `bun run build:mac`을 실행하세요.

## 초기 설정

<p align="center">
  <img src="docs/images/settings.png" width="360" alt="Softdive 설정" />
</p>

실행 후 <kbd>⌘</kbd>+<kbd>,</kbd> 설정창의 **프로바이더**에서 **Antigravity** 또는 **Claude**에 로그인합니다. 음성 입력을 위해 Gemini Live API 키(무료 티어 지원)도 함께 등록합니다.

개인 CLI 설정과 섞이지 않도록 설정 및 MCP 파일은 `~/.softdive` 폴더에 분리 저장합니다(`~/.softdive/.gemini`, `~/.softdive/.claude`). 이미 macOS 키체인에 Antigravity 또는 Claude 로그인이 되어 있다면 기존 인증을 자동으로 가져와 연결됩니다. 터미널에서 로그인할 때는 아래 명령을 사용하세요.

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
- **기억 관리 (설정 → 일반):** 기본 켜짐 (`~/.softdive/MEMORY.md`, `0600`). 최근에 끝낸 작업을 최대 50건 `~/.softdive/memory-history.json`(`0600`)에 저장합니다. 사용자가 한 말을 남기고, 앱을 껐다 켜도 "아까 그거"가 통하도록 최근 5건은 동작과 결과도 남깁니다. 비밀번호·카드번호가 나온 작업은 저장하지 않습니다. 작업 5건마다, 또는 작업 도중에 고쳐 말하면 그 작업이 끝난 직후, 사용자가 한 말만 선택한 CLI 모델로 보내 습관과 선호를 자동 정리합니다(작업 결과·AI가 고른 동작은 보내지 않음). 켜져 있을 때 저장된 기억은 선택한 CLI 프로바이더와 음성 연결 시 Google Gemini Live 컨텍스트에 포함됩니다. 설정창에서 언제든 끄기·편집·초기화(작업 이력 포함 삭제)할 수 있습니다.
- **완료 요약 · 화면 표시 닫기:** `Esc` 키나 자막의 `Esc` 버튼(또는 새 음성 명령)으로 닫습니다. 긴 요약은 카드 안에서 바로 스크롤해 볼 수 있습니다.
- **듀얼 모니터:** 디스플레이를 지정해 캡처·조작할 수 있습니다.

## 성능 비교

60초 16×16 파란 사각형 클릭 테스트([benchmarks/blue-square-test.html](benchmarks/blue-square-test.html), `bun run bench:click`으로 실행):

| 실행 방식 | 모델 | 분당 클릭 | 평균 반응 | 빗나감 |
| :--- | :--- | :---: | :---: | :---: |
| Skydive 최고 속도\* | GPT-6.1 Terra | 322 | 0.18초 | - |
| Skydive 기본\* | GPT-6.1 Terra | 210 | 0.28초 | - |
| **Softdive** | Claude Haiku 5.5 (보통) | **47** | **1.26초** | 0 |
| **Softdive** | Claude Sonnet 5.6 (보통) | **32** | **1.84초** | 0 |
| **Softdive** | Gemini Helium (보통) | **12** | **4.86초** | 0 |
| 기존 ChatGPT computer use (빠름)\* | GPT-6.1 Terra | 12 | 4.66초 | - |

Softdive 수치는 3회 측정한 중앙값입니다. \*[OpenAI Skydive 발표 글](https://openai.com/index/meet-skydive/) 기준 공개 수치입니다. 기기와 화면 크기가 달라 대략적인 비교용으로 봐 주세요.

## 요구 사항

- macOS (Apple Silicon / Intel)
- Xcode Command Line Tools (`xcode-select --install`)
- [Bun](https://bun.sh)
- Antigravity CLI (`agy`) 또는 Claude Code CLI (`claude`)
- 음성 입력용 Gemini API 키 ([Google AI Studio](https://aistudio.google.com/apikey) 무료 티어 사용 가능)

## 보안 및 개인정보

- 작업 중 화면 캡처는 선택한 AI 프로바이더(Claude 또는 Antigravity)로, 음성 입력은 Google Gemini Live로 전송됩니다. 자격 증명, 관리자 화면, 민감한 개인정보가 보이는 상태에서는 실행을 피해 주세요.
- 로컬 코어 서버(`127.0.0.1:4789`)는 실행마다 생성되는 랜덤 Bearer 토큰을 요구하며, 외부 웹사이트(교차 출처)의 HTTP 및 WebSocket 요청을 차단합니다.
- 설치 시 macOS 권한이 업데이트 후에도 유지되도록 로그인 키체인에 코드 서명 전용 자체 서명 인증서(`Softdive Local Dev`)를 생성합니다.

## 라이선스

[Apache License 2.0](LICENSE)
