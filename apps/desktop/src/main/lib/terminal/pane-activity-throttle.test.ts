import { describe, expect, it } from 'vitest';
import { createPaneActivityThrottle } from './pane-activity-throttle';

describe('createPaneActivityThrottle [perf/single-stream]', () => {
  it('emits the first event immediately, then suppresses within the window', () => {
    let t = 10_000;
    const shouldEmit = createPaneActivityThrottle(1000, () => t);

    expect(shouldEmit()).toBe(true);
    t += 1;
    expect(shouldEmit()).toBe(false);
    t += 998;
    expect(shouldEmit()).toBe(false);
  });

  it('emits again once the window has elapsed', () => {
    let t = 0;
    const shouldEmit = createPaneActivityThrottle(1000, () => t);

    expect(shouldEmit()).toBe(true);
    t = 1000;
    expect(shouldEmit()).toBe(true);
    t = 1500;
    expect(shouldEmit()).toBe(false);
    t = 2000;
    expect(shouldEmit()).toBe(true);
  });

  it('keeps independent state per throttle instance (one per subscription)', () => {
    let t = 0;
    const a = createPaneActivityThrottle(1000, () => t);
    const b = createPaneActivityThrottle(1000, () => t);

    expect(a()).toBe(true);
    expect(b()).toBe(true);
    expect(a()).toBe(false);
  });
});
