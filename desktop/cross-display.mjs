// Dwell tracker for dragging Hagemi across monitor boundaries in desktop mode.
// Quick releases near a shared edge still dock her as usual; holding the cursor inside a
// neighbouring display for dwellMs moves the desktop window over to that display.
export const CROSS_DWELL_MS = 320;
export const CROSS_COOLDOWN_MS = 500;

const inside = (bounds, point) =>
  !!bounds &&
  point.x >= bounds.x && point.x < bounds.x + bounds.width &&
  point.y >= bounds.y && point.y < bounds.y + bounds.height;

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
      // Mixed-DPI layouts can overlap slightly at a shared edge: stay on the current display
      // until the cursor actually leaves its bounds, so she never ping-pongs across the seam.
      const current = displays.find(d => d.id === currentId);
      if (current && inside(current.bounds, point)) {
        candidate = null;
        return null;
      }
      const target = displays.find(d => d.id !== currentId && inside(d.bounds, point));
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
