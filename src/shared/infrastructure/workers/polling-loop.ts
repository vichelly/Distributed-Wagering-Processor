import type { Logger } from 'pino';

/**
 * Runs `tick` repeatedly until stopped. When a tick reports more work it runs
 * again immediately; otherwise it waits `idleMs`. Errors are logged and the
 * loop backs off, so a database outage never kills the worker.
 */
export class PollingLoop {
  private running = false;
  private current: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(
    private readonly name: string,
    private readonly tick: () => Promise<boolean>,
    private readonly idleMs: number,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.current = this.loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.current;
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (this.running) {
      let hasMore = false;
      try {
        hasMore = await this.tick();
        failures = 0;
      } catch (error) {
        failures += 1;
        this.logger.warn({ err: error, worker: this.name, failures }, 'worker tick failed');
      }
      if (this.running && !hasMore) {
        const delay = failures === 0 ? this.idleMs : Math.min(this.idleMs * 2 ** failures, 30_000);
        await this.sleep(delay);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
