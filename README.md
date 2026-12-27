<p align="center">
  <img src="docs/images/icon.png" width="112" alt="Softdive App Icon" />
</p>

<h1 align="center">Softdive</h1>

<p align="center">
  <strong>조금 느려도, 훨씬 오래 씁니다.</strong><br/>
  월 $40 크레딧 안에서 매일 부담 없이 오래 쓰는 Apple Liquid Glass 음성 macOS 에이전트
</p>

<p align="center">
  <code>macOS Swift AppKit</code> · <code>TypeScript / Bun</code> · <code>Gemini Live + Helium</code>
</p>

---

초고속 자유낙하에 월 수백 달러를 태우는 대신, **Softdive**는 한두 초의 여유와 바꾼 **압도적인 유지력**에 집중합니다.
화면 위 작은 **유리 물방울 오브** 하나로 가볍게 부르고, 비용 걱정 없이 매일 오래 맡기세요.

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

- **조금 느려도 훨씬 오래 쓰는 구조** — 무료 티어 음성 분리(`$0`), Epoch 프롬프트 캐시(`~80%`), 아웃풋 토큰 압축, 브라우저 DOM 고속 배치로 추가 과금 없이 월 `$40` 크레딧 안에서 넉넉하게 오래 씁니다.
- **긴 작업도 끊기지 않는 컨텍스트 관리** — `16턴 → 3턴` Epoch 압축으로 100턴이 넘어가도 캐시 효율과 정확도를 유지하고, `$1.00 / 100턴` 체크포인트에서 확인 후 이어서 실행합니다.
- **방해 없는 Liquid Glass 음성 UX** — 복잡한 채팅창 없이 유리 물방울 오브와 리퀴드 바만으로 상태를 표현하고, 필요할 때만 답합니다.
- **3계층 안전장치 & 네이티브 macOS 완성도** — 결제·삭제·비밀번호 자동 확인, 버튼명(`"승인"` / `"중단"`) 음성 승인, `Esc×2`·마우스 즉시 중단, 키체인 암호화 저장과 자동 코어 기동을 기본 지원합니다.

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
