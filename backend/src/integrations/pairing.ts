import { randomBytes, randomUUID } from "node:crypto";
import { TLSSocket } from "node:tls";
import type { Request, Response } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import { Prisma, type ServicePairing, type PairingExchange, type ApiToken, type ServiceAccount } from "../generated/prisma/client.js";
import { digest, createCredential, matchesCredential, normalizeKey, parseCredential } from "./credentials.js";
import { INTEGRATION_FEATURE, ServiceError } from "./contracts.js";
import { beginIncoming, exchangeRequest, incomingDiscovery, incomingGrant, overlap, pairingLifetime, pairingVersion, proofBytes } from "./pairing-contract.js";
import { canIssue, csrKey, issueClientCertificate, provesPossession } from "./pairing-pki.js";
import { currentLicenseAllows, freshServiceLicense, validCredential } from "./policy.js";
import { audit, consumeLimits, lockAccount } from "./store.js";

export const pairingPath = "/api/service/v1/pairing";
export const pairingEnabled = canIssue && Boolean(env.SERVICE_PAIRING_BOOTSTRAP_SHA256) && env.SERVICE_API_ENABLED;

type Db = Prisma.TransactionClient;
export function peerFingerprint(req: Request) {
  const socket = req.socket;
  if (!(socket instanceof TLSSocket) || !socket.authorized) throw new ServiceError("FORBIDDEN");
  const cert = socket.getPeerX509Certificate();
  if (!cert || Date.parse(cert.validTo) <= Date.now()) throw new ServiceError("UNAUTHENTICATED");
  return digest(cert.raw);
}

export async function pairedAccess(db: Db, account: ServiceAccount, token: ApiToken, peer: string) {
  const pairing = await db.servicePairing.findUnique({ where: { accountId: account.id } });
  if (!pairing?.activatedAt) return null;
  const credential = await db.pairingCredential.findUnique({ where: { tokenId: token.id } });
  if (pairing.revokedAt || !credential || credential.pairingId !== pairing.id || credential.fingerprint !== peer ||
    credential.expiresAt <= new Date()) throw new ServiceError("UNAUTHENTICATED");
  return { pairing, credential };
}

async function currentCredential(db: Db, req: Request, peer: string) {
  const raw = parseCredential(req.get("authorization"));
  const token = await db.apiToken.findUnique({
    where: { tenantId_id: { tenantId: raw.tenantId, id: raw.id } }, include: { account: true },
  });
  if (!matchesCredential(raw.secret, token?.verifier) || !token || !validCredential(token.account, token, env.SERVICE_API_AUDIENCE)) {
    throw new ServiceError("UNAUTHENTICATED");
  }
  const paired = await pairedAccess(db, token.account, token, peer);
  if (!paired) throw new ServiceError("UNAUTHENTICATED");
  return { ...paired, token, account: token.account };
}

function challenge(exchange: PairingExchange) {
  return { version: pairingVersion as 1, exchangeId: exchange.id, pairingId: exchange.pairingId, nonce: exchange.nonce,
    fingerprint: exchange.fingerprint, expiresAt: exchange.expiresAt.toISOString() };
}

