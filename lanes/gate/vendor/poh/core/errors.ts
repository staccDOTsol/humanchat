export type Web4ErrorCode =
  | 'E_NOT_HUMAN'
  | 'E_BAD_SIGNATURE'
  | 'E_EXPIRED'
  | 'E_REVOKED'
  | 'E_SYNTHETIC_CONTENT'
  | 'E_AGENT_BLOCKED'
  | 'E_RATE_LIMITED'
  | 'E_POLICY'
  | 'E_NOT_FOUND';

export class Web4Error extends Error {
  readonly code: Web4ErrorCode;
  readonly status: number;
  constructor(code: Web4ErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'Web4Error';
    this.code = code;
    this.status = status;
  }
}
