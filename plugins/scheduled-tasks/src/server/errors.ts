export type ScheduledTaskErrorStatus = 400 | 401 | 403 | 404 | 409 | 503;

export class ScheduledTaskError extends Error {
  readonly status: ScheduledTaskErrorStatus;
  readonly code: string;

  constructor(status: ScheduledTaskErrorStatus, code: string, message: string) {
    super(message);
    this.name = "ScheduledTaskError";
    this.status = status;
    this.code = code;
  }
}
