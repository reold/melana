/** Sheet gesture decision logic for the details sheet.
 *
 * Two modes, by snap point:
 * - Expanded: inner scroll always wins; a pull only engages when the
 *   content is already at the very top and the finger moves
 *   deliberately down (pull-to-close).
 * - Compact (~half height): the body itself is the drag handle, like
 *   the header — dragging up expands, dragging down dismisses.
 *   Inner scrolling only begins once expanded, matching native sheets.
 */
export interface PullState { startX: number; startY: number; engaged: boolean; dy: number; lastY: number; lastT: number; velocity: number; }
export const ENGAGE_PX = 24;
export const CLOSE_PX = 96;
export const FLICK_VELOCITY = 0.55; // px/ms downward
export function pullStart(x: number, y: number, scrollTop: number, t: number): PullState | null {
  if (scrollTop > 0) return null; // content can scroll up: never engage
  return { startX: x, startY: y, engaged: false, dy: 0, lastY: y, lastT: t, velocity: 0 };
}
/** Returns "scroll" (let native scroll), "pull" (we own the gesture). */
export function pullMove(s: PullState, x: number, y: number, scrollTop: number, t: number): "scroll" | "pull" {
  const dx = x - s.startX, dy = y - s.startY;
  if (t > s.lastT) s.velocity = (y - s.lastY) / (t - s.lastT);
  s.lastY = y; s.lastT = t;
  if (!s.engaged) {
    if (scrollTop > 0 || dy < 0) return "scroll";
    if (dy > ENGAGE_PX && dy > Math.abs(dx) * 1.5) s.engaged = true;
    else return "scroll";
  }
  s.dy = Math.max(0, dy - ENGAGE_PX);
  return "pull";
}
export function pullEnd(s: PullState): "close" | "snap-back" {
  return s.engaged && (s.dy > CLOSE_PX || (s.dy > 32 && s.velocity > FLICK_VELOCITY)) ? "close" : "snap-back";
}

/** Compact-snap body drag: signed dy (negative = up/expand). */
export interface DragState { startX: number; startY: number; engaged: boolean; dy: number; lastY: number; lastT: number; velocity: number; }
export const DRAG_ENGAGE_PX = 10;
export const EXPAND_PX = 64;
export function dragStart(x: number, y: number, t: number): DragState {
  return { startX: x, startY: y, engaged: false, dy: 0, lastY: y, lastT: t, velocity: 0 };
}
/** Returns "ignore" (tap / horizontal carousel), "drag" (we own it). */
export function dragMove(s: DragState, x: number, y: number, t: number): "ignore" | "drag" {
  const dx = x - s.startX, dy = y - s.startY;
  if (t > s.lastT) s.velocity = (y - s.lastY) / (t - s.lastT);
  s.lastY = y; s.lastT = t;
  if (!s.engaged) {
    if (Math.abs(dy) > DRAG_ENGAGE_PX && Math.abs(dy) > Math.abs(dx) * 1.5) s.engaged = true;
    else return "ignore";
  }
  // Offset past the engage point so the sheet doesn't jump on engage.
  s.dy = dy - Math.sign(dy) * DRAG_ENGAGE_PX;
  return "drag";
}
export function dragEnd(s: DragState): "expand" | "close" | "snap-back" {
  if (!s.engaged) return "snap-back";
  if (s.dy < -EXPAND_PX || (s.dy < -24 && s.velocity < -FLICK_VELOCITY)) return "expand";
  if (s.dy > CLOSE_PX || (s.dy > 32 && s.velocity > FLICK_VELOCITY)) return "close";
  return "snap-back";
}
