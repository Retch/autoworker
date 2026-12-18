export class CliError extends Error {
  constructor(readonly code: string, message: string, readonly status = 1) {
    super(message);
  }
}
