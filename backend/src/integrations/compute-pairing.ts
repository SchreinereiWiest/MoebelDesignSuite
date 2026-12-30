import { generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import type { ComputePairing } from "../generated/prisma/client.js";
import { digest } from "./credentials.js";
import { ServiceError, identifier, uuid } from "./contracts.js";
import { fingerprint, pairingChallenge, pairingCode, pairingRequest, proofBytes } from "./pairing-contract.js";
import { openssl, publicKeyMatches } from "./pairing-pki.js";
import { bootstrapCredential, callCompute, computeConfigured, computeScope, computeToken, seal, unseal } from "./compute-transport.js";
import { audit } from "./store.js";

const scopeList = z.array(computeScope).min(1).max(2).refine((value) => new Set(value).size === value.length);
export const computeApproval = z.strictObject({ projectId: uuid, actorId: uuid, scopes: scopeList, confirmed: z.literal(true) });
const discovery = z.strictObject({ version: z.literal(1), audience: identifier, purpose: z.literal("design-library-compute"),
  artifactGrants: z.literal(1), scopes: scopeList });
const ready = z.strictObject({ version: z.literal(1), status: z.literal("READY"), pairingId: uuid, serviceId: uuid,
  generation: z.int().positive(), token: computeToken, certificate: z.string().max(12_000), expiresAt: z.iso.datetime(),
  scopes: scopeList });
const exchange = z.discriminatedUnion("status", [ready,
  z.strictObject({ version: z.literal(1), status: z.literal("PENDING") })]);
const storedCredential = ready.extend({ key: z.string().max(240) });
const pendingSchema = z.strictObject({ key: z.string().max(240), csr: z.string().max(4096), code: pairingCode,
  fingerprint, challenge: pairingChallenge.optional() });
export const computeCapabilities = z.strictObject({ version: z.literal(1), dataPolicy: z.literal("LOCAL_ONLY"),
  available: z.array(identifier).max(16), pending: z.array(identifier).max(16) });

export function computeStatus(row: ComputePairing | null) {
  const status = !computeConfigured ? "UNAVAILABLE" : !row ? "UNPAIRED" : row.status !== "REVOKED" &&
    row.expiresAt && row.expiresAt <= new Date() ? "EXPIRED" : row.status;
  return { status, id: row?.id ?? null, revision: row?.revision ?? null, generation: row?.generation ?? 0,
    audience: env.HARNESS_COMPUTE_AUDIENCE ?? null, expiresAt: row?.expiresAt ?? null, fingerprint: row?.fingerprint ?? null,
    projectId: row?.projectId ?? null, actorId: row?.actorId ?? null, scopes: row?.scopes ?? [] };
}

const contractsFor = { "design-library-tagging": "ollama-vision-v1", "design-library-embedding": "local-multimodal-embedding-v1" } as const;
export const computeContractFor = (operation: z.infer<typeof computeScope>) => contractsFor[operation];
const readiness = (row: ComputePairing, capabilities: z.infer<typeof computeCapabilities>) =>
  row.scopes.every((scope) => capabilities.available.includes(computeContractFor(computeScope.parse(scope)))) ? "READY" : "LIMITED";

const aad = (row: ComputePairing, kind: string, generation = row.generation) =>
  `mds-compute/v1/${row.tenantId}/${row.id}/${row.revision}/${generation}/${kind}`;

export async function activeComputeCredential(row: ComputePairing) {
  if (!computeConfigured || row.status === "REVOKED" || !row.envelope || !row.expiresAt || row.expiresAt <= new Date()) {
    throw new ServiceError("NOT_AVAILABLE");
  }
  return unseal(row.envelope, aad(row, "credential"), storedCredential);
}

async function newPending(): Promise<z.infer<typeof pendingSchema>> {
  const key = generateKeyPairSync("ed25519");
  const pem = key.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const passphrase = randomBytes(32).toString("hex");
  const dir = await mkdtemp(join(tmpdir(), "mds-csr-"));
  try {
    const path = join(dir, "key.pem");
    await writeFile(path, key.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase }), { mode: 0o600 });
    const csr = await openssl(["req", "-new", "-key", path, "-passin", "stdin", "-subj", "/CN=MDS Compute"], `${passphrase}\n`);
    return { key: pem, csr, code: randomBytes(32).toString("base64url"),
      fingerprint: digest(key.publicKey.export({ type: "spki", format: "der" })) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function checkComputeConnection(tenantId: string) {
  if (!computeConfigured) return;
  const now = new Date();
  const row = await prisma.computePairing.findUnique({ where: { tenantId } });
  if (!row || row.status === "REVOKED" || (!row.nextCredential && row.expiresAt && row.expiresAt <= now)) return;
  const leaseUntil = new Date(Date.now() + 40_000);
  const whereRevision = { tenantId, id: row.id, revision: row.revision, generation: row.generation, leaseUntil };
  const claimed = await prisma.computePairing.updateMany({ where: { tenantId, id: row.id, revision: row.revision, generation: row.generation, status: { not: "REVOKED" },
    OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }, data: { leaseUntil } });
  if (!claimed.count) return;

  const activate = async (credential: z.infer<typeof storedCredential>) => {
    const capabilities = await callCompute(credential, "/capabilities", "GET", computeCapabilities);
    const envelope = await seal(credential, aad(row, "credential", credential.generation));
    const certificate = new X509Certificate(credential.certificate);
    await prisma.$transaction(async (tx) => {
      const updated = await tx.computePairing.updateMany({ where: whereRevision, data: {
        generation: credential.generation, fingerprint: digest(certificate.raw), envelope, pending: null, nextCredential: null,
        remoteId: credential.pairingId, expiresAt: new Date(credential.expiresAt), status: readiness(row, capabilities), leaseUntil: null,
      } });
      if (updated.count) await audit(tx, { tenantId, resourceId: row.id, operation: row.envelope ? "compute.rotate" : "compute.activate" });
    });
  };
  try {
    if (row.nextCredential) {
      const candidate = await unseal(row.nextCredential, aad(row, "next"), storedCredential);
      if (Date.parse(candidate.expiresAt) > Date.now()) return await activate(candidate);
      await prisma.computePairing.updateMany({ where: whereRevision, data: { nextCredential: null, pending: null } });
      return;
    }
    const current = row.envelope ? await activeComputeCredential(row) : null;
    if (current && !row.pending && row.expiresAt!.getTime() > Date.now() + 86_400_000) {
      const capabilities = await callCompute(current, "/capabilities", "GET", computeCapabilities);
      await prisma.computePairing.updateMany({ where: whereRevision,
        data: { status: readiness(row, capabilities) } });
      return;
    }
    const client = current ?? await bootstrapCredential();
    const target = await callCompute(client, "/pairing/discovery", "GET", discovery);
    if (target.audience !== env.HARNESS_COMPUTE_AUDIENCE || row.scopes.some((scope) => !target.scopes.includes(computeScope.parse(scope)))) {
      await prisma.computePairing.updateMany({ where: whereRevision, data: { status: "LIMITED" } });
      return;
    }
    let pending = row.pending ? await unseal(row.pending, aad(row, "pending"), pendingSchema) : await newPending();
    if (!row.pending || (pending.challenge && Date.parse(pending.challenge.expiresAt) <= Date.now())) {
      if (row.pending) pending = await newPending();
      const result = await prisma.computePairing.updateMany({ where: whereRevision,
        data: { pending: await seal(pending, aad(row, "pending")) } });
      if (!result.count) return;
    }
    const input = pairingRequest.parse({ version: 1, tenantId, peer: env.SERVICE_API_AUDIENCE, audience: target.audience,
      purpose: "design-library-compute", codeHash: digest(pending.code), csr: pending.csr, scopes: row.scopes,
      projectIds: [row.projectId] });
    let challenge = pending.challenge;
    if (!challenge) {
      challenge = await callCompute(client, "/pairing/begin", "POST", pairingChallenge, { ...input, subject: row.actorId,
        previousPairingId: row.remoteId });
      if (challenge.fingerprint !== pending.fingerprint || Date.parse(challenge.expiresAt) <= Date.now() ||
        Date.parse(challenge.expiresAt) > Date.now() + 10 * 60_000 || (row.remoteId && row.remoteId !== challenge.pairingId)) {
        throw new Error("Compute pairing challenge mismatch");
      }
      const result = await prisma.computePairing.updateMany({ where: whereRevision,
        data: { pending: await seal({ ...pending, challenge }, aad(row, "pending")) } });
      if (!result.count) return;
    }
    const proof = sign(null, proofBytes(input, challenge, { subject: row.actorId, previousPairingId: row.remoteId }), pending.key).toString("base64url");
    const grant = await callCompute(client, "/pairing/exchange", "POST", exchange,
      { version: 1, exchangeId: challenge.exchangeId, code: pending.code, proof });
    if (grant.status === "PENDING") {
      await prisma.computePairing.updateMany({ where: whereRevision, data: { status: current ? "LIMITED" : "PENDING" } });
      return;
    }
    const certificate = new X509Certificate(grant.certificate);
    const expiry = Date.parse(grant.expiresAt);
    if (grant.pairingId !== challenge.pairingId || grant.generation <= row.generation ||
      (current && grant.serviceId !== current.serviceId) || !publicKeyMatches(certificate, pending.key) || certificate.ca ||
      certificate.subjectAltName !== `URI:urn:harness:app-compute:${grant.serviceId}` || expiry > Date.parse(certificate.validTo) ||
      expiry <= Date.now() || [...row.scopes].sort().join() !== grant.scopes.toSorted().join()) {
      throw new Error("Compute credential does not match approval");
    }
    const credential = { ...grant, key: pending.key };
    const saved = await prisma.computePairing.updateMany({ where: whereRevision, data: {
      nextCredential: await seal(credential, aad(row, "next")), pending: null,
    } });
    if (saved.count) await activate(credential);
  } catch {
    await prisma.computePairing.updateMany({ where: whereRevision, data: { status: "OFFLINE" } });
  } finally {
    await prisma.computePairing.updateMany({ where: whereRevision, data: { leaseUntil: null } });
  }
}

export async function maintainComputeConnections() {
  if (!computeConfigured) return;
  const connections = await prisma.computePairing.findMany({ where: { status: { not: "REVOKED" },
    OR: [{ nextCredential: { not: null } }, { expiresAt: null }, { expiresAt: { gt: new Date() } }] }, orderBy: { updatedAt: "asc" }, take: 8, select: { tenantId: true } });
  const revocations = await prisma.computePairing.findMany({ where: { status: "REVOKED",
    OR: [{ envelope: { not: null } }, { pending: { not: null } }, { nextCredential: { not: null } }] }, orderBy: { updatedAt: "asc" }, take: 8 });
  await Promise.all([...connections.map(({ tenantId }) => checkComputeConnection(tenantId)), ...revocations.map(revokeComputeRemote)]);
}

export async function revokeComputeRemote(row: ComputePairing) {
  if (row.status !== "REVOKED" || (!row.envelope && !row.pending && !row.nextCredential)) return;
  const now = new Date();
  const leaseUntil = new Date(Date.now() + 15_000);
  const where = { tenantId: row.tenantId, id: row.id, status: "REVOKED", leaseUntil };
  const claimed = await prisma.computePairing.updateMany({ where: { tenantId: row.tenantId, id: row.id, status: "REVOKED",
    OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }, data: { leaseUntil } });
  if (!claimed.count) return;
  try {
    const next = row.nextCredential && await unseal(row.nextCredential, aad(row, "next"), storedCredential);
    if (next || !row.expiresAt || row.expiresAt > now) {
      const credential = next && Date.parse(next.expiresAt) > +now ? next : row.envelope && row.expiresAt && row.expiresAt > now
        ? await unseal(row.envelope, aad(row, "credential"), storedCredential) : await bootstrapCredential();
      const pairingId = (next && next.pairingId) || row.remoteId || (row.pending && (await unseal(row.pending, aad(row, "pending"), pendingSchema)).challenge?.pairingId);
      if (pairingId) await callCompute(credential, "/pairing/revoke", "POST", z.strictObject({ version: z.literal(1), status: z.literal("REVOKED") }),
        { version: 1, pairingId });
    }
    await prisma.computePairing.updateMany({ where, data: { envelope: null, pending: null, nextCredential: null, leaseUntil: null } });
  } catch { /* Retry with the sealed credential until its expiry. */ }
  finally { await prisma.computePairing.updateMany({ where, data: { leaseUntil: null } }); }
}
