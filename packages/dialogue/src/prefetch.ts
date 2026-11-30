import type { Source } from '@nexus/knowledge/types.ts';

type Timer = unknown;

export type Lookup = {
  query: string;
  controller: AbortController;
  checkingWorld: boolean;
  promise?: Promise<Source[]>;
};

type Retrieve = (query: string, options: { signal: AbortSignal; onWorldLookup: () => void }) => Promise<Source[]>;

export type PrefetchHost = {
  setTimeout: (callback: () => void, delayMs: number) => Timer;
  clearTimeout: (timer: Timer) => void;
  blocked: () => boolean;
  companyAvailable: () => boolean;
  retrieve: Retrieve;
  query: (text: string) => string;
};

const prefetchDelayMs = 350;

export class Prefetch {
  lookup: Lookup | null = null;
  #timer: Timer = null;
  #host: PrefetchHost;

  constructor(host: PrefetchHost) {
    this.#host = host;
  }

  schedule(text: string): void {
    this.#host.clearTimeout(this.#timer);
    if (!this.#host.blocked()) this.#timer = this.#host.setTimeout(() => this.#start(text), prefetchDelayMs);
  }

  cancelTimer(): void {
    this.#host.clearTimeout(this.#timer);
  }

  release(lookup: Lookup | null): void {
    if (this.lookup === lookup) this.lookup = null;
  }

  abort(): void {
    this.#host.clearTimeout(this.#timer);
    this.lookup?.controller?.abort();
    this.lookup = null;
  }

  #start(text: string): void {
    if (this.#host.blocked()) return;
    if (!this.#host.companyAvailable()) return;
    const query = this.#host.query(text);
    if (!query || this.lookup?.query === query) return;
    const controller = new AbortController();
    const lookup: Lookup = { query, controller, checkingWorld: false };
    lookup.promise = this.#host
      .retrieve(query, {
        signal: controller.signal,
        onWorldLookup: () => {
          lookup.checkingWorld = true;
        },
      })
      .catch(() => [])
      .finally(() => {
        lookup.checkingWorld = false;
      });
    this.lookup = lookup;
  }
}
