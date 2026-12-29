import type { DomAction, DomMatchRole } from "./dom.ts";
import type { AXTreeElement, DisplayInfo } from "./protocol.ts";

const SAME_SPOT_TOLERANCE = 8;

const ROLES_BY_MATCH_ROLE: Partial<Record<DomMatchRole, string[]>> = {
  input: ["textfield", "secure_textfield", "textarea"],
  search: ["textfield", "secure_textfield", "textarea"],
  button: ["button", "tab", "menuitem"],
  link: ["link"],
  select: ["select", "checkbox", "radio"],
};

export type AxTargetResult =
  | { kind: "found"; element: AXTreeElement }
  | { kind: "missing"; reason: string }
  | { kind: "ambiguous"; reason: string };

export function findAxTarget(
  action: Pick<DomAction, "ref" | "matchText" | "matchRole">,
  shown: AXTreeElement[],
  current: AXTreeElement[],
): AxTargetResult {
  const ref = action.ref?.trim().replace(/^@?/, "@");
  const known = ref ? shown.find((el) => el.ref === ref) : undefined;
  if (known) return relocate(known, shown, current);
  if (action.matchText?.trim()) return findByText(action.matchText, action.matchRole, current);
  return { kind: "missing", reason: `ref ${action.ref ?? "(none)"} is not in the last UI tree` };
}

function relocate(
  known: AXTreeElement,
  shown: AXTreeElement[],
  current: AXTreeElement[],
): AxTargetResult {
  const isTwin = (el: AXTreeElement) => el.role === known.role && el.title === known.title;
  const label = `${known.ref} ${known.role} "${known.title}"`;
  const twinsNow = current.filter(isTwin);
  if (twinsNow.length === 0) return { kind: "missing", reason: `${label} is no longer on screen` };

  const twinsShown = shown.filter(isTwin);
  if (twinsNow.length === 1 && twinsShown.length === 1) return { kind: "found", element: twinsNow[0]! };

  const sameSpot = twinsNow.find(
    (el) =>
      Math.abs(el.x - known.x) <= SAME_SPOT_TOLERANCE && Math.abs(el.y - known.y) <= SAME_SPOT_TOLERANCE,
  );
  if (sameSpot && twinsNow.length === twinsShown.length) return { kind: "found", element: sameSpot };
  return {
    kind: "ambiguous",
    reason: `${label} can no longer be told apart by name (${twinsShown.length} listed before, ${twinsNow.length} now)`,
  };
}

function findByText(
  text: string,
  matchRole: DomMatchRole | undefined,
  current: AXTreeElement[],
): AxTargetResult {
  const query = text.trim().toLowerCase();
  const roles = matchRole ? ROLES_BY_MATCH_ROLE[matchRole] : undefined;
  const inRole = roles ? current.filter((el) => roles.includes(el.role)) : current;

  for (const pool of roles ? [inRole, current] : [current]) {
    const exact = pool.filter((el) => el.title.trim().toLowerCase() === query);
    const matches = mergeNested(
      exact.length > 0 ? exact : pool.filter((el) => el.title.toLowerCase().includes(query)),
    );
    if (matches.length === 1) return { kind: "found", element: matches[0]! };
    if (matches.length > 1) {
      return { kind: "ambiguous", reason: `"${text}" matches ${matches.length} elements; use a ref` };
    }
  }
  return { kind: "missing", reason: `no element named "${text}"` };
}

// Chrome lists the options of an open <select> twice: the real menu, and copies stacked on one point.
export function withoutStackedMenuItems(elements: AXTreeElement[]): AXTreeElement[] {
  const spot = (el: AXTreeElement) => `${el.x},${el.y}`;
  const countBySpot = new Map<string, number>();
  for (const el of elements) {
    if (el.role === "menuitem") countBySpot.set(spot(el), (countBySpot.get(spot(el)) ?? 0) + 1);
  }
  return elements.filter((el) => el.role !== "menuitem" || countBySpot.get(spot(el)) === 1);
}

function mergeNested(elements: AXTreeElement[]): AXTreeElement[] {
  const contains = (outer: AXTreeElement, inner: AXTreeElement) =>
    inner.x >= outer.left &&
    inner.x <= outer.left + outer.width &&
    inner.y >= outer.top &&
    inner.y <= outer.top + outer.height;
  return elements.filter((el, i) => !elements.slice(0, i).some((prev) => contains(prev, el)));
}

export function displayHoldingMost(elements: AXTreeElement[], displays: DisplayInfo[]): DisplayInfo | undefined {
  const countOn = (d: DisplayInfo) =>
    elements.filter(
      (el) => el.x >= d.originX && el.x < d.originX + d.width && el.y >= d.originY && el.y < d.originY + d.height,
    ).length;
  const [most] = displays.map((display) => ({ display, count: countOn(display) })).sort((a, b) => b.count - a.count);
  return most && most.count > 0 ? most.display : undefined;
}

export function axTreeFingerprint(windowTitle: string, elements: AXTreeElement[]): string {
  return [windowTitle, ...elements.map((el) => `${el.role}|${el.title}|${el.value ?? ""}|${el.x},${el.y}`)].join("\n");
}
