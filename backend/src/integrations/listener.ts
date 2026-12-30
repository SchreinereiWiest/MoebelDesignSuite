import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { env } from "../config/env.js";
import { createServiceApp } from "./service.js";

export async function startServiceListener() {
  if (!env.SERVICE_API_ENABLED) return;
  const readContext = () => Promise.all([
    readFile(env.SERVICE_API_TLS_KEY_FILE!),
    readFile(env.SERVICE_API_TLS_CERT_FILE!),
    readFile(env.SERVICE_API_CLIENT_CA_FILE!),
  ]);
  const [key, cert, ca] = await readContext();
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
  let context = [key, cert, ca];
  let reloading = false;
  const reload = setInterval(async () => {
    if (reloading) return;
    reloading = true;
    try {
      const next = await readContext();
      if (next.some((value, index) => !value.equals(context[index]!))) {
        server.setSecureContext({ key: next[0], cert: next[1], ca: next[2], minVersion: "TLSv1.2" });
        server.closeIdleConnections();
        context = next;
      }
    } catch { console.error("Integration TLS material could not be reloaded"); }
    finally { reloading = false; }
  }, 30_000).unref();
  server.once("close", () => clearInterval(reload));
  return server;
}
