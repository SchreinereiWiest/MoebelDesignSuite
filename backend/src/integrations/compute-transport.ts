import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:https";
import { z } from "zod";
import { env } from "../config/env.js";

export const computeConfigured = Boolean(env.HARNESS_COMPUTE_URL);
export const computePath = "/api/app-compute/v1";
export const computeScopes = ["design-library-tagging", "design-library-embedding"] as const;
export const computeScope = z.enum(computeScopes);
export const computeToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export type ComputeCredential = { key: string; certificate: string; token?: string };
export class ComputeHttpError extends Error {
  constructor(public readonly status: number) { super("Harness compute request failed"); }
}

export async function bootstrapCredential(): Promise<ComputeCredential> {
  const [key, certificate] = await Promise.all([
    readFile(env.HARNESS_COMPUTE_BOOTSTRAP_KEY_FILE!, "utf8"), readFile(env.HARNESS_COMPUTE_BOOTSTRAP_CERT_FILE!, "utf8"),
  ]);
  return { key, certificate };
}

export async function callCompute<T>(credential: ComputeCredential, path: string, method: "GET" | "POST" | "PUT",
  schema: z.ZodType<T>, body?: unknown, hash?: string) {
  const endpoint = new URL(env.HARNESS_COMPUTE_URL!);
  const ca = await readFile(env.HARNESS_COMPUTE_CA_FILE!);
  const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  return new Promise<T>((resolve, reject) => {
    const req = request(endpoint, {
      path: computePath + path, method, ca, key: credential.key, cert: credential.certificate, agent: false,
      rejectUnauthorized: true, minVersion: "TLSv1.2", signal: AbortSignal.timeout(8_000), maxHeaderSize: 8_192,
      headers: { accept: "application/json", ...(credential.token ? { authorization: `Bearer ${credential.token}` } : {}),
        ...(data ? { "content-length": data.length, "content-type": hash ? "image/png" : "application/json" } : {}),
        ...(hash ? { "x-content-sha256": hash } : {}) },
    }, (res) => {
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        reject(new ComputeHttpError(res.statusCode ?? 503));
        res.destroy();
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("error", reject);
      res.on("data", (part: Buffer) => {
        size += part.length;
        if (size > 128 * 1024) res.destroy(new ComputeHttpError(502));
        else chunks.push(part);
      });
      res.on("end", () => {
        try { resolve(schema.parse(size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null)); }
        catch { reject(new ComputeHttpError(502)); }
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

async function vaultKey() {
  const key = (await readFile(env.HARNESS_COMPUTE_VAULT_KEY_FILE!, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Compute vault key unavailable");
  return Buffer.from(key, "hex");
}

export async function seal(value: unknown, binding: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await vaultKey(), nonce);
  cipher.setAAD(Buffer.from(binding));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return [nonce, cipher.getAuthTag(), bytes].map((part) => part.toString("base64url")).join(".");
}

export async function unseal<T>(value: string, binding: string, schema: z.ZodType<T>) {
  const [nonce, tag, body] = value.split(".").map((part) => Buffer.from(part, "base64url"));
  if (!nonce || nonce.length !== 12 || !tag || tag.length !== 16 || !body) throw new Error("Invalid vault envelope");
  const decipher = createDecipheriv("aes-256-gcm", await vaultKey(), nonce);
  decipher.setAAD(Buffer.from(binding));
  decipher.setAuthTag(tag);
  return schema.parse(JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8")));
}
