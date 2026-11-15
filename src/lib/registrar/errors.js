export class RegistrarError extends Error {
  constructor(code, { retryable = false, status = null } = {}) {
    super(code);
    this.name = "RegistrarError";
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}
