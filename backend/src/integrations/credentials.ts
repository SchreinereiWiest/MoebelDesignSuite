import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from "node:crypto";
import { z } from "zod";
import type { ApiToken, ServiceAccount } from "../generated/prisma/client.js";
import { identifier, POLICY_VERSION, ServiceError, uuid } from "./contracts.js";

export const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const uuidText = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const bearer = new RegExp(`^Bearer (mds1\\.(${uuidText})\\.(${uuidText})\\.[A-Za-z0-9_-]{43})$`);

export function createCredential(tenantId: string) {
  const id = randomUUID();
  const secret = `mds1.${tenantId}.${id}.${randomBytes(32).toString("base64url")}`;
  return { secret, id, prefix: `mds1-${id.slice(0, 8)}`, verifier: digest(secret) };
}

export function parseCredential(header?: string) {
  const match = bearer.exec(header ?? "");
  if (!match) throw new ServiceError("UNAUTHENTICATED");
  return { secret: match[1]!, tenantId: match[2]!, id: match[3]! };
}

export function matchesCredential(secret: string, verifier?: string) {
  const expected = /^[0-9a-f]{64}$/.test(verifier ?? "") ? verifier! : "0".repeat(64);
  return timingSafeEqual(Buffer.from(digest(secret), "hex"), Buffer.from(expected, "hex")) && expected === verifier;
}

export function normalizeKey(pem: string) {
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(pem)) return null;
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") return null;
    return {
      publicKey: key.export({ type: "spki", format: "pem" }).toString(),
      keyId: digest(key.export({ type: "spki", format: "der" })),
    };
  } catch {
    return null;
  }
}

const header = z.strictObject({ alg: z.literal("EdDSA"), typ: z.literal("mds-delegation+jwt"), kid: z.string() });
const claims = z.strictObject({
  iss: identifier, aud: identifier, sub: identifier,
  tenant: uuid, service: uuid, token: uuid, run: uuid, step: uuid,
  operation: z.string(), bodyHash: z.string().regex(/^[0-9a-f]{64}$/),
  serviceGrantVersion: z.int(), tokenGrantVersion: z.int(), policyVersion: z.int(),
  iat: z.int(), nbf: z.int(), exp: z.int(), jti: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
});

function decode(segment: string) {
  const bytes = Buffer.from(segment, "base64url");
  if (bytes.toString("base64url") !== segment) throw new Error("Invalid encoding");
  return bytes;
}
function json(segment: string): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decode(segment)));
}

export function verifyDelegation(proof: string | undefined, account: ServiceAccount, token: ApiToken,
  operation: string, bytes: Buffer, now = Date.now()) {
  if (!account.publicKey || !proof || proof.length > 3072 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/.test(proof)) return null;
  try {
    const [protectedHeader, payload, signature] = proof.split(".") as [string, string, string];
    const parsedHeader = header.parse(json(protectedHeader));
    if (parsedHeader.kid !== account.keyId ||
      !verify(null, Buffer.from(`${protectedHeader}.${payload}`), account.publicKey, decode(signature))) return null;

    const grant = claims.parse(json(payload));
    const seconds = Math.floor(now / 1000);
    if (grant.iss !== account.issuer || grant.aud !== account.audience ||
      grant.tenant !== account.tenantId || grant.service !== account.id || grant.token !== token.id ||
      grant.operation !== operation || grant.bodyHash !== digest(bytes) ||
      grant.serviceGrantVersion !== account.grantVersion || grant.tokenGrantVersion !== token.grantVersion ||
      grant.policyVersion !== POLICY_VERSION || grant.iat > grant.nbf || grant.nbf > seconds ||
      grant.exp <= seconds || grant.exp - grant.iat > 60) return null;
    return grant;
  } catch {
    return null;
  }
}
