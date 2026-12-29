import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { env } from "../config/env.js";
import { createServiceApp } from "./service.js";

export async function startServiceListener() {
  if (!env.SERVICE_API_ENABLED) return;
  const [key, cert, ca] = await Promise.all([
    readFile(env.SERVICE_API_TLS_KEY_FILE!),
    readFile(env.SERVICE_API_TLS_CERT_FILE!),
    readFile(env.SERVICE_API_CLIENT_CA_FILE!),
  ]);
  const server = createServer({
    key, cert, ca, requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.2",
    requestTimeout: 7_000, headersTimeout: 5_000, handshakeTimeout: 5_000, maxHeaderSize: 8_192,
  }, createServiceApp());
  server.maxConnections = 128;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(env.SERVICE_API_PORT, env.SERVICE_API_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}
