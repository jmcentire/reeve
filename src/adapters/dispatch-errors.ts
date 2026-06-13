// Errors emitted by adapters when a request may have reached an external
// system but the caller cannot prove whether the side effect happened.
// Outbound recovery treats these as unknown outcomes once the durable
// dispatch-attempt marker has been written.

export class AmbiguousDispatchError extends Error {
  override readonly name = 'AmbiguousDispatchError';
}
