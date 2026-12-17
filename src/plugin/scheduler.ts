/**
 * Runs `task` one at a time. A trigger during a run schedules exactly one more run after it,
 * however many triggers arrive (design 7.1). `task` handles its own errors and must not reject.
 */
export class Scheduler {
  private running: Promise<void> | undefined;
  private rerun = false;

  constructor(private readonly task: () => Promise<void>) {}

  /** Start a run, or mark one rerun if a run is in progress. Resolves when the runs it joined finish. */
  trigger(): Promise<void> {
    if (this.running !== undefined) {
      this.rerun = true;
      return this.running;
    }
    this.running = this.loop();
    return this.running;
  }

  private async loop(): Promise<void> {
    try {
      do {
        this.rerun = false;
        await this.task();
      } while (this.rerun);
    } finally {
      this.running = undefined;
    }
  }
}
