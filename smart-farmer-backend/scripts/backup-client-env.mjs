/** Keep native PostgreSQL clients on the connection selected by the backup. */
export function postgresClientEnvironment(connection, environment = process.env) {
  const env = { ...environment };
  if (connection) {
    const url = new URL(connection);
    if (!["postgres:", "postgresql:"].includes(url.protocol))
      throw new Error("PostgreSQL URL required");
    Object.assign(env, {
      PGHOST: url.hostname,
      PGPORT: url.port || "5432",
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    });
    // Match the explicit certificate parameters accepted by deployment
    // validation and node-postgres. Unspecified values retain their env fallback.
    for (const [parameter, variable] of [
      ["sslmode", "PGSSLMODE"],
      ["sslrootcert", "PGSSLROOTCERT"],
      ["sslcert", "PGSSLCERT"],
      ["sslkey", "PGSSLKEY"],
    ]) {
      if (url.searchParams.has(parameter))
        env[variable] = url.searchParams.get(parameter);
    }
  }
  return env;
}
