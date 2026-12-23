// Tracks and applies the desktop overlay's OS click-through and keyboard-focus state.
// Kept independent of Electron so lifecycle resets can be unit-tested without launching a window.
export function createWindowState(getWindow) {
  let interactive = false;
  let focused = false;

  const live = () => {
    const win = getWindow();
    return win && !win.isDestroyed() ? win : null;
  };

  function setInteractive(next) {
    const value = !!next;
    if (value === interactive) return false;
    const win = live();
    if (!win) return false;
    interactive = value;
    win.setIgnoreMouseEvents(!interactive);
    return true;
  }

  function setFocused(next) {
    const value = !!next;
    if (value === focused) return false;
    const win = live();
    if (!win) return false;
    focused = value;
    if (focused) {
      win.setFocusable(true);
      win.focus();
    } else {
      win.blur();
      win.setFocusable(false);
    }
    return true;
  }

  // Re-assert click-through and non-focusable defaults on reload, crash, freeze, hide, or display
  // switch so a stale true flag can never leave the full-screen overlay eating every click.
  function reset() {
    const wasFocused = focused;
    interactive = false;
    focused = false;
    const win = live();
    if (!win) return;
    win.setIgnoreMouseEvents(true);
    if (wasFocused) {
      win.blur();
      win.setFocusable(false);
    } else if (win.isFocusable?.()) {
      win.setFocusable(false);
    }
  }

  return {
    get interactive() { return interactive; },
    get focused() { return focused; },
    setInteractive,
    setFocused,
    reset,
  };
}
