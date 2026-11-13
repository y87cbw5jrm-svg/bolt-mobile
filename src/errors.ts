/** Something the caller did wrong or can't do now. The HTTP layer turns it into a status code and message. */
export class BoltError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
