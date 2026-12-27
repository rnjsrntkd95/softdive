export interface DomSelectOption {
  value: string;
  label: string;
  selected?: boolean;
}

export interface DomElementSnapshot {
  ref: string;
  tag: string;
  role?: string;
  text: string;
  id?: string;
  name?: string;
  type?: string;
  value?: string;
  checked?: boolean;
  context?: string;
  options?: DomSelectOption[];
  disabled?: boolean;
  selector: string;
}

export interface DomSnapshot {
  url: string;
  title: string;
  textSummary: string;
  elements: DomElementSnapshot[];
  hasInteractiveCanvas: boolean;
}

export type DomMatchRole = "input" | "search" | "button" | "link" | "select" | "any";

export interface DomAction {
  op:
    | "click"
    | "fill"
    | "select"
    | "press"
    | "goto"
    | "scroll"
    | "scroll_collect"
    | "wait"
    | "wait_for";
  ref?: string;
  value?: string;
  key?: string;
  url?: string;
  direction?: "down" | "up";
  amount?: number;
  durationMs?: number;
  matchText?: string;
  matchRole?: DomMatchRole;
  times?: number;
  timeoutMs?: number;
  intent: string;
}

export interface DomBatchResult {
  ok: boolean;
  executed: number;
  total: number;
  failedStepIndex?: number;
  error?: string;
  collectedText?: string;
  snapshot: DomSnapshot;
}

export interface DomBridge {
  isAvailable(activeApp: string): Promise<boolean>;
  captureSnapshot(options?: { allowAutoCreate?: boolean }): Promise<DomSnapshot>;
  executeBatch(actions: DomAction[]): Promise<DomBatchResult>;
  releaseControl?(): Promise<void>;
}

export function isVisualCanvasPrompt(prompt: string): boolean {
  return /그림|그려|드로잉|캔버스|스케치|오밀조밀|순수\s*캔버스|\b2048\b|게임|game|draw|canvas|sketch/i.test(
    prompt,
  );
}

export function shouldAutoCreateDomSpace(prompt: string): boolean {
  if (/현재\s*열려|지금\s*화면|이\s*페이지|이\s*화면|현재\s*페이지|current\s+page|this\s+page/i.test(prompt)) {
    return false;
  }
  return /https?:\/\/|위키|스레드|threads|유튜브|youtube|네이버|naver|구글|google|검색|열어|접속|이동|찾아/i.test(
    prompt,
  );
}

export function computeDomFingerprint(snap: DomSnapshot): string {
  const elParts = snap.elements.map(
    (el) =>
      `${el.ref}|${el.tag}|${el.text}|${el.value ?? ""}|${el.checked === undefined ? "" : el.checked ? "1" : "0"}|${el.disabled ? "1" : "0"}`,
  );
  return `${snap.url}\n${snap.textSummary}\n${elParts.join("\n")}`;
}

export function formatDomSnapshotForPrompt(snap: DomSnapshot): string {
  const lines: string[] = [];
  lines.push(`[DOM Snapshot] ${snap.title || "(untitled)"} (${snap.url})`);
  if (snap.hasInteractiveCanvas) {
    lines.push("NOTE: Page contains a visible large <canvas> element.");
  }

  const trimmedSummary = snap.textSummary.trim().slice(0, 2000);
  if (trimmedSummary) {
    lines.push("## Visible Text");
    lines.push(trimmedSummary);
  }

  lines.push(`## Interactive Elements (${snap.elements.length})`);
  for (const el of snap.elements) {
    const parts: string[] = [`${el.ref} <${el.tag}${el.type ? ` type=${el.type}` : ""}>`];
    if (el.role && el.role !== el.tag) parts.push(`role=${el.role}`);
    if (el.text) parts.push(`"${el.text}"`);
    if (el.context) parts.push(`ctx="${el.context}"`);
    if (el.value !== undefined && el.value !== "") parts.push(`val="${el.value}"`);
    if (el.checked !== undefined) parts.push(`checked=${el.checked ? "true" : "false"}`);
    if (el.disabled) parts.push("(disabled)");
    if (el.options && el.options.length > 0) {
      const optText = el.options
        .map((o) => `${o.value}="${o.label}"${o.selected ? "*" : ""}`)
        .join(", ");
      parts.push(`options=[${optText}]`);
    }
    lines.push(parts.join(" "));
  }
  return lines.join("\n");
}

