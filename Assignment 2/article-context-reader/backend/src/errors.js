// Two error families keep the HTTP layer simple:
//  - HttpError:     the *caller* did something wrong (bad JSON, too big, no token…)
//  - UpstreamError: the LLM provider failed (timeout, 5xx, malformed output…)

export class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export class UpstreamError extends Error {
  // publicMessage: optional text that is safe to show the user (e.g. "model not installed").
  // Without it the HTTP layer returns a generic message and keeps details in the server log.
  constructor(message, { status = null, retryable = false, publicMessage = '' } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
    this.retryable = retryable;
    this.publicMessage = publicMessage;
  }
}
