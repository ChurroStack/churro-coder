// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installJsWindowDrag, resolveAppRegion, shouldUseJsWindowDrag, type AppRegion } from './js-window-drag';

// jsdom has no `-webkit-app-region`; tag elements with a data attribute instead.
const readRegion = (el: Element): AppRegion => (el.getAttribute('data-region') as AppRegion) ?? null;

describe('shouldUseJsWindowDrag', () => {
  const base = { platform: 'darwin', windowDragStart: () => {}, windowDragEnd: () => {} };
  it('is on for macOS 27+ and off for older macOS', () => {
    expect(shouldUseJsWindowDrag({ ...base, osMajor: 27 }, null)).toBe(true);
    expect(shouldUseJsWindowDrag({ ...base, osMajor: 25 }, null)).toBe(false);
  });
  it('honours the localStorage override both ways', () => {
    expect(shouldUseJsWindowDrag({ ...base, osMajor: 25 }, '1')).toBe(true);
    expect(shouldUseJsWindowDrag({ ...base, osMajor: 27 }, '0')).toBe(false);
  });
  it('is never on for non-macOS or when the bridge is missing', () => {
    expect(shouldUseJsWindowDrag({ ...base, platform: 'win32', osMajor: 27 }, '1')).toBe(false);
    expect(shouldUseJsWindowDrag({ platform: 'darwin', osMajor: 27 }, null)).toBe(false);
    expect(shouldUseJsWindowDrag(undefined, '1')).toBe(false);
  });
});

describe('resolveAppRegion', () => {
  it('lets the nearest explicit region win (no-drag child inside drag parent)', () => {
    const parent = document.createElement('div');
    parent.dataset.region = 'drag';
    const child = document.createElement('button');
    child.dataset.region = 'no-drag';
    const plain = document.createElement('span');
    parent.append(child, plain);
    expect(resolveAppRegion(child, readRegion)).toBe('no-drag');
    expect(resolveAppRegion(plain, readRegion)).toBe('drag');
  });
  it('returns null when nothing declares a region', () => {
    expect(resolveAppRegion(document.createElement('div'), readRegion)).toBeNull();
  });
});

describe('installJsWindowDrag', () => {
  const api = { windowDragStart: vi.fn(), windowDragPing: vi.fn(), windowDragEnd: vi.fn() };
  let uninstall: () => void;
  let zone: HTMLElement;
  let button: HTMLElement;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.values(api).forEach((f) => f.mockClear());
    zone = document.createElement('div');
    zone.dataset.region = 'drag';
    button = document.createElement('button');
    button.dataset.region = 'no-drag';
    zone.appendChild(button);
    document.body.appendChild(zone);
    uninstall = installJsWindowDrag(api, readRegion);
  });
  afterEach(() => {
    uninstall();
    zone.remove();
    vi.useRealTimers();
  });

  const down = (el: Element, init: MouseEventInit = {}) =>
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, screenX: 10, screenY: 10, ...init }));
  const move = (x: number, y: number, buttons = 1) =>
    window.dispatchEvent(new MouseEvent('mousemove', { screenX: x, screenY: y, buttons }));
  const up = () => window.dispatchEvent(new MouseEvent('mouseup'));

  it('adds the override class while installed and removes it on uninstall', () => {
    expect(document.documentElement.classList.contains('js-window-drag')).toBe(true);
    uninstall();
    expect(document.documentElement.classList.contains('js-window-drag')).toBe(false);
    uninstall = installJsWindowDrag(api, readRegion);
  });

  it('starts a drag only after the pointer moves past the threshold, and ends on mouseup', () => {
    down(zone);
    move(11, 10);
    expect(api.windowDragStart).not.toHaveBeenCalled();
    move(30, 10);
    expect(api.windowDragStart).toHaveBeenCalledTimes(1);
    move(60, 10);
    expect(api.windowDragStart).toHaveBeenCalledTimes(1);
    up();
    expect(api.windowDragEnd).toHaveBeenCalledTimes(1);
  });

  it('does not drag for a plain click (no movement)', () => {
    down(zone);
    up();
    expect(api.windowDragStart).not.toHaveBeenCalled();
    expect(api.windowDragEnd).not.toHaveBeenCalled();
  });

  it('ignores presses on no-drag children', () => {
    down(button);
    move(80, 80);
    expect(api.windowDragStart).not.toHaveBeenCalled();
  });

  it('ignores non-primary buttons', () => {
    down(zone, { button: 2 });
    move(80, 80);
    expect(api.windowDragStart).not.toHaveBeenCalled();
  });

  it('pings while dragging and stops pinging after the drag ends', () => {
    down(zone);
    move(50, 10);
    vi.advanceTimersByTime(1100);
    expect(api.windowDragPing).toHaveBeenCalledTimes(2);
    up();
    vi.advanceTimersByTime(2000);
    expect(api.windowDragPing).toHaveBeenCalledTimes(2);
  });

  it('ends the drag if a mousemove reports no buttons held (lost mouseup)', () => {
    down(zone);
    move(50, 10);
    move(60, 10, 0);
    expect(api.windowDragEnd).toHaveBeenCalledTimes(1);
  });
});