const CAPTURE_SNAPSHOT_FN = `function __sdCaptureSnapshot() {
  document.querySelectorAll("[data-sd-ref]").forEach((n) => n.removeAttribute("data-sd-ref"));

  function isVisible(el) {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function cssEscape(str) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(str);
    return String(str).replace(/[^a-zA-Z0-9_-]/g, "\\\\$&");
  }

  function buildSelector(el, ref) {
    if (el.id) return "#" + cssEscape(el.id);

    const tr = el.closest("tr");
    const tbody = el.closest("tbody");
    if (tr && tbody) {
      const rowIdx = Array.prototype.indexOf.call(tbody.children, tr) + 1;
      const tag = el.tagName.toLowerCase();
      const sameTags = Array.from(tr.querySelectorAll(tag));
      const tagIdx = sameTags.indexOf(el) + 1;
      const tbodyPrefix = tbody.id
        ? "#" + cssEscape(tbody.id)
        : tbody.closest("table")?.id
          ? "#" + cssEscape(tbody.closest("table").id) + " tbody"
          : "tbody";
      if (rowIdx > 0 && tagIdx > 0) {
        return tbodyPrefix + " > tr:nth-child(" + rowIdx + ") " + tag + ":nth-of-type(" + tagIdx + ")";
      }
    }

    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 5) {
      if (cur.id) {
        parts.unshift("#" + cssEscape(cur.id));
        break;
      }
      const tag = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const siblings = Array.from(parent.children).filter((s) => s.tagName === cur.tagName);
      const idx = siblings.indexOf(cur) + 1;
      parts.unshift(siblings.length > 1 ? tag + ":nth-of-type(" + idx + ")" : tag);
      cur = parent;
    }
    return parts.length > 0 ? parts.join(" > ") : '[data-sd-ref="' + ref + '"]';
  }

  function getContext(el, ownText) {
    if (el.id) {
      const lbl = document.querySelector('label[for="' + cssEscape(el.id) + '"]');
      if (lbl) {
        const t = (lbl.textContent || "").replace(/\\s+/g, " ").trim();
        if (t) return t.slice(0, 80);
      }
    }
    const wrapLabel = el.closest("label");
    if (wrapLabel) {
      const clone = wrapLabel.cloneNode(true);
      clone.querySelectorAll("input,select,textarea,button").forEach((n) => n.remove());
      const t = (clone.textContent || "").replace(/\\s+/g, " ").trim();
      if (t) return t.slice(0, 80);
    }
    const tr = el.closest("tr");
    if (tr) {
      const cells = Array.from(tr.querySelectorAll("th,td"))
        .map((c) => (c.textContent || "").replace(/\\s+/g, " ").trim())
        .filter((t) => t && t !== ownText);
      if (cells.length > 0) return cells.join(" | ").slice(0, 120);
    }
    return "";
  }

  const selectorQuery = 'button, input, select, textarea, a[href], [role="button"], [role="tab"], [role="checkbox"], [role="radio"], [role="combobox"], [contenteditable="true"]';
  const nodes = Array.from(document.querySelectorAll(selectorQuery)).filter(isVisible).slice(0, 80);
  const elements = [];

  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const ref = "@e" + (i + 1);
    el.setAttribute("data-sd-ref", ref);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") || undefined;
    const type = el.getAttribute("type") || undefined;
    const id = el.id || undefined;
    const name = el.getAttribute("name") || undefined;
    const disabled = Boolean(el.disabled);
    const isContentEditable = el.getAttribute("contenteditable") === "true";

    let text = "";
    if (tag === "input" || tag === "textarea") {
      text = (el.getAttribute("aria-label") || el.getAttribute("placeholder") || "").trim();
    } else if (tag === "select" || isContentEditable) {
      text = (el.getAttribute("aria-label") || "").trim();
    } else {
      text = (el.getAttribute("aria-label") || el.textContent || "").replace(/\\s+/g, " ").trim();
    }
    text = text.slice(0, 80);

    let value = undefined;
    if (tag === "input" || tag === "textarea" || tag === "select") {
      value = String(el.value ?? "").slice(0, 120);
    } else if (isContentEditable) {
      value = String(el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
    }

    let checked = undefined;
    if (tag === "input" && (type === "checkbox" || type === "radio")) {
      checked = Boolean(el.checked);
    } else if (role === "checkbox" || role === "radio") {
      checked = el.getAttribute("aria-checked") === "true";
    }

    let options = undefined;
    if (tag === "select") {
      options = Array.from(el.options || []).slice(0, 30).map((o) => ({
        value: String(o.value ?? ""),
        label: String((o.textContent || "").trim()),
        selected: Boolean(o.selected),
      }));
    }

    const context = getContext(el, text) || undefined;
    elements.push({
      ref,
      tag,
      role,
      text,
      id,
      name,
      type,
      value,
      checked,
      context,
      options,
      disabled,
      selector: buildSelector(el, ref),
    });
  }

  const activePanel =
    document.querySelector(".tab-panel.active") ||
    document.querySelector("main") ||
    document.body;
  const textSummary = String(activePanel?.innerText || "")
    .replace(/[ \\t]+/g, " ")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim()
    .slice(0, 2000);

  const hasInteractiveCanvas = Array.from(document.querySelectorAll("canvas")).some((c) => {
    if (!isVisible(c)) return false;
    const r = c.getBoundingClientRect();
    return r.width >= 100 && r.height >= 100;
  });

  return {
    url: location.href,
    title: document.title || "",
    textSummary,
    elements,
    hasInteractiveCanvas,
  };
}`;

