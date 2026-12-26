// With an auto-hidden taskbar, the work area can fill the entire display.
// Windows may then treat even a transparent window as fullscreen and lower
// the taskbar behind other windows. Leave room for rounding at fractional DPI.
export function desktopBounds({ workArea, bounds }, platform = process.platform) {
  if (platform !== 'win32' || workArea.width < bounds.width || workArea.height < bounds.height) return workArea;

  const inset = 4; // Electron uses device-independent pixels.
  return {
    x: workArea.x + inset, y: workArea.y + inset,
    width: Math.max(1, workArea.width - 2 * inset),
    height: Math.max(1, workArea.height - 2 * inset),
  };
}
