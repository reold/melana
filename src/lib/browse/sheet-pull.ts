/** Pull-to-close decision logic for the details sheet.
 * Inner scroll always wins: a pull only engages when the content is
 * already at the very top and the finger moves deliberately down. */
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
