export class RoadmapError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 500 | 503;
  readonly code: string;

  constructor(status: 400 | 401 | 403 | 404 | 409 | 500 | 503, code: string, message: string) {
    super(message);
    this.name = "RoadmapError";
    this.status = status;
    this.code = code;
  }
}
