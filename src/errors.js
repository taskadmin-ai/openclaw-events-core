// The two ways a call to the watched system can fail. A source throws nothing else on purpose.

/** Thrown while the system has asked for a pause. Nothing is sent until `until`. */
export class RateLimited extends Error {
  /** @param {string} system @param {number} until */
  constructor(system, until) {
    super(`${system} rate limit, waiting until ${new Date(until).toISOString()}`);
    this.name = "RateLimited";
    this.until = until;
  }
}

/**
 * Thrown for any other unusable answer. `status` is 0 when no answer arrived. `reason` is
 * what a person in the channel is told when the trouble lasts, so it holds no text from
 * the system and no secret.
 */
export class SourceError extends Error {
  /** @param {string} message @param {{ status?: number, reason?: string }} [details] */
  constructor(message, { status = 0, reason } = {}) {
    super(message);
    this.name = "SourceError";
    this.status = status;
    this.reason = reason ?? (status ? `HTTP ${status}` : "no answer");
  }
}
