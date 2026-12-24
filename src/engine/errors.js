/** An error whose message is meant for the user; code tells the app what to do. */
export class ConversionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
