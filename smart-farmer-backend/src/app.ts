import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { z } from "zod";
import { isIP } from "node:net";
import type pg from "pg";
import { ApiError, createContext } from "./context.js";
import { registerProduct } from "./product.js";
import { registerOperations } from "./operations.js";
import { identityConfig, registerOnesa } from "./onesa-identity.js";
import { signingKeysExpireWithin } from "./managed-identity.js";
import { sha256 } from "./security.js";
import { registerAccountDeletion } from "./account-deletion.js";
import { registerIdentity } from "./identity.js";
import { registerViewerOverview } from "./viewer-overview.js";
import { registerCore } from "./core.js";
import { registerFarmEdgeRoutes } from "./edge.js";
import { registerNodeRedPackages, type NodeRedOptions } from "./node-red/routes.js";
import { registerLivestock } from "./livestock.js";
import { registerLivestockTracking } from "./tracking.js";
import { registerAccounting } from "./accounting/routes.js";
import { registerAccountingDocuments } from "./accounting/documents.js";
import { registerAccountingPdf } from "./accounting/invoice-pdf.js";
import { registerForum } from "./forum.js";
import { registerFarmTools } from "./farm-tools/routes.js";
import { registerBasicPhone } from "./farm-tools/basic-phone.js";
import { registerMonitoring } from "./monitoring/routes.js";
import {
  registerIntegrations,
  type IntegrationOptions,
} from "./integrations.js";

// Conflict responses return the stored row so clients can review the newer
// version. Credential hashes and sealed grants in those rows never leave the API.
const secretColumn = /(_hash|_grant|_secret)$/;
export function withoutSecrets(details: object): object {
  const current = (details as { current?: unknown }).current;
  if (!current || typeof current !== "object" || Array.isArray(current)) return details;
  return {
    ...details,
    current: Object.fromEntries(Object.entries(current).filter(([key]) => !secretColumn.test(key))),
  };
}

