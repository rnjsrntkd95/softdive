<p align="center">
  <img src="docs/images/icon.png" width="112" alt="Softdive App Icon" />
</p>

<h1 align="center">Softdive</h1>

<p align="center">
  <strong>말하면, 조용히 움직입니다.</strong><br/>
  Apple Liquid Glass 디자인으로 완성한 음성 중심 macOS 데스크톱 제어 에이전트
</p>

<p align="center">
  <code>macOS Swift AppKit</code> · <code>TypeScript / Bun</code> · <code>Gemini Live + Helium</code>
</p>

---

복잡한 채팅창 대신, 화면 위 투명한 **유리 물방울 오브** 하나만 띄워 두고 말로 시키세요.
불필요한 수다나 장황한 텍스트 없이, **행동으로 정확하고 빠르게** 끝냅니다.

### 한눈에 보는 동작

| ① 음성 호출 | ② 실행 (리퀴드 바) | ③ 안전 승인 |
| :---: | :---: | :---: |
| ![음성 호출](docs/images/voice-presence.png) | ![리퀴드 바 실행](docs/images/acting-bar.png) | ![안전 승인](docs/images/approval-card.png) |
| 목소리가 들어오면 시안-민트 코어와 동심원 파동 링이 즉시 반응합니다. | 원이 정중앙에서 리퀴드 바로 늘어나며 조용히 작업을 처리합니다. | 결제·삭제 등 되돌릴 수 없는 순간에만 깔끔한 승인 카드를 띄웁니다. |

<p align="center">
  <img src="docs/images/settings.png" width="380" alt="Softdive 설정창" />
</p>

---

### 핵심 특징

- **0% 텍스트 · 무음 액션 경험** — 음성으로 명령하면 추임새나 설명 없이 즉시 실행하고, 완료 시 에메랄드-민트 완료 스윕으로 조용히 알립니다. 질문이나 오류일 때만 짧게 답합니다.
- **빠른 속도 & 알뜰한 비용** — 무료 티어 음성 분리(`$0`), 브라우저 DOM 고속 배치 + Vision 폴백, Epoch 프롬프트 캐시(`~80%`)로 **월 `$40` 크레딧** 안에서 넉넉하게 오래 실행됩니다.
- **3계층 안전장치 & 버튼명 음성 승인** — 비밀번호·결제·삭제·보호 도메인 자동 일시정지, `$1.00 / 100턴` 연장 체크포인트, 화면 버튼명(`"승인"` / `"중단"`) 그대로 음성 승인, 언제든 `Esc×2` 또는 마우스 이동으로 즉시 중단합니다.
- **네이티브 macOS 완성도** — Swift AppKit 메뉴바 앱, macOS 키체인 암호화 저장, `⌘,` 리퀴드 글래스 설정창, 앱 실행 시 코어 자동 기동을 모두 기본 지원합니다.

---

### 단축키

| 단축키 | 동작 |
| :--- | :--- |
| <kbd>⌥</kbd> + <kbd>Space</kbd> | 길게 눌러 말하기 (Push-to-Talk) |
| <kbd>⌥</kbd> + <kbd>⇧</kbd> + <kbd>Space</kbd> | 항상 듣기 모드 토글 (무음 시 `$0/분` 자동 절전) |
| <kbd>Esc</kbd> × 2 또는 마우스 이동 | 진행 중인 작업 즉시 중단 |
| <kbd>⌘</kbd> + <kbd>,</kbd> | 설정창 열기 (API 키 · 예산 한도 · 권한) |

---

### 빠른 시작

```bash
# 1. 의존성 설치
bun install

# 2. macOS 앱 빌드 & 실행 (코어는 앱이 자동으로 띄웁니다)
bun run build:mac
open macos/build/Softdive.app
```

3. <kbd>⌘</kbd>+<kbd>,</kbd> 설정창에서 **Gemini API 키**를 입력하고(키체인 암호화 저장), 필요 시 **무료 티어 음성(Live) 키**를 별도로 등록하세요.

> 개발/테스트: `bun run typecheck` · `bun test` · `bun run mock` (API 키 없이 Mock 실행)

---

### 아키텍처

```text
macos/  (Swift AppKit · WKWebView Liquid Glass · CGEvent · AXUIElement · Keychain)
   ↕  ws://127.0.0.1:4789
core/   (TypeScript on Bun · Gemini Live + Helium · DOM Hybrid · Epoch Compaction · Safety Guard)
```

- `macos/ui/presence.html` · `macos/ui/settings.html` — 투명 플로팅 오브/바 및 설정 UI
- `core/src/gemini.ts` · `core/src/live.ts` — Vision/DOM 실행 에이전트 및 실시간 음성 라우터
- `core/src/safety.ts` · `core/src/budget.ts` — 3계층 안전 가드 및 월/작업 예산 체크포인트