async function begin(req: Request, peer: string, input: z.infer<typeof beginIncoming>, signal: AbortSignal) {
  if (input.audience !== env.SERVICE_API_AUDIENCE) throw new ServiceError("FORBIDDEN");
  const rotation = req.get("authorization") ? await currentCredential(prisma, req, peer) : null;
  if (!rotation && peer !== env.SERVICE_PAIRING_BOOTSTRAP_SHA256) throw new ServiceError("FORBIDDEN");
  const delegation = input.delegationKey ? normalizeKey(input.delegationKey) : null;
  if ((input.delegationKey && !delegation) || (!delegation && input.scopes.some((scope) =>
    scope !== "integration.capabilities" && scope !== "integration.connection.verify")) || (!delegation && input.projectIds.length)) {
    throw new ServiceError("INVALID_REQUEST");
  }
  const key = await csrKey(input.csr);
  const verifiedPeer = (req.socket as TLSSocket).getPeerX509Certificate()!;
  if (delegation?.keyId === key.keyId || key.keyId === digest(verifiedPeer.publicKey.export({ type: "spki", format: "der" }))) {
    throw new ServiceError("INVALID_REQUEST");
  }
  const data = { proofHash: input.codeHash, nonce: randomBytes(32).toString("base64url"), peerCert: peer,
    csr: input.csr, fingerprint: key.keyId, delegation: input.delegationKey,
    expiresAt: new Date(Date.now() + pairingLifetime) };
  signal.throwIfAborted();
  if (rotation) {
    const { pairing, account, token } = rotation;
    if (pairing.peer !== input.peer || pairing.tenantId !== input.tenantId ||
      JSON.stringify([...pairing.scopes].sort()) !== JSON.stringify([...input.scopes].sort()) ||
      JSON.stringify([...pairing.projectIds].sort()) !== JSON.stringify([...input.projectIds].sort()) ||
      (account.mode === "DELEGATED") !== Boolean(delegation)) throw new ServiceError("FORBIDDEN");
  }
  const where = { peerCert_proofHash: { peerCert: peer, proofHash: input.codeHash } };
  const parentToken = rotation?.token.id ?? null;
  const read = () => prisma.pairingExchange.findUnique({ where, include: { pairing: true } });
  const previous = await read();
  if (previous) return sameExchange(previous);
  try {
    return challenge(await prisma.pairingExchange.create({ data: { ...data, parentToken,
      pairing: rotation ? { connect: { id: rotation.pairing.id } } : { create: { tenantId: input.tenantId,
        audience: input.audience, peer: input.peer, scopes: input.scopes, projectIds: input.projectIds } },
    } }));
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
    const existing = await read();
    if (!existing) throw error;
    return sameExchange(existing);
  }

  function sameExchange(row: PairingExchange & { pairing: ServicePairing }) {
    const { pairing } = row;
    if (row.consumedAt || row.expiresAt <= new Date() || pairing.revokedAt || row.parentToken !== parentToken ||
      row.csr !== input.csr || row.delegation !== (input.delegationKey ?? null) || pairing.tenantId !== input.tenantId ||
      pairing.peer !== input.peer || pairing.audience !== input.audience ||
      JSON.stringify([...pairing.scopes].sort()) !== JSON.stringify([...input.scopes].sort()) ||
      JSON.stringify([...pairing.projectIds].sort()) !== JSON.stringify([...input.projectIds].sort())) {
      throw new ServiceError("REPLAY");
    }
    return challenge(row);
  }
}

