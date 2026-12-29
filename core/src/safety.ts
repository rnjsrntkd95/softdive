import type { AXElementInfo } from "./protocol.ts";

export type SafetySource =
  | "model_safety_decision"
  | "model_risk"
  | "mechanical_credential"
  | "mechanical_command"
  | "protected_domain";

export interface SafetyContext {
  domElementType?: string;
  currentUrl?: string;
  protectedDomains?: string[];
}

export interface SafetyEvaluation {
  requiresApproval: boolean;
  reason?: string;
  source?: SafetySource;
  hasModelSafetyDecision?: boolean;
}

export function hasSafetyDecision(args: Record<string, unknown>): boolean {
  const sd = args.safety_decision;
  if (typeof sd === "string") return sd.trim().length > 0;
  return Boolean(sd && typeof sd === "object");
}

// Layer 1: read-only / non-mutating capabilities never require confirmation
// unless the model explicitly declares safety_decision or risk: "irreversible".
const READ_ONLY_ACTIONS = new Set([
  "scroll",
  "scroll_at",
  "scroll_document",
  "move",
  "hover_at",
  "move_cursor",
  "wait",
  "wait_5_seconds",
  "annotate_screen",
  "dom_scroll",
  "dom_scroll_collect",
  "dom_wait",
  "dom_wait_for",
  "dom_goto",
]);

// Layer 3: minimal mechanical patterns applied ONLY to literal typed/key input
// (never to natural-language `intent` or `description` strings).
const MECHANICAL_COMMAND_PATTERNS: RegExp[] = [
  /\brm\s+-[a-z]*r[a-z]*f\b/i,
  /\brm\s+-rf\b/i,
  /\bsudo\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\btccutil\b/i,
  /\bdrop\s+table\b/i,
  /\bmkfs\b/i,
  /\bdiskutil\s+erase/i,
];

function matchesProtectedDomain(
  rawUrl: string | undefined,
  protectedDomains: string[] | undefined,
): string | null {
  if (!rawUrl || !protectedDomains || protectedDomains.length === 0) return null;
  let hostname = "";
  try {
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl.trim()) ? rawUrl : `https://${rawUrl.trim()}`;
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!hostname) return null;
  for (const rawEntry of protectedDomains) {
    const entry = rawEntry.trim().toLowerCase().replace(/^\.+/, "");
    if (!entry) continue;
    if (hostname === entry || hostname.endsWith(`.${entry}`)) {
      return hostname;
    }
  }
  return null;
}

/**
 * 3-Layer Structural Safety Model:
 * 1. Capability tier: read-only operations skip confirmation checks.
 * 2. Semantic risk: model-declared `safety_decision` / `risk: "irreversible"`.
 * 3. Mechanical hard guards: password fields, destructive shell input, and
 *    user-configured protected domains (zero natural-language keyword regexes).
 */
export function evaluateActionSafety(
  actionName: string,
  args: Record<string, unknown>,
  axInfo?: AXElementInfo,
  ctx?: SafetyContext,
): SafetyEvaluation {
  const modelSafety = hasSafetyDecision(args);

  // Layer 2a: Gemini Computer Use built-in safety_decision
  const rawSd = args.safety_decision;
  if (rawSd && typeof rawSd === "object") {
    const sd = rawSd as { decision?: unknown; explanation?: unknown };
    if (sd.decision === "require_confirmation") {
      const explanation =
        typeof sd.explanation === "string" && sd.explanation.trim().length > 0
          ? sd.explanation.trim()
          : "";
      return {
        requiresApproval: true,
        reason: explanation
          ? `Gemini 안전 확인: ${explanation}`
          : "Gemini 안전 확인 요청",
        source: "model_safety_decision",
        hasModelSafetyDecision: true,
      };
    }
  }

  // Layer 2b: Structured semantic risk declared by model (DOM / batch actions)
  if (args.risk === "irreversible") {
    const riskReason =
      typeof args.risk_reason === "string" && args.risk_reason.trim().length > 0
        ? args.risk_reason.trim()
        : "";
    return {
      requiresApproval: true,
      reason: riskReason || "되돌릴 수 없는 작업 확인",
      source: "model_risk",
      hasModelSafetyDecision: modelSafety,
    };
  }

  // Layer 1: Read-only / non-mutating capability bypass
  if (READ_ONLY_ACTIONS.has(actionName)) {
    return { requiresApproval: false, hasModelSafetyDecision: modelSafety };
  }

  // Layer 3a: Structural credential field guard
  if (
    ctx?.domElementType?.toLowerCase() === "password" ||
    axInfo?.role === "AXSecureTextField"
  ) {
    return {
      requiresApproval: true,
      reason: "비밀번호 입력 필드 감지",
      source: "mechanical_credential",
      hasModelSafetyDecision: modelSafety,
    };
  }

  // Layer 3b: Mechanical destructive/privilege command guard on literal input only
  const literalInputs: string[] = [];
  for (const key of ["text", "value", "keys", "key"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      literalInputs.push(val);
    }
  }
  if (literalInputs.length > 0) {
    const inputText = literalInputs.join("\n");
    for (const pattern of MECHANICAL_COMMAND_PATTERNS) {
      if (pattern.test(inputText)) {
        return {
          requiresApproval: true,
          reason: "시스템/파괴적 명령 감지",
          source: "mechanical_command",
          hasModelSafetyDecision: modelSafety,
        };
      }
    }
  }

  // Layer 3c: User-configured protected domains guard
  const hitHost = matchesProtectedDomain(ctx?.currentUrl, ctx?.protectedDomains);
  if (hitHost) {
    return {
      requiresApproval: true,
      reason: `보호 도메인(${hitHost}) 조작 감지`,
      source: "protected_domain",
      hasModelSafetyDecision: modelSafety,
    };
  }

  return { requiresApproval: false, hasModelSafetyDecision: modelSafety };
}
