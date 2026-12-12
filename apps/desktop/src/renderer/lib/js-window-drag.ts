/**
 * JS-driven window drag — fallback for macOS 27.x, where the native
 * `-webkit-app-region: drag` path intermittently stops moving the window.
 *
 * How it works: while enabled, a stylesheet forces `-webkit-app-region: no-drag`
 * on every element, so the OS never hijacks the press and the page receives the
 * mouse events. On `mousedown` we briefly lift that override and read the
 * element's *real* region from computed style (this keeps every existing
 * `WebkitAppRegion` / `.drag-region` / dockview `no-drag` rule authoritative —
 * nothing else in the app has to change). If the press landed in a drag region
 * and the pointer then moves past a small threshold, we ask the main process to
 * follow the cursor (`window:drag-start`) until `mouseup`.
 *
 * Because the native regions are fully disabled while this is on, the window can
 * never be moved twice (native + JS). Gating: macOS only, Darwin >= 27 by
 * default; `localStorage['churro:js-window-drag']` = '1' forces it on, '0' off.
 */

export const JS_WINDOW_DRAG_STORAGE_KEY = 'churro:js-window-drag';
export const JS_WINDOW_DRAG_MIN_DARWIN = 27;
const ENABLED_CLASS = 'js-window-drag';
const STYLE_ID = 'js-window-drag-style';
const DRAG_THRESHOLD_PX = 3;
const PING_INTERVAL_MS = 500;

export type AppRegion = 'drag' | 'no-drag' | null;

export interface JsWindowDragApi {
  platform: string;
  osMajor?: number;
  windowDragStart?: () => void;
  windowDragPing?: () => void;
  windowDragEnd?: () => void;
}

export function shouldUseJsWindowDrag(api: JsWindowDragApi | undefined, override: string | null): boolean {
  if (!api || api.platform !== 'darwin') return false;
  if (!api.windowDragStart || !api.windowDragEnd) return false;
  if (override === '1') return true;
  if (override === '0') return false;
  return (api.osMajor ?? 0) >= JS_WINDOW_DRAG_MIN_DARWIN;
}

/**
 * Nearest ancestor-or-self with an explicit region decides, mirroring how nested
 * `no-drag` children punch holes in a `drag` parent. `readRegion` is injectable
 * for tests (jsdom has no `-webkit-app-region`).
 */
export function resolveAppRegion(target: EventTarget | null, readRegion: (el: Element) => AppRegion): AppRegion {
  let el: Element | null = target instanceof Element ? target : null;
  while (el) {
    const region = readRegion(el);
    if (region) return region;
    el = el.parentElement;
  }
  return null;
}

function readComputedRegion(el: Element): AppRegion {
  const v = getComputedStyle(el).getPropertyValue('-webkit-app-region').trim();
  return v === 'drag' || v === 'no-drag' ? v : null;
}

function injectStyle(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `html.${ENABLED_CLASS} *, html.${ENABLED_CLASS} *::before, html.${ENABLED_CLASS} *::after { -webkit-app-region: no-drag !important; }`;
  document.head.appendChild(style);
}

export function installJsWindowDrag(
  api: Required<Pick<JsWindowDragApi, 'windowDragStart' | 'windowDragPing' | 'windowDragEnd'>>,
  readRegion: (el: Element) => AppRegion = readComputedRegion
): () => void {
  const html = document.documentElement;
  injectStyle();
  html.classList.add(ENABLED_CLASS);

  let press: { x: number; y: number } | null = null;
  let dragging = false;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const end = () => {
    const wasDragging = dragging;
    press = null;
    dragging = false;
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (wasDragging) api.windowDragEnd();
  };

  const onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0 || e.defaultPrevented) return;
    // Lift the override just long enough to read the real region.
    html.classList.remove(ENABLED_CLASS);
    let region: AppRegion;
    try {
      region = resolveAppRegion(e.target, readRegion);
    } finally {
      html.classList.add(ENABLED_CLASS);
    }
    if (region !== 'drag') return;
    // Native drag regions never focus/select; match that.
    e.preventDefault();
    press = { x: e.screenX, y: e.screenY };
  };

  const onMouseMove = (e: MouseEvent) => {
    if (!press) return;
    if (e.buttons === 0) {
      end();
      return;
    }
    if (dragging) return;
    if (Math.hypot(e.screenX - press.x, e.screenY - press.y) < DRAG_THRESHOLD_PX) return;
    dragging = true;
    api.windowDragStart();
    pingTimer = setInterval(api.windowDragPing, PING_INTERVAL_MS);
  };

  document.addEventListener('mousedown', onMouseDown, true);
  window.addEventListener('mousemove', onMouseMove, true);
  window.addEventListener('mouseup', end, true);
  window.addEventListener('blur', end);
  document.addEventListener('contextmenu', end, true);

  return () => {
    end();
    document.removeEventListener('mousedown', onMouseDown, true);
    window.removeEventListener('mousemove', onMouseMove, true);
    window.removeEventListener('mouseup', end, true);
    window.removeEventListener('blur', end);
    document.removeEventListener('contextmenu', end, true);
    html.classList.remove(ENABLED_CLASS);
  };
}

/** Entry point: install when the gate says so. Returns the uninstall fn (or null). */
export function maybeInstallJsWindowDrag(): (() => void) | null {
  const api = (window as unknown as { desktopApi?: JsWindowDragApi }).desktopApi;
  let override: string | null = null;
  try {
    override = localStorage.getItem(JS_WINDOW_DRAG_STORAGE_KEY);
  } catch {
    // storage unavailable — fall back to the OS-version default
  }
  if (!shouldUseJsWindowDrag(api, override)) return null;
  const a = api as Required<JsWindowDragApi>;
  console.log(`[window-drag] JS fallback enabled (osMajor=${a.osMajor}, override=${override ?? 'none'})`);
  return installJsWindowDrag({
    windowDragStart: a.windowDragStart,
    windowDragPing: a.windowDragPing ?? (() => {}),
    windowDragEnd: a.windowDragEnd
  });
}
