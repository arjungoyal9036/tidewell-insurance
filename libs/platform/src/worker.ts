import type { Logger } from "./logger.ts";

/**
 * A background job that polls for work, like the outbox relay. `run` returns how many items it handled; runs never
 * overlap. Tests and the in-process system call runOnce() instead of starting the timer.
 * Never hold a transaction open across slow work (such as a model call) inside `run`.
 */
export class PollingWorker {
  readonly name: string;
  private readonly run: () => Promise<number>;
  private readonly log: Logger;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<number> | undefined;
  private stopped = false;

  constructor(name: string, run: () => Promise<number>, log: Logger, intervalMs = 2000) {
    this.name = name;
    this.run = run;
    this.log = log;
    this.intervalMs = intervalMs;
  }

  runOnce(): Promise<number> {
    this.running ??= this.run().finally(() => (this.running = undefined));
    return this.running;
  }

  start(): void {
    this.stopped = false;
    const tick = async () => {
      try {
        await this.runOnce();
      } catch (err) {
        this.log.error({ err, worker: this.name }, "background worker error");
      }
      if (!this.stopped) this.timer = setTimeout(tick, this.intervalMs);
    };
    this.timer = setTimeout(tick, this.intervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => undefined);
  }
}
