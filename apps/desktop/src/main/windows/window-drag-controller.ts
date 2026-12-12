/**
 * JS-driven window drag (fallback for the native `-webkit-app-region: drag`
 * path, which intermittently stops working on macOS 27.x).
 *
 * The renderer decides *when* a drag starts/ends; this controller only moves
 * the window: while active it polls the OS cursor and offsets the window by the
 * cursor delta since `start()`. Dependencies are injected so the logic is unit
 * testable without Electron.
 *
 * Safety: a drag that never receives `end()` (lost mouseup, renderer crash) is
 * stopped by the watchdog when `touch()` pings stop arriving, so the window can
 * never follow the cursor forever.
 */
export interface Point {
  x: number;
  y: number;
}

export interface WindowDragDeps {
  getCursor: () => Point;
  getPosition: () => Point;
  setPosition: (x: number, y: number) => void;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  log?: (msg: string) => void;
}

export interface WindowDragController {
  start(): void;
  /** Keep-alive from the renderer; without it the drag self-terminates. */
  touch(): void;
  end(reason?: string): void;
  isActive(): boolean;
}

export const DRAG_TICK_MS = 8;
export const DRAG_WATCHDOG_MS = 1500;

export function createWindowDragController(deps: WindowDragDeps): WindowDragController {
  const now = deps.now ?? Date.now;
  const schedule = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const cancel = deps.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  const log = deps.log ?? (() => {});

  let timer: unknown = null;
  let cursorOrigin: Point = { x: 0, y: 0 };
  let windowOrigin: Point = { x: 0, y: 0 };
  let last: Point | null = null;
  let lastTouch = 0;

  const stop = (reason: string) => {
    if (timer === null) return;
    cancel(timer);
    timer = null;
    last = null;
    log(`[window-drag] end reason=${reason}`);
  };

  const tick = () => {
    if (now() - lastTouch > DRAG_WATCHDOG_MS) {
      stop('watchdog');
      return;
    }
    try {
      const c = deps.getCursor();
      const x = Math.round(windowOrigin.x + (c.x - cursorOrigin.x));
      const y = Math.round(windowOrigin.y + (c.y - cursorOrigin.y));
      if (last && last.x === x && last.y === y) return;
      last = { x, y };
      deps.setPosition(x, y);
    } catch (err) {
      // Window destroyed mid-drag, etc.
      stop(`error:${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return {
    start() {
      if (timer !== null) stop('restart');
      cursorOrigin = deps.getCursor();
      windowOrigin = deps.getPosition();
      lastTouch = now();
      timer = schedule(tick, DRAG_TICK_MS);
      log('[window-drag] start');
    },
    touch() {
      lastTouch = now();
    },
    end(reason = 'renderer') {
      stop(reason);
    },
    isActive() {
      return timer !== null;
    }
  };
}