async function exchange(req: Request, peer: string, input: z.infer<typeof exchangeRequest>, requestId: string, signal: AbortSignal) {
  const row = await prisma.pairingExchange.findUnique({ where: { id: input.exchangeId }, include: { pairing: true } });
  if (!row || row.peerCert !== peer || !matchesCredential(input.code, row.proofHash) || row.expiresAt <= new Date() ||
    row.pairing.revokedAt) throw new ServiceError("FORBIDDEN");
  if (row.consumedAt) throw new ServiceError("REPLAY");
  const { pairing } = row;
  const transcript = proofBytes({ version: pairingVersion, tenantId: pairing.tenantId, peer: pairing.peer,
    audience: pairing.audience, purpose: "design-service-api", codeHash: row.proofHash, csr: row.csr,
    scopes: pairing.scopes, projectIds: pairing.projectIds, delegationKey: row.delegation ?? undefined }, challenge(row));
  const key = await csrKey(row.csr);
  if (!provesPossession(key.publicKey, transcript, input.proof) ||
    (row.delegation ? !provesPossession(row.delegation, transcript, input.delegationProof) : Boolean(input.delegationProof))) {
    throw new ServiceError("FORBIDDEN");
  }
  if (!pairing.accountId) return incomingGrant.parse({ version: pairingVersion, status: "PENDING" });
  if (row.parentToken && (await currentCredential(prisma, req, peer)).token.id !== row.parentToken) throw new ServiceError("FORBIDDEN");
  const accountId = pairing.accountId;
  const account = await prisma.serviceAccount.findUniqueOrThrow({ where: { id: accountId } });
  const license = await freshServiceLicense(account, signal);
  if (!currentLicenseAllows(license, account.tenantId, INTEGRATION_FEATURE)) throw new ServiceError("FORBIDDEN");
  const secret = createCredential(pairing.tenantId);
  const cert = await issueClientCertificate(row.csr, accountId, key.keyId);
  signal.throwIfAborted();
  return prisma.$transaction(async (tx) => {
    if (!await lockAccount(tx, pairing.tenantId, accountId)) throw new ServiceError("FORBIDDEN");
    const current = await tx.servicePairing.findUniqueOrThrow({ where: { id: pairing.id }, include: { account: true } });
    if (current.revokedAt || !current.account?.active || current.account.id !== accountId ||
      current.account.grantVersion !== account.grantVersion) throw new ServiceError("FORBIDDEN");
    const consumed = await tx.pairingExchange.updateMany({ where: { id: row.id, expiresAt: { gt: new Date() },
      consumedAt: null }, data: { consumedAt: new Date() } });
    if (!consumed.count) throw new ServiceError("REPLAY");
    const last = await tx.pairingCredential.findFirst({ where: { pairingId: pairing.id }, orderBy: { generation: "desc" }, include: { token: { select: { lastUsedAt: true } } } });
    let scopes = current.scopes.filter((scope) => current.account!.scopes.includes(scope));
    const now = new Date();
    if (row.parentToken) {
      const existing = await currentCredential(tx, req, peer);
      const recovering = last && last.generation > existing.credential.generation && !last.token.lastUsedAt;
      if (existing.token.id !== row.parentToken || (last?.tokenId !== row.parentToken && !recovering)) throw new ServiceError("REPLAY");
      scopes = scopes.filter((scope) => existing.token.scopes.includes(scope));
      const expiresAt = new Date(Math.min(existing.token.expiresAt.getTime(), now.getTime() + overlap));
      await tx.apiToken.updateMany({ where: { accountId, id: { not: row.parentToken }, revokedAt: null }, data: { revokedAt: now } });
      await tx.apiToken.update({ where: { id: row.parentToken }, data: { rotatedAt: now, expiresAt } });
    } else {
      if (current.activatedAt) throw new ServiceError("REPLAY");
      await tx.apiToken.updateMany({ where: { accountId, revokedAt: null }, data: { revokedAt: now } });
      await tx.servicePairing.update({ where: { id: pairing.id }, data: { activatedAt: now } });
    }
    signal.throwIfAborted();
    const generation = (last?.generation ?? 0) + 1;
    const token = await tx.apiToken.create({ data: { id: secret.id, prefix: secret.prefix, verifier: secret.verifier,
      tenantId: pairing.tenantId, accountId, label: "Harness", scopes, rateLimit: current.account.rateLimit,
      expiresAt: cert.expiresAt, createdBy: current.createdBy! } });
    await tx.pairingCredential.create({ data: { tokenId: token.id, pairingId: pairing.id, fingerprint: cert.fingerprint,
      delegation: row.delegation, generation, expiresAt: cert.expiresAt } });
    await audit(tx, { tenantId: pairing.tenantId, accountId, tokenId: token.id, resourceId: pairing.id, requestId,
      operation: row.parentToken ? "pairing.rotate" : "pairing.activate" });
    return incomingGrant.parse({ version: pairingVersion, status: "READY", pairingId: pairing.id, serviceId: accountId, tokenId: token.id,
      generation, scopes, token: secret.secret, certificate: cert.certificate, expiresAt: cert.expiresAt.toISOString(),
      serviceGrantVersion: current.account.grantVersion, tokenGrantVersion: token.grantVersion, policyVersion: token.policyVersion });
  });
}

