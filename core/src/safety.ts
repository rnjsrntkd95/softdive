import type { AXElementInfo } from "./protocol.ts";

export interface SafetyEvaluation {
  requiresApproval: boolean;
  reason?: string;
  hasModelSafetyDecision?: boolean;
}

export function hasSafetyDecision(args: Record<string, unknown>): boolean {
  const sd = args.safety_decision;
  if (typeof sd === "string") return sd.trim().length > 0;
  return Boolean(sd && typeof sd === "object");
}

interface SafetyRule {
  label: string;
  patterns: RegExp[];
}

const SAFETY_RULES: SafetyRule[] = [
  {
    label: "결제/금전 거래 감지",
    patterns: [
      /결제/,
      /구매/,
      /송금/,
      /이체/,
      /출금/,
      /\bpay(ment| now)?\b/i,
      /\bpurchase\b/i,
      /\bcheckout\b/i,
      /\btransfer\b/i,
      /\bbuy now\b/i,
    ],
  },
  {
    label: "삭제/파괴적 작업 감지",
    patterns: [
      /영구\s*삭제/,
      /삭제/,
      /\bdelete\b/i,
      /\bremove\b/i,
      /\brm\s+-[a-z]*r[a-z]*f/i,
      /\brm\s+-rf\b/i,
      /\bdrop\s+table\b/i,
      /\bformat\s+disk\b/i,
      /\bempty\s+trash\b/i,
    ],
  },
  {
    label: "외부 전송/제출 감지",
    patterns: [
      /전송/,
      /제출/,
      /게시(?!글|물|판)/,
      /보내기/,
      /발송/,
      /\bsend\b/i,
      /\bsubmit\b/i,
      /\bpublish\b/i,
    ],
  },
  {
    label: "권한/보안/비밀번호 작업 감지",
    patterns: [
      /비밀번호/,
      /패스워드/,
      /\bsudo\b/i,
      /\bchmod\b/i,
      /\bchown\b/i,
      /\bpassword\b/i,
      /\bkeychain\b/i,
      /\btccutil\b/i,
    ],
  },
];

function extractCandidateStrings(args: Record<string, unknown>, axInfo?: AXElementInfo): string[] {
  const fields: string[] = [];
  for (const key of ["intent", "text", "keys", "key", "description", "url"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      fields.push(val);
    }
  }
  if (axInfo && axInfo.available) {
    if (axInfo.title) fields.push(axInfo.title);
    if (axInfo.label) fields.push(axInfo.label);
  }
  return fields;
}

export function evaluateActionSafety(
  actionName: string,
  args: Record<string, unknown>,
  axInfo?: AXElementInfo,
): SafetyEvaluation {
  const modelSafety = hasSafetyDecision(args);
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
        hasModelSafetyDecision: true,
      };
    }
  }

  const candidates = extractCandidateStrings(args, axInfo);
  if (candidates.length === 0) {
    return { requiresApproval: false, hasModelSafetyDecision: modelSafety };
  }

  // Always scrutinize typing/keys/clicks/submits against safety rules
  const haystack = `${actionName}\n${candidates.join("\n")}`;

  for (const rule of SAFETY_RULES) {
    for (const pattern of rule.patterns) {
      if (pattern.test(haystack)) {
        return {
          requiresApproval: true,
          reason: rule.label,
          hasModelSafetyDecision: modelSafety,
        };
      }
    }
  }

  return { requiresApproval: false, hasModelSafetyDecision: modelSafety };
}
