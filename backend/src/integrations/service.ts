import { randomUUID } from "node:crypto";
import express, { type Request, type Response } from "express";
import { TLSSocket } from "node:tls";
import { assetAccess, projectAccess } from "../assets/access.js";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import type { ServiceBinding } from "../generated/prisma/client.js";
import {
  AUDIT_DAYS, BODY_LIMIT, DEADLINE_MS, RESPONSE_LIMIT, TENANT_RATE, errors, inputSchemas, operations,
  outputs, POLICY_VERSION, SCHEMA_VERSION, ServiceError,
} from "./contracts.js";
import { digest, matchesCredential, normalizeKey, parseCredential, verifyDelegation } from "./credentials.js";
import { effectiveOperations, freshServiceLicense, identityAvailable, pairingOperations, resolveMembership, validCredential } from "./policy.js";
import { audit, consumeLimits, lockAccount } from "./store.js";

import { dispatchPairing, pairedAccess, pairingPath, peerFingerprint } from "./pairing.js";

export const servicePath = "/api/service/v1";
const json = express.raw({ type: "application/json", limit: BODY_LIMIT, inflate: false });
const minute = 60_000;
const day = 86_400_000;
const noBody = Buffer.alloc(0);

function problem(res: Response, requestId: string, error: ServiceError) {
  if (res.headersSent || res.destroyed) return;
  if (error.retryAfter) res.set("Retry-After", String(error.retryAfter));
  if (error.code === "UNAUTHENTICATED") res.set("WWW-Authenticate", "Bearer");
  res.status(errors[error.code]).json({ error: error.code, requestId });
}

function rawInput(req: Request, res: Response) {
  if (req.method === "GET") {
    if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) > 0) {
      throw new ServiceError("INVALID_REQUEST");
    }
    return Promise.resolve(noBody);
  }
  if (!req.is("application/json") || (req.get("content-encoding") ?? "identity") !== "identity") {
    throw new ServiceError("UNSUPPORTED_MEDIA_TYPE");
  }
  return new Promise<Buffer>((resolve, reject) => {
    json(req, res, (error?: { status?: number }) => {
      if (error?.status === 413) reject(new ServiceError("BODY_TOO_LARGE"));
      else if (error) reject(new ServiceError("INVALID_REQUEST"));
      else resolve(Buffer.isBuffer(req.body) ? req.body : noBody);
    });
  });
}

function decodeInput(bytes: Buffer, operation: typeof operations[number]) {
  if (operation.method === "GET") return {};
  try {
    const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (inputSchemas[operation.id].safeParse(body).success) return body;
  } catch { /* Invalid JSON and schema violations use the same response. */ }
  throw new ServiceError("INVALID_REQUEST");
}

