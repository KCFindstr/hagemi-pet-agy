// Her clickable outline, generated from a pose's alpha grid.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
function loadRig() {
  const context = { HAGEMI: {}, Math };
  vm.createContext(context);
  for (const file of ['util.js', 'rig.js']) vm.runInContext(readFileSync(join(ROOT, 'sidecars', 'pet', 'renderer', file), 'utf8'), context);
  return context.HAGEMI;
}

// A grid like rig.js measures: one cell per 4 art pixels, painted where paint() says so.
function grid(w, h, paint) {
  const cells = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) cells[y * w + x] = paint(x, y) ? 255 : 0;
  return { grid: cells, w, h, step: 4 };
}
const points = clip => clip.replace(/^polygon\(|\)$/g, '').split(', ').map(pair => pair.split(' ').map(value => Number.parseFloat(value)));
// Even-odd ray casting, in the same percent space as the clip-path.
function inside(polygon, x, y) {
  let hit = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i], [xj, yj] = polygon[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}
const percent = (HAGEMI, artX, artY, offsetX) => [((artX + offsetX) / HAGEMI.STAGE.w) * 100, (artY / HAGEMI.STAGE.h) * 100];

test('a painted disc becomes a small polygon that covers it, padded, and nothing far away', () => {
  const HAGEMI = loadRig();
  const alpha = grid(100, 160, (x, y) => Math.hypot(x - 50, y - 80) < 30);
  const clip = HAGEMI.silhouette(alpha, 150);
  assert.match(clip, /^polygon\(/);
  const polygon = points(clip);
  assert.ok(polygon.length >= 8 && polygon.length <= 48, `${polygon.length} vertices`);
  assert.ok(inside(polygon, ...percent(HAGEMI, 200, 320, 150)), 'her middle');
  assert.ok(inside(polygon, ...percent(HAGEMI, 200 + 118, 320, 150)), 'just inside her edge');
  assert.ok(inside(polygon, ...percent(HAGEMI, 200 + 124, 320, 150)), 'the padding just past it');
  assert.ok(!inside(polygon, ...percent(HAGEMI, 200 + 160, 320, 150)), 'well outside');
  assert.ok(!inside(polygon, ...percent(HAGEMI, 200, 40, 150)), 'above her');
});

test('the outline sits where the pose is placed on the stage', () => {
  const HAGEMI = loadRig();
  const alpha = grid(20, 160, (x, y) => x < 10 && y > 20);
  const left = points(HAGEMI.silhouette(alpha, 0)), right = points(HAGEMI.silhouette(alpha, 350));
  assert.ok(inside(left, ...percent(HAGEMI, 20, 300, 0)));
  assert.ok(!inside(right, ...percent(HAGEMI, 20, 300, 0)));
  assert.ok(inside(right, ...percent(HAGEMI, 20, 300, 350)));
});

test('an empty pose clips everything away rather than catching clicks', () => {
  const HAGEMI = loadRig();
  assert.equal(HAGEMI.silhouette(grid(10, 10, () => false), 0), 'polygon(0 0, 0 0, 0 0)');
});
