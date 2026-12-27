<p align="center">
  <img src="docs/images/icon.png" width="112" alt="Softdive" />
</p>

<h1 align="center">Softdive</h1>

<p align="center">
  <strong>조금 느려도, 훨씬 오래 씁니다.</strong><br/>
  추가 과금 없이, 무료 API 크레딧 안에서 매일 쓰는 macOS 음성 에이전트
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

- **부담 없이 매일 오래** — 추가 요금 없이 매달 주어지는 무료 API 크레딧 안에서 넉넉하게 쓸 수 있습니다.
- **시선을 방해하지 않는 디자인** — 복잡한 채팅창이나 긴 글 없이, 작은 유리 물방울 오브와 리퀴드 바만으로 상태를 보여줍니다.
- **긴 작업도 안심하고** — 중간 확인과 예산 한도, 언제든 `"승인"` / `"중단"` 한마디 또는 `Esc` 두 번으로 바로 제어할 수 있습니다.
- **가볍고 안전한 설정** — API 키는 macOS 키체인에 안전하게 저장되고, 깔끔한 설정창 하나로 한도와 권한을 한눈에 관리합니다.

<p align="center">
  <img src="docs/images/settings.png" width="380" alt="Softdive 설정창" />
</p>

---

### 단축키

| 단축키 | 동작 |
| :--- | :--- |
| <kbd>⌥</kbd> + <kbd>Space</kbd> | 길게 눌러 말하기 |
| <kbd>⌥</kbd> + <kbd>⇧</kbd> + <kbd>Space</kbd> | 항상 듣기 켜기 / 끄기 |
| <kbd>Esc</kbd> × 2 또는 마우스 이동 | 작업 즉시 중단 |
| <kbd>⌘</kbd> + <kbd>,</kbd> | 설정창 열기 |

---

### 시작하기

```bash
bun install
bun run build:mac
open macos/build/Softdive.app
```

실행 후 <kbd>⌘</kbd>+<kbd>,</kbd> 설정창에서 API 키를 입력하면 바로 사용할 수 있습니다.