export class EgoBrowserDomBridge implements DomBridge {
  private spaceName: string;
  private readonly pageLabel: string;
  private lastRefMap = new Map<string, DomElementSnapshot>();

  constructor(options: { spaceName: string; pageLabel?: string }) {
    this.spaceName = options.spaceName.trim() || "auto";
    this.pageLabel = options.pageLabel?.trim() || "p1";
  }

  public setSpaceName(name: string): void {
    this.spaceName = name.trim() || "auto";
  }

  public getSpaceName(): string {
    return this.spaceName;
  }

  public async isAvailable(activeApp: string): Promise<boolean> {
    return activeApp.toLowerCase().includes("ego");
  }

  public getLastElement(ref?: string): DomElementSnapshot | undefined {
    if (!ref) return undefined;
    return this.lastRefMap.get(ref);
  }

  private rememberSnapshot(snapshot: DomSnapshot): DomSnapshot {
    const next = new Map<string, DomElementSnapshot>();
    for (const el of snapshot.elements) {
      next.set(el.ref, el);
    }
    this.lastRefMap = next;
    return snapshot;
  }

  private buildAcquireHeader(allowAutoCreate = false): string {
    return `
const REQUESTED_SPACE = ${JSON.stringify(this.spaceName)};
const ALLOW_AUTO_CREATE = ${JSON.stringify(allowAutoCreate)};
const PAGE_LABEL = ${JSON.stringify(this.pageLabel)};
const spaces = await listTaskSpaces();
let existing = null;
if (REQUESTED_SPACE && REQUESTED_SPACE !== "auto") {
  existing = spaces.find((s) => s.name === REQUESTED_SPACE) || null;
}
if (!existing) {
  existing = spaces.find((s) => s.createdBy === "agent" && s.name && s.id !== 0) || null;
}
let task;
if (!existing) {
  if (ALLOW_AUTO_CREATE) {
    const targetName = REQUESTED_SPACE && REQUESTED_SPACE !== "auto" ? REQUESTED_SPACE : "softdive";
    const named = spaces.find((s) => s.name === targetName && s.id !== 0);
    if (named) {
      task = named.state === "finished" ? await claimTaskSpace(targetName) : await useTaskSpace(targetName);
    } else {
      task = await createTaskSpace(targetName);
    }
  } else {
    throw new Error("No eligible agent task space found for: " + (REQUESTED_SPACE || "auto"));
  }
} else {
  const TARGET_SPACE = existing.name;
  if (existing.ownership === "agentDelegatedToUser" || existing.ownership === "user") {
    task = await takeOverTaskSpace(TARGET_SPACE);
  } else if (existing.state === "finished") {
    task = await claimTaskSpace(TARGET_SPACE);
  } else {
    task = await useTaskSpace(TARGET_SPACE);
  }
}
const tabs = await task.tabs();
const activeTab =
  tabs.find((t) => t.active && t.label) ||
  tabs.find((t) => t.label === PAGE_LABEL) ||
  tabs.find((t) => t.label);
const page = task.page(activeTab ? activeTab.label : PAGE_LABEL);
`;
  }

