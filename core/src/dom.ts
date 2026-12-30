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
