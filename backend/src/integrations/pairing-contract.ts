import { z } from "zod";
import { identifier, serviceScopeList, uuid } from "./contracts.js";

export const pairingVersion = 1;
export const pairingLifetime = 10 * 60_000;
export const overlap = 15 * 60_000;
export const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
export const pairingCode = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const pem = z.string().max(4096);
export const pairingRequest = z.strictObject({
  version: z.literal(pairingVersion), tenantId: uuid, peer: identifier, audience: identifier,
  purpose: z.enum(["design-service-api", "design-library-compute"]), codeHash: fingerprint,
  csr: pem, delegationKey: z.string().max(240).optional(),
  scopes: z.array(identifier).min(1).max(20).refine((value) => new Set(value).size === value.length),
  projectIds: z.array(uuid).max(25).refine((value) => new Set(value).size === value.length),
});
export const beginIncoming = pairingRequest.extend({ purpose: z.literal("design-service-api"), scopes: serviceScopeList.min(1) });
export const pairingChallenge = z.strictObject({
  version: z.literal(pairingVersion), exchangeId: uuid, pairingId: uuid, nonce: pairingCode,
  fingerprint, expiresAt: z.iso.datetime(),
});
export const exchangeRequest = z.strictObject({
  version: z.literal(pairingVersion), exchangeId: uuid, code: pairingCode, proof: signature,
  delegationProof: signature.optional(),
});

export const incomingDiscovery = z.strictObject({
  version: z.literal(pairingVersion), audience: identifier, purpose: z.literal("design-service-api"), status: z.literal("READY"),
});
export const incomingGrant = z.discriminatedUnion("status", [
  z.strictObject({ version: z.literal(pairingVersion), status: z.literal("PENDING") }),
  z.strictObject({ version: z.literal(pairingVersion), status: z.literal("READY"), pairingId: uuid, serviceId: uuid,
    tokenId: uuid, generation: z.int().positive(), scopes: serviceScopeList, token: z.string().max(128), certificate: z.string().max(12_000),
    expiresAt: z.iso.datetime(), serviceGrantVersion: z.int().positive(), tokenGrantVersion: z.int().positive(), policyVersion: z.int().positive(),
  }),
]);
export const incomingPairingPaths = {
  "/pairing/discovery": { method: "get", response: incomingDiscovery, input: null },
  "/pairing/begin": { method: "post", response: pairingChallenge, input: beginIncoming },
  "/pairing/exchange": { method: "post", response: incomingGrant, input: exchangeRequest },
  "/pairing/revoke": { method: "post", response: z.strictObject({ version: z.literal(1), status: z.literal("REVOKED") }), input: z.strictObject({}) },
} as const;

// Both proofs cover the exact request, both endpoints and the server's challenge.
export function proofBytes(input: z.infer<typeof pairingRequest>, challenge: z.infer<typeof pairingChallenge>, compute?: { subject: string; previousPairingId: string | null }) {
  return Buffer.from(JSON.stringify([
    "harness-pairing/v1", input.purpose, input.peer, input.audience, input.tenantId,
    challenge.pairingId, challenge.exchangeId, challenge.nonce, challenge.fingerprint, challenge.expiresAt,
    input.codeHash, [...input.scopes].sort(), [...input.projectIds].sort(), input.delegationKey ?? null,
    ...(compute ? [compute.subject, compute.previousPairingId] : []),
  ]));
}
