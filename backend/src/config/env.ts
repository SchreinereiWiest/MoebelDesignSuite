import { config as loadEnv } from "dotenv";
import { z } from "zod";

loadEnv({ path: process.env.ENV_FILE ?? "../.env" });

const booleanFromString = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  DATABASE_URL: z.string().min(1),
  VALKEY_URL: z.string().url().default("redis://localhost:6379"),
  S3_ENDPOINT: z.string().url(),
  S3_PUBLIC_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default("garage"),
  S3_BUCKET: z.string().min(3),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: booleanFromString,
  S3_AUTO_CREATE_BUCKET: booleanFromString,
  S3_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(52_428_800),
  MAX_BACKUP_BYTES: z.coerce.number().int().positive().default(53_687_091_200),
  MAX_BACKUP_IMAGES: z.coerce.number().int().positive().max(100_000).default(25_000),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().max(16).default(2),
  CARPENTERS_API_URL: z.string().url().default("http://carpenters-backend:5000"),
  LICENSE_SERVER_URL: z.string().url().default("http://licensing-api:5100"),
  LICENSE_SERVER_API_KEY: z.string().min(16).optional(),
  LICENSE_SERVER_PRODUCT_ID: z.string().min(1).default("moebel-design-suite"),
  LICENSE_SERVER_TIMEOUT_MS: z.coerce.number().int().min(250).max(60_000).default(5_000),
  LICENSE_CACHE_TTL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(300_000),
  SESSION_SECRET: z.string().min(32).optional(),
  COOKIE_SECURE: booleanFromString,
  PUBLIC_LOGIN_KEY: z.string().min(24).optional(),
  GLOBAL_TAG_CURATOR_USER_IDS: z.string().default(""),
  SERVICE_API_ENABLED: booleanFromString,
  SERVICE_API_AUDIENCE: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,159}$/).optional(),
  SERVICE_API_PORT: z.coerce.number().int().min(1024).max(65535).default(3443),
  SERVICE_API_HOST: z.string().default("127.0.0.1"),
  SERVICE_API_TLS_CERT_FILE: z.string().min(1).optional(),
  SERVICE_API_TLS_KEY_FILE: z.string().min(1).optional(),
  SERVICE_API_CLIENT_CA_FILE: z.string().min(1).optional(),
  SERVICE_PAIRING_BOOTSTRAP_SHA256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  SERVICE_PAIRING_ISSUER_CERT_FILE: z.string().min(1).optional(),
  SERVICE_PAIRING_ISSUER_KEY_FILE: z.string().min(1).optional(),
  SERVICE_PAIRING_ISSUER_ORIGIN: z.url({ protocol: /^https$/ }).refine(value => URL.parse(value)?.origin === value).optional(),
  SERVICE_PAIRING_ISSUER_MOUNT: z.string().regex(/^[A-Za-z0-9_-]+$/).optional(),
  SERVICE_PAIRING_ISSUER_ROLE: z.string().regex(/^[A-Za-z0-9_-]+$/).optional(),
  SERVICE_PAIRING_ISSUER_COMMON_NAME: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,159}$/).optional(),
  SERVICE_PAIRING_ISSUER_TRANSPORT_CA_FILE: z.string().min(1).optional(),
  SERVICE_PAIRING_ISSUER_TOKEN_FILE: z.string().min(1).optional(),
  HARNESS_COMPUTE_URL: z.url({ protocol: /^https$/ }).optional(),
  HARNESS_COMPUTE_AUDIENCE: z.string().min(1).max(160).optional(),
  HARNESS_COMPUTE_CA_FILE: z.string().min(1).optional(),
  HARNESS_COMPUTE_BOOTSTRAP_CERT_FILE: z.string().min(1).optional(),
  HARNESS_COMPUTE_BOOTSTRAP_KEY_FILE: z.string().min(1).optional(),
  HARNESS_COMPUTE_VAULT_KEY_FILE: z.string().min(1).optional(),
  SERVICE_IDENTITY_URL: z.url({ protocol: /^https$/ }).optional(),
  SERVICE_IDENTITY_TOKEN_FILE: z.string().min(1).optional(),
  SERVICE_IDENTITY_TLS_CA_FILE: z.string().min(1).optional(),
  SERVICE_IDENTITY_TLS_CERT_FILE: z.string().min(1).optional(),
  SERVICE_IDENTITY_TLS_KEY_FILE: z.string().min(1).optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment configuration", z.treeifyError(parsed.error));
  throw new Error("Environment validation failed");
}

