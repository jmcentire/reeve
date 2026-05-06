// In-memory BatonClient for tests. Records events; supports configurable
// failure modes (network error, 5xx, 4xx, hang) via setMode().

import {
  type BatonClient,
  BatonClientError,
  type BatonEmitResult,
  type BatonEvent,
  BatonNetworkError,
  BatonServerError,
} from './types.js';

export type MemoryBatonMode =
  | { kind: 'ok' }
  | { kind: 'network_error'; message: string }
  | { kind: 'server_error'; status: number; body: string }
  | { kind: 'client_error'; status: number; body: string }
  // Hang: ignore the abort signal until N ms, then succeed. Used to
  // exercise aegis budgets in tests.
  | { kind: 'hang'; durationMs: number };

export class MemoryBatonClient implements BatonClient {
  private readonly seen = new Map<string, BatonEvent>();
  private mode: MemoryBatonMode = { kind: 'ok' };

  setMode(mode: MemoryBatonMode): void {
    this.mode = mode;
  }

  emittedEvents(): readonly BatonEvent[] {
    return Array.from(this.seen.values());
  }

  async emit(event: BatonEvent, signal: AbortSignal): Promise<BatonEmitResult> {
    switch (this.mode.kind) {
      case 'network_error':
        throw new BatonNetworkError(this.mode.message);
      case 'server_error':
        throw new BatonServerError(this.mode.status, this.mode.body);
      case 'client_error':
        throw new BatonClientError(this.mode.status, this.mode.body);
      case 'hang': {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => resolve(),
            this.mode.kind === 'hang' ? this.mode.durationMs : 0,
          );
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
        // If we made it past the hang without aborting, fall through to
        // ok behavior.
        break;
      }
      case 'ok':
        break;
    }

    const duplicate = this.seen.has(event.event_id);
    if (!duplicate) this.seen.set(event.event_id, event);
    return { accepted: true, duplicate };
  }
}
