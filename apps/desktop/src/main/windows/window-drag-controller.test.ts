import { describe, expect, it, vi } from 'vitest';
import {
  DRAG_TICK_MS,
  DRAG_WATCHDOG_MS,
  createWindowDragController,
  type Point
} from './window-drag-controller';

function setup() {
  let t = 0;
  let cursor: Point = { x: 500, y: 300 };
  let pos: Point = { x: 100, y: 50 };
  let tickFn: (() => void) | null = null;
  const setPosition = vi.fn((x: number, y: number) => {
    pos = { x, y };
  });
  const clear = vi.fn(() => {
    tickFn = null;
  });
  const controller = createWindowDragController({
    getCursor: () => cursor,
    getPosition: () => pos,
    setPosition,
    now: () => t,
    setInterval: (fn) => {
      tickFn = fn;
      return 1;
    },
    clearInterval: clear
  });
  return {
    controller,
    setPosition,
    clear,
    tick: (advance = DRAG_TICK_MS) => {
      t += advance;
      tickFn?.();
    },
    moveCursor: (x: number, y: number) => {
      cursor = { x, y };
    },
    isScheduled: () => tickFn !== null
  };
}

describe('createWindowDragController', () => {
  it('moves the window by the cursor delta since start', () => {
    const s = setup();
    s.controller.start();
    s.moveCursor(530, 290);
    s.tick();
    expect(s.setPosition).toHaveBeenLastCalledWith(130, 40);
    s.moveCursor(480, 320);
    s.tick();
    expect(s.setPosition).toHaveBeenLastCalledWith(80, 70);
  });

  it('does not reposition when the cursor has not moved', () => {
    const s = setup();
    s.controller.start();
    s.tick();
    s.tick();
    expect(s.setPosition).toHaveBeenCalledTimes(1);
  });

  it('stops moving after end()', () => {
    const s = setup();
    s.controller.start();
    s.controller.end();
    expect(s.controller.isActive()).toBe(false);
    expect(s.isScheduled()).toBe(false);
  });

  it('self-terminates when keep-alive pings stop (watchdog)', () => {
    const s = setup();
    s.controller.start();
    s.moveCursor(520, 300);
    s.tick(DRAG_WATCHDOG_MS + 1);
    expect(s.controller.isActive()).toBe(false);
    expect(s.setPosition).not.toHaveBeenCalled();
  });

  it('touch() keeps a long drag alive', () => {
    const s = setup();
    s.controller.start();
    for (let i = 0; i < 5; i++) {
      s.controller.touch();
      s.moveCursor(500 + i * 10, 300);
      s.tick(DRAG_WATCHDOG_MS - 100);
    }
    expect(s.controller.isActive()).toBe(true);
  });

  it('start() while active restarts from the new origin', () => {
    const s = setup();
    s.controller.start();
    s.moveCursor(600, 300);
    s.tick();
    s.controller.start();
    s.moveCursor(610, 300);
    s.tick();
    expect(s.setPosition).toHaveBeenLastCalledWith(210, 50);
  });

  it('stops instead of throwing when the window is gone', () => {
    let tickFn: (() => void) | null = null;
    const controller = createWindowDragController({
      getCursor: () => ({ x: 1, y: 1 }),
      getPosition: () => ({ x: 0, y: 0 }),
      setPosition: () => {
        throw new Error('Object has been destroyed');
      },
      now: () => 0,
      setInterval: (fn) => {
        tickFn = fn;
        return 1;
      },
      clearInterval: () => {}
    });
    controller.start();
    expect(() => tickFn?.()).not.toThrow();
    expect(controller.isActive()).toBe(false);
  });
});
