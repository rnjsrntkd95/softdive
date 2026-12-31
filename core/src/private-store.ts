import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const SENSITIVE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/i,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/i,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/i,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/i,
  /(비밀번호(?!\s*관리자)|패스워드(?!\s*관리자)|암호(?!화폐|화)|인증번호|주민등록번호|주민번호|계좌번호|카드번호|보안코드|시크릿|액세스\s*키)/i,
  /\b(password(?!\s*manager)|passwd|secret|api[_\s-]?key|access[_\s-]?token|auth[_\s-]?token|otp|pin\s*code|cvc|cvv|ssn)\b/i,
  /(?:\d[ -]?){13,19}/,
];

export function containsSensitiveData(raw: string): boolean {
  const singleSpaced = raw.replace(/\s+/g, " ");
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(singleSpaced));
}

function isSymlink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

export function readPrivateFile(path: string): string {
  try {
    return isSymlink(path) ? "" : readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export function writePrivateFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (isSymlink(path)) {
    throw new Error(`Refusing to write through a symlink: ${path}`);
  }
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  // `mode` above applies only when the file is created.
  chmodSync(path, 0o600);
}

export function readPrivateJson(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readPrivateFile(path));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
