import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:https";
import { env } from "../config/env.js";

export const pairedIdentityTransport = Boolean(env.SERVICE_IDENTITY_TLS_CA_FILE);

type MembershipResponse = { status: number; body: unknown };

export async function requestCarpentersMembership(
  tenantId: string, userId: string, token: string, signal: AbortSignal,
): Promise<MembershipResponse> {
  const [ca, cert, key] = await Promise.all([
    env.SERVICE_IDENTITY_TLS_CA_FILE!, env.SERVICE_IDENTITY_TLS_CERT_FILE!, env.SERVICE_IDENTITY_TLS_KEY_FILE!,
  ].map((path) => readFile(path, { signal })));
  const body = JSON.stringify({ tenantId, userId });
  return new Promise((resolve, reject) => {
    const req = request(env.SERVICE_IDENTITY_URL!, {
      ca, cert, key, minVersion: "TLSv1.2", rejectUnauthorized: true, signal, agent: false, method: "POST",
      headers: {
        authorization: `Bearer ${token}`, accept: "application/json",
        "content-type": "application/json", "content-length": Buffer.byteLength(body),
        "x-cp-request-time": String(Math.floor(Date.now() / 1000)),
        "x-cp-request-nonce": randomBytes(18).toString("base64url"),
      },
    }, async (response) => {
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 4096) throw new Error("Identity response too large");
          chunks.push(chunk);
        }
        resolve({
          status: response.statusCode ?? 503,
          body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))),
        });
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.once("error", reject);
    req.end(body);
  });
}