export async function dispatchPairing(req: Request, res: Response, requestId: string, signal: AbortSignal,
  read: (req: Request, res: Response) => Promise<Buffer>) {
  if (!pairingEnabled) throw new ServiceError("NOT_AVAILABLE");
  const peer = peerFingerprint(req);
  if (req.method === "GET" && req.path === `${pairingPath}/discovery`) {
    if (peer !== env.SERVICE_PAIRING_BOOTSTRAP_SHA256) await currentCredential(prisma, req, peer);
    await read(req, res);
    return incomingDiscovery.parse({ version: pairingVersion, audience: env.SERVICE_API_AUDIENCE, purpose: "design-service-api", status: "READY" });
  }
  if (req.method !== "POST" || ![`${pairingPath}/begin`, `${pairingPath}/exchange`, `${pairingPath}/revoke`].includes(req.path)) {
    throw new ServiceError("NOT_AVAILABLE");
  }
  const retry = await consumeLimits(prisma, [{ key: "pairing:global", limit: 120 }, { key: `pairing:${peer}`, limit: 16 }], 60_000);
  if (retry) throw new ServiceError("RATE_LIMITED", retry);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await read(req, res))); }
  catch (error) { if (error instanceof ServiceError) throw error; throw new ServiceError("INVALID_REQUEST"); }
  if (req.path.endsWith("/revoke")) {
    if (!z.strictObject({}).safeParse(body).success) throw new ServiceError("INVALID_REQUEST");
    const authorized = await currentCredential(prisma, req, peer);
    return prisma.$transaction(async tx => {
      const accountId = authorized.account.id;
      const tenantId = authorized.account.tenantId;
      if (!await lockAccount(tx, tenantId, accountId)) throw new ServiceError("FORBIDDEN");
      const current = await currentCredential(tx, req, peer);
      if (current.pairing.id !== authorized.pairing.id || current.account.id !== accountId) throw new ServiceError("FORBIDDEN");
      const newest = await tx.pairingCredential.findFirst({ where: { pairingId: current.pairing.id }, orderBy: { generation: "desc" } });
      if (newest?.tokenId !== current.token.id) throw new ServiceError("FORBIDDEN");
      const revokedAt = new Date();
      await tx.servicePairing.update({ where: { id: current.pairing.id }, data: { revokedAt } });
      const credentials = await tx.pairingCredential.findMany({ where: { pairingId: current.pairing.id }, select: { tokenId: true } });
      await tx.apiToken.updateMany({ where: { tenantId, accountId, id: { in: credentials.map(entry => entry.tokenId) }, revokedAt: null },
        data: { revokedAt, grantVersion: { increment: 1 } } });
      signal.throwIfAborted();
      await audit(tx, { tenantId, accountId, tokenId: current.token.id, resourceId: current.pairing.id, requestId,
        operation: "pairing.self-revoke" });
      return { version: 1, status: "REVOKED" };
    });
  }
  if (req.path.endsWith("/begin")) {
    const input = beginIncoming.safeParse(body);
    if (input.success) return begin(req, peer, input.data, signal);
  } else {
    const input = exchangeRequest.safeParse(body);
    if (input.success) return exchange(req, peer, input.data, requestId, signal);
  }
  throw new ServiceError("INVALID_REQUEST");
}

export function publicPairing(row: ServicePairing & { exchanges: PairingExchange[] }, credential?: { expiresAt: Date; fingerprint: string; generation: number }) {
  const exchange = row.exchanges[0];
  return { id: row.id, peer: row.peer, audience: row.audience, accountId: row.accountId, scopes: row.scopes,
    projectIds: row.projectIds, fingerprint: exchange?.fingerprint ?? null, bootstrapFingerprint: exchange?.peerCert ?? null,
    delegationFingerprint: exchange?.delegation ? normalizeKey(exchange.delegation)?.keyId : null,
    expiresAt: credential?.expiresAt ?? exchange?.expiresAt ?? null, credential,
    status: row.revokedAt ? "REVOKED" : credential ? (credential.expiresAt > new Date() ? "READY" : "EXPIRED") :
      exchange && exchange.expiresAt > new Date() ? (row.accountId ? "APPROVED" : "PENDING") : "EXPIRED" };
}