async function dispatch(req: Request, res: Response, requestId: string, signal: AbortSignal) {
  if (!env.SERVICE_API_ENABLED) throw new ServiceError("NOT_AVAILABLE");
  if (!(req.socket instanceof TLSSocket) || !req.socket.authorized) throw new ServiceError("FORBIDDEN");
  if (req.get("origin") || req.get("cookie") || req.get("sec-fetch-site")) throw new ServiceError("FORBIDDEN");

  if (req.originalUrl.includes("?") || (req.headersDistinct.authorization?.length ?? 0) > 1 ||
    (req.headersDistinct["x-mds-delegation"]?.length ?? 0) > 1) throw new ServiceError("INVALID_REQUEST");
  if (req.path.startsWith(`${pairingPath}/`)) return dispatchPairing(req, res, requestId, signal, rawInput);

  const operation = operations.find(({ method, path }) => req.method === method && req.path === servicePath + path);
  if (!operation) throw new ServiceError("NOT_AVAILABLE");

  const credential = parseCredential(req.get("authorization"));
  const token = await prisma.apiToken.findUnique({
    where: { tenantId_id: { tenantId: credential.tenantId, id: credential.id } }, include: { account: true },
  });
  if (!matchesCredential(credential.secret, token?.verifier) || !token ||
    !validCredential(token.account, token, env.SERVICE_API_AUDIENCE)) throw new ServiceError("UNAUTHENTICATED");
  signal.throwIfAborted();

  const account = token.account;
  const peer = peerFingerprint(req);
  const paired = await pairedAccess(prisma, account, token, peer);
  const tenantId = account.tenantId;
  const retry = await consumeLimits(prisma, [
    { key: `tenant:${tenantId}`, limit: TENANT_RATE },
    { key: `account:${account.id}`, limit: account.rateLimit },
    { key: `token:${token.id}`, limit: token.rateLimit },
    { key: `operation:${token.id}:${operation.id}`, limit: operation.rate },
  ], minute);
  if (retry) throw new ServiceError("RATE_LIMITED", retry);
  const auditLimit = await consumeLimits(prisma, [{ key: `audit:${tenantId}`, limit: 5_000 }], day);
  if (auditLimit) throw new ServiceError("RATE_LIMITED", auditLimit);

  let binding: ServiceBinding | null = null;
  let actorId: string | undefined;
  let runId: string | undefined;
  try {
    const bytes = await rawInput(req, res);
    const input = decodeInput(bytes, operation);
    signal.throwIfAborted();
    const proof = req.get("x-mds-delegation");
    let grant: ReturnType<typeof verifyDelegation> = null;
    let role: "admin" | "manager" | "user" | undefined;
    if (account.mode === "DELEGATED") {
      if (!identityAvailable) throw new ServiceError("NOT_AVAILABLE");
      const key = paired?.credential.delegation && normalizeKey(paired.credential.delegation);
      grant = verifyDelegation(proof, key ? { ...account, ...key } : account, token, operation.id, bytes);
      if (!grant) throw new ServiceError("FORBIDDEN");
      binding = await prisma.serviceBinding.findUnique({
        where: { tenantId_accountId_issuer_subject: { tenantId, accountId: account.id, issuer: grant.iss, subject: grant.sub } },
      });
      if (!binding || binding.revokedAt) throw new ServiceError("FORBIDDEN");
      const membership = await resolveMembership(tenantId, binding.userId, signal);
      if (!membership) throw new ServiceError("FORBIDDEN");
      actorId = membership.userId;
      role = membership.role;
      runId = grant.run;
    } else if (proof !== undefined) {
      throw new ServiceError("FORBIDDEN");
    }
    const license = await freshServiceLicense(account, signal);
    const effective = pairingOperations(effectiveOperations(account, token, license, tenantId, role), paired?.pairing ?? null, role);
    if (!effective.some(({ id }) => id === operation.id)) throw new ServiceError("FORBIDDEN");
    signal.throwIfAborted();

    const output = await prisma.$transaction(async (tx) => {
      if (!await lockAccount(tx, tenantId, account.id, true)) throw new ServiceError("UNAUTHENTICATED");
      const currentToken = await tx.apiToken.findUnique({
        where: { tenantId_id: { tenantId, id: token.id } }, include: { account: true },
      });
      if (!currentToken || !validCredential(currentToken.account, currentToken, env.SERVICE_API_AUDIENCE) ||
        currentToken.grantVersion !== token.grantVersion || currentToken.account.grantVersion !== account.grantVersion) {
        throw new ServiceError("UNAUTHENTICATED");
      }
      signal.throwIfAborted();
      const currentPair = await pairedAccess(tx, currentToken.account, currentToken, peer);
      if (Boolean(currentPair) !== Boolean(paired)) throw new ServiceError("UNAUTHENTICATED");
      const now = new Date();
      if (grant && binding) {
        if (grant.exp * 1_000 <= now.getTime()) throw new ServiceError("FORBIDDEN");
        const inserted = await tx.serviceNonce.createMany({
          data: { accountId: account.id, nonce: grant.jti, expiresAt: new Date(grant.exp * 1_000) },
          skipDuplicates: true,
        });
        if (!inserted.count) return { error: "REPLAY" } as const;

        const runKey = { tenantId, accountId: account.id, bindingId: binding.id, runId: grant.run };
        // A run check and cancellation must serialize even when they use different tokens.
        const lock = `${account.id}:${binding.id}:${grant.run}`;
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
        const cancelled = await tx.serviceRunCancellation.findUnique({
          where: { tenantId_accountId_bindingId_runId: runKey },
        });
        if (operation.id !== "integration.run.cancel" && cancelled && cancelled.expiresAt > now) {
          return { error: "RUN_CANCELLED" } as const;
        }
        if (operation.id === "integration.run.cancel") {
          const expiresAt = new Date(now.getTime() + AUDIT_DAYS * day);
          await tx.serviceRunCancellation.upsert({
            where: { tenantId_accountId_bindingId_runId: runKey }, create: { ...runKey, expiresAt },
            update: cancelled && cancelled.expiresAt > now ? {} : { expiresAt },
          });
          await tx.integrationDraft.deleteMany({ where: runKey });
        }
      }

      signal.throwIfAborted();
      await tx.apiToken.update({
        where: { tenantId_id: { tenantId, id: token.id } },
        data: { lastUsedAt: now, ...(operation.id === "integration.connection.verify" ? { lastVerifiedAt: now } : {}) },
      });
      await audit(tx, { tenantId, accountId: account.id, tokenId: token.id, requestId, actorId, runId, operation: operation.id });
      signal.throwIfAborted();

      const auth = { user: { id: actorId ?? "", role: role ?? "public" as const,
        tenant: { id: tenantId, name: account.tenantName, slug: account.tenantSlug },
        provider: "carpenters" as const, email: "", login: "" }, license };
      switch (operation.id) {
        case "tags.draft":
        case "import.draft": {
          if (!actorId || !runId || !currentPair || !binding) throw new ServiceError("FORBIDDEN");
          const parsed = inputSchemas[operation.id].parse(input);
          const { projectId } = parsed;
          if (!currentPair.pairing.projectIds.includes(projectId) || !await tx.assetProject.findFirst({
            where: { ...projectAccess(auth, true), id: projectId }, select: { id: true },
          })) throw new ServiceError("FORBIDDEN");
          if ("tagIds" in parsed) {
            if (!await tx.image.findFirst({ where: { AND: [assetAccess(auth, "manage"), { id: parsed.imageId,
              projectId, ownerTenantId: tenantId, assetScope: "PROJECT", status: "READY",
              policyRevision: parsed.assetRevision, contentHash: parsed.contentHash }] },
              select: { id: true } }) || await tx.tag.count({ where: { id: { in: parsed.tagIds } } }) !== parsed.tagIds.length) {
              throw new ServiceError("FORBIDDEN");
            }
          } else if (parsed.items.some((item) => item.byteSize > env.MAX_UPLOAD_BYTES)) throw new ServiceError("BODY_TOO_LARGE");
          const key = { tenantId, accountId: account.id, bindingId: binding.id, runId, operation: operation.id };
          const inputHash = digest(bytes);
          const draft = await tx.integrationDraft.upsert({ where: { tenantId_accountId_bindingId_runId_operation: key },
            create: { ...key, projectId, actorId, inputHash, input: parsed, expiresAt: new Date(now.getTime() + 7 * day) }, update: {} });
          if (draft.inputHash !== inputHash) throw new ServiceError("REPLAY");
          return outputs[operation.id].parse({ id: draft.id, status: "DRAFT" });
        }
        case "library.search":
        case "library.read.metadata": {
          if (!actorId || !role || !currentPair) throw new ServiceError("FORBIDDEN");
          const filter = operation.id === "library.search" ? inputSchemas["library.search"].parse(input)
            : inputSchemas["library.read.metadata"].parse(input);
          const { projectId, after } = filter;
          const imageId = "imageId" in filter ? filter.imageId : undefined;
          const query = "query" in filter ? filter.query : undefined;
          if (projectId && (!currentPair.pairing.projectIds.includes(projectId) || !await tx.assetProject.findFirst({
            where: { ...projectAccess(auth), id: projectId }, select: { id: true },
          }))) throw new ServiceError("FORBIDDEN");
          const rows = await tx.image.findMany({ where: { AND: [assetAccess(auth, "view"), { ownerTenantId: tenantId,
            projectId: projectId ?? null, status: "READY",
            assetScope: projectId ? "PROJECT" : { in: ["TENANT", "SHARED"] },
            dataClass: { in: projectId ? ["PUBLIC", "INTERNAL"] : ["PUBLIC", "INTERNAL", "UNKNOWN"] },
            ...(query ? { OR: [
              { title: { contains: query, mode: "insensitive" } },
              { tags: { some: { tag: { OR: [{ name: { contains: query, mode: "insensitive" } },
                { aliases: { some: { name: { contains: query, mode: "insensitive" } } } }] } } } },
            ] } : {}),
            id: { ...(imageId ? { equals: imageId } : {}), ...(after ? { gt: after } : {}) },
          }] }, orderBy: { id: "asc" }, take: 21, select: { id: true, title: true, projectId: true, policyRevision: true } });
          const images = rows.slice(0, 20);
          return outputs["library.read.metadata"].parse({ images, nextCursor: rows.length > 20 ? images.at(-1)!.id : null });
        }
        case "integration.capabilities":
          return outputs[operation.id].parse({ version: SCHEMA_VERSION, policyVersion: POLICY_VERSION,
            mode: account.mode, capabilities: effective.map(({ id, method, path }) =>
              ({ id, method, path, dataClass: "INTERNAL", scope: id })) });
        case "integration.connection.verify":
          return outputs[operation.id].parse({ status: "verified", version: SCHEMA_VERSION, verifiedAt: now.toISOString() });
        case "integration.run.cancel":
          return outputs[operation.id].parse({ status: "cancelled", runId });
      }
    }, { maxWait: 1_000, timeout: 3_000 });
    if ("error" in output) throw new ServiceError(output.error);
    return output;
  } catch (error) {
    await audit(prisma, { tenantId, accountId: account.id, tokenId: token.id, requestId, actorId, runId,
      operation: operation.id, result: "DENIED", reason: error instanceof ServiceError ? error.code : "DEPENDENCY_UNAVAILABLE",
    }).catch(() => console.error("Integration audit write failed"));
    throw error;
  }
}

