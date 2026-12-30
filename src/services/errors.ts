// Errors the service layer raises on purpose. The MCP layer (Day 3) turns these into tool
// errors the agent can read and act on; anything else is a bug and becomes a generic error.
export type DomainErrorCode =
  'NOT_FOUND' | 'INVALID_INPUT' | 'REFUND_NOT_ALLOWED' | 'IDEMPOTENCY_CONFLICT';

export class DomainError extends Error {
  constructor(
    public readonly code: DomainErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'DomainError';
  }
}
