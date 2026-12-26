# Softdive

> 조금 느리지만 가볍고, 알뜰하고, 안전하게 착지하는 macOS 데스크톱 제어 에이전트.

OpenAI의 **Skydive**가 초고속 자유낙하(Pro $100~$500/월)라면, **Softdive**는 **Google AI Ultra 5x (월 $40 크레딧)** 안에서 추가 과금 없이 안정적으로 동작하도록 설계된 하이브리드 데스크톱 에이전트입니다.

---

## 왜 Swift + TypeScript/Bun 인가?

1. **macOS Native Shell (`macos/` — Swift 5.4+ AppKit)**
   - `AXUIElement`(접근성 트리 1ms 검증), `CGEvent`(클릭·타이핑·단축키), 투명 클릭-스루 `OverlayHUD`, 메뉴바 앱은 Apple 네이티브 API가 가장 빠르고 안정적입니다.
   - OpenAI Skydive의 내부 모듈(`ComputerUseCore`) 역시 Swift 기반이며, Rust/Go로 FFI를 감싸는 것보다 버그가 훨씬 적습니다.
2. **Agent Core (`core/` — TypeScript on Bun)**
   - 에이전트 병목의 99%는 네트워크/모델 응답(1~2초)이므로 로컬 언어 연산 차이는 체감되지 않습니다.
   - 공식 `@google/genai` SDK(v3.12+)가 `Environment.ENVIRONMENT_DESKTOP` 컴퓨터 제어 타입을 1차로 지원하며, Bun의 네이티브 WebSocket과 타입 안전성이 우수합니다.
   - Shell ↔ Core는 로컬 WebSocket JSON 프로토콜(`ws://127.0.0.1:4789`)로 느슨하게 결합되어 있어, 추후 Go(`google.golang.org/genai`) 등으로 코어를 통째로 교체할 수도 있습니다.

---

## Skydive 대비 목표치 (Ultra 5x 기준)

| 항목 | OpenAI Skydive | Softdive 목표치 |
| :--- | :--- | :--- |
| **월 추가 비용** | $100~$500/월 | **$0** (Ultra 5x $40 크레딧 내 **$35 상한**, $30 경고) |
| **기본 / 승격 모델** | GPT-6.1 Terra | **`gemini-helium`** 기본 → 2회 무변화/AX 불일치 시 **`gemini-4-neon`** 자동 승격 |
| **스텝 지연** | ~0.2~0.5초 | **1.2~2.0초** |
| **정확도 / 안전** | OSWorld 2.1 ~74.2% | **≥ 82%** 목표 + `AXUIElement` 1ms 창 일치 검증 + 민감 작업 로컬 승인 강제 |
| **중단 반응** | Esc×2 / 마우스 이동 | **≤ 200ms** (`Esc×2` / 물리 마우스 이동 / 메뉴바 중단) |

---

## Google AI Ultra 5x ($40/월) 크레딧 연결 방법

1. Ultra 구독 계정(`@gmail.com`)으로 [Google AI Studio](https://aistudio.google.com/) 로그인
2. Billing 계정 연결 후 월간 크레딧($40/월, 12개월 누적 유효) Claim
3. 발급된 API 키를 `.env` 파일에 저장:
   ```bash
   cp .env.example .env
   # GEMINI_API_KEY=your_key_here
   ```

---

## 실행 & 빌드

### 1. 의존성 설치 및 테스트
```bash
bun install
bun run typecheck
bun test
```

### 2. 에이전트 코어 실행
API 키 없이 전체 파이프라인(오버레이·AX 검증·안전장치·비용 계산) 테스트:
```bash
bun run mock
```

실제 Gemini API(`gemini-helium` / `gemini-4-neon`)로 실행:
```bash
bun run dev
```

상태 확인: `http://127.0.0.1:4789/health`

### 3. 브라우저 정밀도 벤치마크 (오밀조밀 버튼 · 순수 캔버스 · 미니 엑셀 · 그림 그리기)
코어를 실행한 뒤 Chrome/Safari에서 **`http://127.0.0.1:4789/bench`**를 열면 별도 서버 없이 바로 4종 정밀도 테스트를 돌릴 수 있습니다.

- **오밀조밀 버튼 (DOM):** 24×24px(6×4, 간격 4px) 그리드 + 18×18px(12개, 간격 3px) 툴바
- **순수 캔버스 (Zero AX / Zero DOM):** `<canvas>`에 픽셀로만 그려 브라우저 DOM/접근성 노드가 **0개**인 순수 좌표 정밀도 측정 (`dx`, `dy`, `dist px`)
- **미니 엑셀:** `"3행 아래에 새 행을 삽입하고, 새 4행에 A='Softdive', B='35', C='통과' 입력"` 자동 PASS 판정 & 경과 시간 측정
- **그림 그리기 (`drag` / `draw_path` / `annotate_screen`):** 집·별·노드 연결 점선 가이드를 마우스 드래그로 따라 그리며 평균 경로 이탈(px) 및 가이드 커버리지(%) 자동 채점

AX 검증을 완전히 끄고 **순수 픽셀 모드**로 비교 테스트할 때:
```bash
bun run dev:no-ax   # 실제 Gemini API + AX OFF
bun run mock:no-ax  # Mock + AX OFF
```

### 4. macOS 메뉴바 앱 빌드 & 실행
```bash
bun run build:mac
open macos/build/Softdive.app
```

> 첫 실행 시 메뉴바 `Softdive` → **권한 확인 (손쉬운 사용 / 화면 녹화)**에서 권한을 허용해 주세요.
> 작업 중 언제든 **`Esc` 2회 빠르게 누르기** 또는 **마우스를 직접 움직이기**로 즉시 중단할 수 있습니다.