export function createServiceApp() {
  const app = express();
  let activeRequests = 0;
  app.disable("x-powered-by");
  app.use(async (req, res) => {
    const requestId = randomUUID();
    res.set({ "Cache-Control": "no-store", "X-Request-ID": requestId, "X-Content-Type-Options": "nosniff" });
    if (activeRequests >= 32) return problem(res, requestId, new ServiceError("RATE_LIMITED", 1));
    activeRequests++;
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once("close", onClose);
    const timer = setTimeout(() => {
      abort.abort();
      if (!res.headersSent) res.set("Connection", "close");
      problem(res, requestId, new ServiceError("DEADLINE_EXCEEDED"));
    }, DEADLINE_MS);
    try {
      const result = await dispatch(req, res, requestId, abort.signal);
      if (abort.signal.aborted) return;
      const body = JSON.stringify(result);
      if (Buffer.byteLength(body) > RESPONSE_LIMIT) throw new ServiceError("DEPENDENCY_UNAVAILABLE");
      res.type("application/json").send(body);
    } catch (error) {
      if (!abort.signal.aborted) {
        if (!(error instanceof ServiceError)) console.error("Integration service request failed", { requestId });
        problem(res, requestId, error instanceof ServiceError ? error : new ServiceError("DEPENDENCY_UNAVAILABLE"));
      }
    } finally {
      clearTimeout(timer);
      res.off("close", onClose);
      activeRequests--;
    }
  });
  return app;
}