export function buildApp(
  db: pg.Pool,
  origin: string,
  integrations: IntegrationOptions = {},
  nodeRed: NodeRedOptions = {},
) {
  // Forwarded client addresses are accepted only from explicitly named proxy
  // IPs; a deployment must also ensure its ingress replaces untrusted headers.
  const trustedProxies = (process.env.TRUST_PROXY_IPS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (trustedProxies.length > 8 || trustedProxies.some((value) => !isIP(value)))
    throw new Error("TRUST_PROXY_IPS must contain at most eight exact IP addresses");
  const app = Fastify({
    trustProxy: trustedProxies.length ? trustedProxies : false,
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      redact: ["req.headers.authorization", "req.headers.cookie", "req.headers.x-tracker-token"],
    },
    bodyLimit: 32_768,
  });
  app.register(cors, {
    origin: [origin],
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
    exposedHeaders: ["X-Observed-At", "X-Media-Source", "Content-Disposition"],
  });
  // Signed-in clients get their own limit bucket. Without a trusted proxy every
  // request shares one peer address, so keying only on the address would let
  // one anonymous client exhaust the limit for every signed-in user. Only a
  // bearer that names a live session selects a session bucket; unknown or
  // forged bearers stay in the address bucket and cannot mint fresh limits.
  const verifiedSessions = new Map<string, number>();
  const sessionBucket = async (bearer: string) => {
    const hash = sha256(bearer);
    if ((verifiedSessions.get(hash) ?? 0) > Date.now()) return "session:" + hash;
    try {
      const live = await db.query("SELECT 1 FROM sessions WHERE token_hash=$1 AND expires_at>now()", [hash]);
      if (!live.rowCount) return null;
    } catch {
      return null;
    }
    if (verifiedSessions.size >= 10_000) verifiedSessions.clear();
    verifiedSessions.set(hash, Date.now() + 60_000);
    return "session:" + hash;
  };
  app.register(rateLimit, {
    max: 600,
    timeWindow: "1 minute",
    keyGenerator: async (req) => {
      const bearer = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
      return (bearer && (await sessionBucket(bearer))) || req.ip;
    },
  });
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "no-store");
    return payload;
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof ApiError)
      return reply.code(error.status).send({
        error: error.code,
        ...(error.details && typeof error.details === "object"
          ? withoutSecrets(error.details)
          : {}),
      });
    if (error instanceof z.ZodError)
      return reply.code(400).send({
        error: "invalid_input",
        details: error.issues.map((i) => ({
          path: i.path,
          message: i.message,
        })),
      });
    const pgError = error as { code?: string; detail?: string };
    if (pgError.code === "23503")
      return reply.code(404).send({ error: "related_record_not_found" });
    if (pgError.code === "23505")
      return reply.code(409).send({ error: "record_conflict" });
    if (pgError.code === "23514" || pgError.code === "22003")
      return reply.code(400).send({ error: "invalid_input" });
    if (pgError.code === "40P01" || pgError.code === "40001")
      return reply.code(409).send({ error: "retry_transaction" });
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500)
      return reply
        .code(status)
        .send({ error: status === 429 ? "rate_limited" : "invalid_request" });
    app.log.error(error);
    return reply.code(500).send({ error: "internal_error" });
  });
  // The rate-limit plugin installs an onRoute hook during registration. Routes
  // must be added after that hook exists, including their per-route limits.
  app.after(() => {
    app.get("/health", async () => ({ status: "ok" }));
    app.get("/version", async () => ({
      revision: /^[a-f0-9]{40}$/.test(process.env.APP_REVISION ?? "")
        ? process.env.APP_REVISION
        : null,
    }));
    app.get("/ready", async (_req, reply) => {
      try {
        // Deparse only the selected constraints. A function in the catalog
        // WHERE clause may run on unrelated rows before the relation filter,
        // including a relation concurrently removed in another schema.
        const r = await db.query(
          "SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='sessions' AND column_name='onesa_token_issuer') AND to_regclass('worker_heartbeats') IS NOT NULL AND to_regclass('service_amendments') IS NOT NULL AND to_regclass('storage_scan_cursors') IS NOT NULL AND to_regclass('financial_corrections') IS NOT NULL AND to_regclass('farm_edge_observations') IS NOT NULL AND to_regclass('accounting_invoices') IS NOT NULL AND to_regclass('accounting_documents') IS NOT NULL AND to_regclass('accounting_journals') IS NOT NULL AND to_regclass('livestock_trackers') IS NOT NULL AND to_regclass('market_saved_searches') IS NOT NULL AND to_regclass('monitoring_rules') IS NOT NULL AND to_regclass('weather_refresh_state') IS NOT NULL AND to_regclass('weather_provider_cache') IS NOT NULL AND to_regclass('farm_water_logs') IS NOT NULL AND to_regclass('farm_phone_requests') IS NOT NULL AND to_regclass('farm_trial_observations') IS NOT NULL AND to_regclass('farm_market_prices') IS NOT NULL AND to_regclass('farm_support_visits') IS NOT NULL AND to_regclass('farm_training_guides') IS NOT NULL AND to_regclass('forum_entries') IS NOT NULL AND to_regclass('forum_reports') IS NOT NULL AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='private_media' AND column_name='asset_id') AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='camera_access' AND column_name='farm_id') AND COALESCE((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid=to_regclass('memberships') AND conname='memberships_role_check'), '') LIKE '%''viewer''%' AND COALESCE((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid=to_regclass('invitations') AND conname='invitations_role_check'), '') LIKE '%''viewer''%' AS ready",
        );
        if (!r.rows[0].ready) throw new Error("Schema not ready");
        return { status: "ok" };
      } catch {
        return reply.code(503).send({ status: "unavailable" });
      }
    });
    const central = identityConfig(origin);
    if (central?.managed && signingKeysExpireWithin(central.managed, 14 * 86400))
      app.log.warn({ event: "identity_keys_expiring", expiresAt: new Date(central.managed.keysExpire * 1000).toISOString() },
        "The pinned Onesa signing-key snapshot expires within 14 days; refresh ONESA_IDENTITY_JWKS");
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
    const testRuntime = process.env.NODE_ENV === "test" || (process.env.NODE_ENV !== "production" && Boolean(process.env.NODE_TEST_CONTEXT));
    const localCredentials = loopback && testRuntime;
    const ctx = createContext(db, central, localCredentials);
    registerOnesa(app, ctx, central, localCredentials);
    registerIdentity(app, ctx, localCredentials, central?.browserLogout);
    registerViewerOverview(app, ctx);
    registerAccountDeletion(app, ctx);
    registerFarmEdgeRoutes(app, db, ctx.user, ctx.member);
    registerNodeRedPackages(app, ctx, nodeRed);
    registerCore(app, ctx);
    registerLivestock(app, ctx);
    registerLivestockTracking(app, ctx);
    registerForum(app, ctx);
    registerFarmTools(app, ctx);
    registerBasicPhone(app, ctx);
    registerMonitoring(app, ctx);
    registerIntegrations(app, ctx, integrations);
    registerProduct(app, ctx);
    registerAccounting(app, ctx);
    registerAccountingDocuments(app, ctx);
    registerAccountingPdf(app, ctx);
    registerOperations(app, ctx);
  });
  return app;
}
