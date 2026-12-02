// Diagnostic labels only. Never return an error's text, code, stack or cause.
const codeCategories = new Map([
  ["ECONNRESET", "connection-reset"],
  ["ECONNREFUSED", "connection-refused"],
  ["ETIMEDOUT", "connection-timeout"],
  ["53300", "database-capacity"],
  ["57014", "database-statement-cancelled"],
  ["57P01", "database-shutdown"],
]);
// Exact messages from the pinned pg 8.23.1 / pg-pool 3.14.0 sources. A new
// connection timeout has no code and differs from the pool queue timeout.
const messageCategories = new Map([
  ["timeout exceeded when trying to connect", "database-connect-timeout"],
  ["Connection terminated due to connection timeout", "database-connect-timeout"],
  ["Connection terminated unexpectedly", "database-connection-terminated"],
  ["Connection terminated", "database-connection-terminated"],
]);

export function authorizeErrorCategory(error) {
  return codeCategories.get(error.code) ??
    messageCategories.get(error.message) ?? "unexpected";
}