export const env = parsed.data;
if (env.SERVICE_API_ENABLED && (!env.SERVICE_API_AUDIENCE || env.PORT === env.SERVICE_API_PORT ||
  !env.SERVICE_API_TLS_CERT_FILE || !env.SERVICE_API_TLS_KEY_FILE || !env.SERVICE_API_CLIENT_CA_FILE)) {
  throw new Error("The integration listener requires a separate port, audience and TLS certificate, key and client CA files");
}
const remoteIssuer = [env.SERVICE_PAIRING_ISSUER_ORIGIN, env.SERVICE_PAIRING_ISSUER_MOUNT, env.SERVICE_PAIRING_ISSUER_ROLE,
  env.SERVICE_PAIRING_ISSUER_COMMON_NAME, env.SERVICE_PAIRING_ISSUER_TRANSPORT_CA_FILE, env.SERVICE_PAIRING_ISSUER_TOKEN_FILE];
const pairingBase = [env.SERVICE_PAIRING_BOOTSTRAP_SHA256, env.SERVICE_PAIRING_ISSUER_CERT_FILE];
if ([...pairingBase, ...remoteIssuer, env.SERVICE_PAIRING_ISSUER_KEY_FILE].some(Boolean) &&
  (!pairingBase.every(Boolean) || (env.SERVICE_PAIRING_ISSUER_KEY_FILE ? remoteIssuer.some(Boolean) : !remoteIssuer.every(Boolean)))) {
  throw new Error("Harness pairing requires a trusted bootstrap fingerprint and one dedicated client-issuer configuration");
}
if (env.HARNESS_COMPUTE_URL) {
  const url = new URL(env.HARNESS_COMPUTE_URL);
  if (url.port !== "5444" || url.pathname !== "/" || url.username || url.password || url.search || url.hash ||
    !env.HARNESS_COMPUTE_AUDIENCE || !env.HARNESS_COMPUTE_CA_FILE || !env.HARNESS_COMPUTE_BOOTSTRAP_CERT_FILE ||
    !env.HARNESS_COMPUTE_BOOTSTRAP_KEY_FILE || !env.HARNESS_COMPUTE_VAULT_KEY_FILE || !env.SERVICE_API_AUDIENCE) {
    throw new Error("Harness compute requires a fixed HTTPS origin on port 5444, audiences, a private CA, bootstrap mTLS and a vault key");
  }
}
if (env.SERVICE_IDENTITY_URL) {
  const url = new URL(env.SERVICE_IDENTITY_URL);
  if (!env.SERVICE_IDENTITY_TOKEN_FILE || url.username || url.password || url.search || url.hash) {
    throw new Error("The integration identity resolver requires a fixed HTTPS endpoint and a token file");
  }
}

const identityTlsFiles = [env.SERVICE_IDENTITY_TLS_CA_FILE, env.SERVICE_IDENTITY_TLS_CERT_FILE, env.SERVICE_IDENTITY_TLS_KEY_FILE];
if (identityTlsFiles.some(Boolean) && (!env.SERVICE_IDENTITY_URL || !identityTlsFiles.every(Boolean))) {
  throw new Error("Paired Carpenters membership requires the fixed endpoint and TLS CA, certificate and key files");
}

export const allowedOrigins = env.CORS_ORIGIN.split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

export const globalTagCuratorUserIds = new Set(
  env.GLOBAL_TAG_CURATOR_USER_IDS.split(",")
    .map((id) => id.trim())
    .filter(Boolean),
);
