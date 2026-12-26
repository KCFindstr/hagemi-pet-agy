// Dwell tracker for dragging Hagemi across monitor boundaries in desktop mode.
// Quick releases near a shared edge still dock her as usual; holding the cursor inside a
// neighbouring display for dwellMs moves the desktop window over to that display.
export const CROSS_DWELL_MS = 320;
export const CROSS_COOLDOWN_MS = 500;

export function createCrossDisplayTracker({ dwellMs = CROSS_DWELL_MS, cooldownMs = CROSS_COOLDOWN_MS } = {}) {
  let dragging = false;
  let candidate = null;
  let cooldownUntil = 0;

  return {
    isDragging() {
      return dragging;
    },
    setDragging(value) {
      dragging = !!value;
      if (!dragging) {
        candidate = null;
        cooldownUntil = 0;
      }
    },
    reset() {
      dragging = false;
      candidate = null;
      cooldownUntil = 0;
    },
    check({ point, currentId, displays, now }) {
      if (!dragging || now < cooldownUntil || !Array.isArray(displays) || displays.length < 2) {
        candidate = null;
        return null;
      }
      const target = displays.find(d =>
        d.id !== currentId &&
        point.x >= d.bounds.x && point.x < d.bounds.x + d.bounds.width &&
        point.y >= d.bounds.y && point.y < d.bounds.y + d.bounds.height
      );
      if (!target) {
        candidate = null;
        return null;
      }
      if (!candidate || candidate.id !== target.id) {
        candidate = { id: target.id, since: now };
        return null;
      }
      if (now - candidate.since < dwellMs) return null;
      candidate = null;
      cooldownUntil = now + cooldownMs;
      return target;
    },
  };
}
