// Herald webhook-relay client interface (~/Code/herald).
//
// Herald is a webhook RELAY / message queue: providers (Stripe, GitHub, ...)
// POST to proxy.herald.tools/<account>/<endpoint>; Herald encrypts + queues
// FIFO; the agent polls GET /endpoints/<endpoint>/messages with a Bearer api
// key and ACKs each processed message. At-least-once delivery + visibility
// timeout, so the consumer MUST be idempotent (we dedup on the Stripe event
// id downstream).
//
// This interface is the narrow surface the billing drain needs: poll +
// ack. depcruise: adapters/ import only domain/ + external deps (here just
// the platform fetch API).

export interface HeraldMessage {
  // Herald's message id (msg_*) — what we ack.
  readonly messageId: string;
  // The raw webhook body as Herald received + stored it. For Stripe this is
  // the exact JSON payload the signature was computed over, so we hand it to
  // constructEvent verbatim (a re-serialize would break verification).
  readonly body: string;
  // Provider headers Herald captured, lowercased. Stripe's signature lives in
  // 'stripe-signature'.
  readonly headers: Readonly<Record<string, string>>;
  readonly receivedAt: number; // unix seconds, as Herald reports
}

export interface PollResult {
  readonly messages: readonly HeraldMessage[];
  readonly queueDepth: number;
  readonly hasMore: boolean;
}

export interface HeraldClient {
  // Poll the configured endpoint for queued messages. Bearer-authed.
  pollMessages(endpoint: string): Promise<PollResult>;
  // Acknowledge a processed message so Herald removes it from the queue.
  ack(endpoint: string, messageId: string): Promise<void>;
}
