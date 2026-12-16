/**
 * Messages from the same customer must be handled in order (the second one reads the history the
 * first one wrote), while different customers run in parallel. One promise chain per key does it.
 */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>();

  push(key: string, job: () => Promise<void>): Promise<void> {
    const run = (this.tails.get(key) ?? Promise.resolve()).then(job).catch((e) => console.error(`[queue] ${key}:`, e));
    this.tails.set(key, run);
    void run.finally(() => {
      if (this.tails.get(key) === run) this.tails.delete(key);
    });
    return run;
  }

  /** Resolves when every queued job has finished (tests and graceful shutdown). */
  async idle() {
    while (this.tails.size) await Promise.all(this.tails.values());
  }
}