  private async runEgoScript<T>(script: string, timeoutMs = 15_000): Promise<T> {
    const proc = Bun.spawn(["ego-browser", "nodejs"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // Already exited
      }
    }, timeoutMs);

    try {
      proc.stdin.write(script);
      proc.stdin.end();
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      const lines = stdout.split(/\r?\n/);
      let jsonLine: string | undefined;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith("__SD_JSON__:")) {
          jsonLine = lines[i].slice("__SD_JSON__:".length);
          break;
        }
      }

      if (exitCode !== 0 || !jsonLine) {
        throw new Error(
          `ego-browser failed (code=${exitCode}): ${(stderr || stdout).trim().slice(0, 400)}`,
        );
      }

      return JSON.parse(jsonLine) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  public async captureSnapshot(options?: { allowAutoCreate?: boolean }): Promise<DomSnapshot> {
    const script = `
${this.buildAcquireHeader(Boolean(options?.allowAutoCreate))}
const snap = await page.evaluate(() => {
  ${CAPTURE_SNAPSHOT_FN}
  return __sdCaptureSnapshot();
});
console.log("__SD_JSON__:" + JSON.stringify(snap));
`;
    const snap = await this.runEgoScript<DomSnapshot>(script);
    return this.rememberSnapshot(snap);
  }

  public async executeBatch(actions: DomAction[]): Promise<DomBatchResult> {
    const resolved = actions.map((a) => {
      const el = a.ref ? this.lastRefMap.get(a.ref) : undefined;
      return {
        op: a.op,
        ref: a.ref ?? "",
        selector: el?.selector ?? (a.ref ? `[data-sd-ref="${a.ref}"]` : ""),
        value: a.value ?? "",
        key: a.key ?? "Enter",
        url: a.url ?? "",
        direction: a.direction ?? "down",
        amount: typeof a.amount === "number" ? a.amount : 650,
        durationMs: typeof a.durationMs === "number" ? a.durationMs : 500,
        matchText: a.matchText ?? "",
        matchRole: a.matchRole ?? "any",
        times: typeof a.times === "number" ? a.times : 2,
        timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : 3500,
      };
    });

    const script = `
${this.buildAcquireHeader()}
const ACTIONS = ${JSON.stringify(resolved)};
let executed = 0;
let errMsg = null;
const collectedLines = [];
const collectedSet = new Set();

function pushCollected(raw) {
  const parts = String(raw || "")
    .split(/\\n+/)
    .map((s) => s.replace(/\\s+/g, " ").trim())
    .filter((s) => s.length >= 6);
  for (const p of parts) {
    if (collectedSet.has(p)) continue;
    collectedSet.add(p);
    collectedLines.push(p);
    if (collectedLines.join("\\n").length >= 2500) break;
  }
}

async function resolveSemantic(matchText, matchRole) {
  return await page.evaluate(({ mText, mRole }) => {
    document.querySelectorAll("[data-sd-dyn]").forEach((n) => n.removeAttribute("data-sd-dyn"));

    function isVis(el) {
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }

    function labelOf(el) {
      return [
        el.getAttribute("aria-label") || "",
        el.getAttribute("placeholder") || "",
        el.getAttribute("title") || "",
        el.textContent || "",
      ]
        .join(" ")
        .replace(/\\s+/g, " ")
        .trim();
    }

    const q = mRole === "input"
      ? 'input, textarea, [contenteditable="true"]'
      : mRole === "button"
        ? 'button, [role="button"], input[type="submit"], input[type="button"]'
        : mRole === "link"
          ? 'a[href]'
          : mRole === "select"
            ? 'select, [role="combobox"]'
            : mRole === "search"
              ? 'input[type="search"], input[name*="search" i], input[placeholder*="검색" i], input[placeholder*="search" i], input[aria-label*="검색" i], input[aria-label*="search" i], [role="search"] input, button[aria-label*="검색" i], button[aria-label*="search" i], a[aria-label*="검색" i], a[aria-label*="search" i], a[href*="/search"]'
              : 'button, input, select, textarea, a[href], [role="button"], [role="tab"], [role="combobox"], [contenteditable="true"]';

    let candidates = Array.from(document.querySelectorAll(q)).filter(isVis);
    if (mRole === "search" && candidates.length === 0) {
      candidates = Array.from(document.querySelectorAll('button, a[href], [role="button"], [role="link"]'))
        .filter(isVis)
        .filter((el) => /search|검색/i.test(labelOf(el)));
    }
    if (mRole === "search" && candidates.length > 0) {
      const inputs = candidates.filter((el) => el.tagName.toLowerCase() === "input" || el.tagName.toLowerCase() === "textarea");
      if (inputs.length > 0) candidates = inputs;
    }

    const needle = String(mText || "").trim().toLowerCase();
    let hit = null;
    if (needle) {
      hit = candidates.find((el) => labelOf(el).toLowerCase() === needle) || null;
      if (!hit) {
        hit = candidates.find((el) => labelOf(el).toLowerCase().includes(needle)) || null;
      }
      if (!hit) {
        const all = Array.from(document.querySelectorAll('button, input, select, textarea, a[href], [role="button"], [role="tab"]')).filter(isVis);
        hit = all.find((el) => labelOf(el).toLowerCase().includes(needle)) || null;
      }
    } else if (candidates.length > 0) {
      hit = candidates[0];
    }

    if (!hit) return null;
    hit.setAttribute("data-sd-dyn", "1");
    return '[data-sd-dyn="1"]';
  }, { mText: matchText || "", mRole: matchRole || "any" });
}

async function resolveTarget(act) {
  if (act.matchText || (act.matchRole && act.matchRole !== "any")) {
    const sem = await resolveSemantic(act.matchText, act.matchRole);
    if (sem) return sem;
  }
  if (!act.ref && !act.selector) return null;
  const info = await page.evaluate(({ ref, selector }) => {
    const byRef = ref ? document.querySelector('[data-sd-ref="' + ref + '"]') : null;
    if (byRef) return '[data-sd-ref="' + ref + '"]';
    const bySel = selector ? document.querySelector(selector) : null;
    if (bySel) return selector;
    return null;
  }, { ref: act.ref, selector: act.selector });
  return info;
}

for (const act of ACTIONS) {
  try {
    if (act.op === "goto") {
      const url = String(act.url || "").trim();
      if (!/^https?:\\/\\//i.test(url)) {
        errMsg = "invalid_url:" + url;
        break;
      }
      await page.goto(url);
      await new Promise((r) => setTimeout(r, 350));
      executed += 1;
      continue;
    }
    if (act.op === "wait_for") {
      const timeoutMs = Math.min(5000, Math.max(300, Math.round(Number(act.timeoutMs) || 3500)));
      const startWait = Date.now();
      let found = false;
      while (Date.now() - startWait <= timeoutMs) {
        if (act.matchRole && act.matchRole !== "any") {
          const sem = await resolveSemantic(act.matchText, act.matchRole);
          if (sem) {
            found = true;
            break;
          }
        } else if (act.matchText) {
          const sem = await resolveSemantic(act.matchText, "any");
          const hasText = sem
            ? true
            : await page.evaluate((needle) => {
                return String(document.body?.innerText || "").toLowerCase().includes(needle);
              }, act.matchText.toLowerCase());
          if (hasText) {
            found = true;
            break;
          }
        } else {
          found = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!found) {
        errMsg = "wait_for_timeout:" + (act.matchText || act.matchRole || "target");
        break;
      }
      executed += 1;
      continue;
    }
    if (act.op === "scroll" || act.op === "scroll_collect") {
      const dir = act.direction === "up" ? -1 : 1;
      const total = Math.max(120, Math.min(3000, Number(act.amount) || 650));
      const cycles = act.op === "scroll_collect" ? Math.max(1, Math.min(5, Math.round(Number(act.times) || 2))) : 1;
      const readVisible = async () => {
        const text = await page.evaluate(() => {
          const articles = Array.from(document.querySelectorAll('[role="article"], article'));
          if (articles.length > 0) {
            return articles
              .slice(0, 15)
              .map((a) => String(a.innerText || "").trim())
              .filter(Boolean)
              .join("\\n");
          }
          const main = document.querySelector("main") || document.querySelector(".tab-panel.active") || document.body;
          return String(main?.innerText || "").slice(0, 2200);
        });
        pushCollected(text);
      };
      if (act.op === "scroll_collect") {
        await readVisible();
      }
      const chunk = Math.round((total * dir) / 3);
      for (let c = 0; c < cycles; c++) {
        for (let i = 0; i < 3; i++) {
          await page.evaluate((dy) => {
            window.scrollBy({ top: dy, behavior: "smooth" });
          }, chunk);
          await new Promise((r) => setTimeout(r, 120));
        }
        if (act.op === "scroll_collect") {
          await new Promise((r) => setTimeout(r, 220));
          await readVisible();
        }
      }
      executed += 1;
      continue;
    }
    if (act.op === "wait") {
      const ms = Math.min(2000, Math.max(100, Math.round(Number(act.durationMs) || 500)));
      await new Promise((r) => setTimeout(r, ms));
      executed += 1;
      continue;
    }
    if (act.op === "press") {
      const keyMap = {
        left: "ArrowLeft",
        right: "ArrowRight",
        down: "ArrowDown",
        up: "ArrowUp",
      };
      const rawKey = String(act.key || "Enter").trim();
      const normKey = keyMap[rawKey.toLowerCase()] || rawKey;
      const beforeUrl = await page.evaluate(() => location.href);
      await page.keyboard.press(normKey);
      if (normKey.toLowerCase() === "enter") {
        await new Promise((r) => setTimeout(r, 350));
        const afterUrl = await page.evaluate(() => location.href);
        if (afterUrl !== beforeUrl) {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      executed += 1;
      continue;
    }
    const target = await resolveTarget(act);
    if (!target) {
      errMsg = "element_not_found:" + (act.ref || act.matchText || act.matchRole || act.selector);
      break;
    }
    if (act.op === "click") {
      const beforeUrl = await page.evaluate(() => location.href);
      try {
        await page.click(target, { timeout: 1200 });
      } catch (clickErr) {
        const msg = clickErr instanceof Error ? clickErr.message : String(clickErr);
        if (/intercepts pointer events|timed out/i.test(msg)) {
          const fallback = await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) return { ok: false, reason: "missing" };
            const rect = el.getBoundingClientRect();
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            const topEl = document.elementFromPoint(cx, cy);
            if (topEl) {
              const modal = topEl.closest('[role="dialog"], [aria-modal="true"], dialog[open]');
              if (modal && !modal.contains(el)) {
                return { ok: false, reason: "blocked_by_modal" };
              }
              const tr = topEl.getBoundingClientRect();
              const isFullBackdrop =
                tr.width >= window.innerWidth * 0.6 &&
                tr.height >= window.innerHeight * 0.6 &&
                !topEl.contains(el);
              if (isFullBackdrop) {
                return { ok: false, reason: "blocked_by_modal" };
              }
            }
            const clickable = el.closest('a, button, [role="button"], [role="tab"]') || el;
            clickable.click();
            return { ok: true, reason: "js_click_fallback" };
          }, target);
          if (!fallback.ok) {
            errMsg = fallback.reason + ":" + (act.ref || act.matchText || target);
            break;
          }
        } else {
          throw clickErr;
        }
      }
      const afterUrl = await page.evaluate(() => location.href);
      if (afterUrl !== beforeUrl) {
        await new Promise((r) => setTimeout(r, 350));
      }
    } else if (act.op === "fill") {
      try {
        await page.fill(target, act.value);
      } catch {
        await page.click(target);
        await page.keyboard.paste(act.value);
      }
    } else if (act.op === "select") {
      let selected = false;
      try {
        await page.selectOption(target, act.value);
        selected = true;
      } catch {
        selected = await page.evaluate(({ sel, val }) => {
          const el = document.querySelector(sel);
          if (!el || el.tagName.toLowerCase() !== "select") return false;
          const opts = Array.from(el.options || []);
          const hit = opts.find((o) => o.value === val || (o.textContent || "").trim() === val);
          if (!hit) return false;
          el.value = hit.value;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }, { sel: target, val: act.value });
      }
      if (!selected) {
        errMsg = "select_option_not_found:" + act.value;
        break;
      }
    } else {
      errMsg = "unsupported_dom_op:" + act.op;
      break;
    }
    executed += 1;
  } catch (e) {
    errMsg = e instanceof Error ? e.message : String(e);
    break;
  }
}

const collectedText = collectedLines.join("\\n").slice(0, 2500);
const snapshot = await page.evaluate(() => {
  ${CAPTURE_SNAPSHOT_FN}
  return __sdCaptureSnapshot();
});
console.log("__SD_JSON__:" + JSON.stringify({
  ok: errMsg === null,
  executed,
  total: ACTIONS.length,
  failedStepIndex: errMsg ? executed : undefined,
  error: errMsg || undefined,
  collectedText: collectedText || undefined,
  snapshot,
}));
`;

    const res = await this.runEgoScript<DomBatchResult>(script, 30_000);
    this.rememberSnapshot(res.snapshot);
    return res;
  }

  public async releaseControl(): Promise<void> {
    const script = `
const REQUESTED_SPACE = ${JSON.stringify(this.spaceName)};
try {
  const spaces = await listTaskSpaces();
  const existing =
    REQUESTED_SPACE && REQUESTED_SPACE !== "auto"
      ? spaces.find((s) => s.name === REQUESTED_SPACE)
      : spaces.find((s) => s.createdBy === "agent" && s.name && s.id !== 0);
  if (existing && existing.ownership === "agent") {
    const task = await useTaskSpace(existing.name);
    await task.handOff("Softdive DOM task complete");
  }
} catch {
  // Ignore if already handed off or closed
}
console.log("__SD_JSON__:" + JSON.stringify({ ok: true }));
`;
    try {
      await this.runEgoScript<{ ok: boolean }>(script, 8_000);
    } catch {
      // Never break task completion on handOff cleanup failure
    }
  }
}
