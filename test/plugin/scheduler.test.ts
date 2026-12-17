import { describe, expect, it } from 'vitest';
import { Scheduler } from '../../src/plugin/scheduler.js';

function gatedTask() {
  const releases: (() => void)[] = [];
  let running = 0;
  let maxRunning = 0;
  let runs = 0;
  const task = () =>
    new Promise<void>((resolve) => {
      runs++;
      running++;
      maxRunning = Math.max(maxRunning, running);
      releases.push(() => {
        running--;
        resolve();
      });
    });
  const release = async () => {
    releases.shift()!();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { task, release, stats: () => ({ runs, maxRunning, waiting: releases.length }) };
}

describe('Scheduler', () => {
  it('runs once per trigger when idle', async () => {
    const gate = gatedTask();
    const scheduler = new Scheduler(gate.task);
    const done = scheduler.trigger();
    await gate.release();
    await done;
    expect(gate.stats().runs).toBe(1);
  });

  it('coalesces any number of triggers during a run into exactly one rerun', async () => {
    const gate = gatedTask();
    const scheduler = new Scheduler(gate.task);
    const done = scheduler.trigger();
    void scheduler.trigger();
    void scheduler.trigger();
    void scheduler.trigger();
    expect(gate.stats()).toEqual({ runs: 1, maxRunning: 1, waiting: 1 });

    await gate.release();
    expect(gate.stats()).toEqual({ runs: 2, maxRunning: 1, waiting: 1 });
    await gate.release();
    await done;
    expect(gate.stats().runs).toBe(2);

    const next = scheduler.trigger();
    expect(gate.stats().runs).toBe(3);
    await gate.release();
    await next;
  });
});
