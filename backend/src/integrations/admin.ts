import { randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { getSuiteLicense } from "../auth/licensing.js";
import { requirePermission } from "../auth/middleware.js";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import type { Prisma } from "../generated/prisma/client.js";
import { AppError } from "../lib/errors.js";
import {
  AUDIT_DAYS, identifier, INTEGRATION_FEATURE, operations, POLICY_VERSION, profiles, reservedScopes, SCHEMA_VERSION,
  ServiceError, serviceScopeList, TENANT_RATE, uuid,
} from "./contracts.js";
import { createCredential, normalizeKey } from "./credentials.js";
import {
  currentLicenseAllows, effectiveOperations, identityAvailable, pairingOperations, resolveMembership, scopeFits,
} from "./policy.js";
import { administer, auditCutoff, lockAccount } from "./store.js";
import { integrationErrors } from "./http-errors.js";
import { computeAdmin } from "./compute-admin.js";
import { computeStatus } from "./compute-pairing.js";
import { computeConfigured } from "./compute-transport.js";
import { pairingAdmin } from "./pairing-admin.js";

export const integrationsRouter = Router();
integrationsRouter.use(requirePermission("manageCompanySettings"), async (request, response, next) => {
  response.set({ "Cache-Control": "no-store", "X-Request-ID": randomUUID() });
  const { user } = request.auth!;
  const license = await getSuiteLicense(user.tenant, true, AbortSignal.timeout(3_000));
  if (!currentLicenseAllows(license, user.tenant.id, INTEGRATION_FEATURE)) {
    throw new AppError(403, "Das Lizenzmodul für Integrationen fehlt");
  }
  request.auth!.license = license;
  next();
});

integrationsRouter.use("/pairings", pairingAdmin);
integrationsRouter.use("/compute", computeAdmin);

const accountFields = {
  id: true, name: true, purpose: true, mode: true, audience: true, active: true, scopes: true,
  grantVersion: true, policyVersion: true, rateLimit: true, issuer: true, keyId: true, createdAt: true, createdBy: true,
  pairings: { select: { id: true } },
} satisfies Prisma.ServiceAccountSelect;
const tokenFields = {
  id: true, label: true, prefix: true, scopes: true, grantVersion: true, policyVersion: true, rateLimit: true,
  expiresAt: true, revokedAt: true, rotatedAt: true, lastUsedAt: true, lastVerifiedAt: true, createdAt: true, createdBy: true,
} satisfies Prisma.ApiTokenSelect;

const accountId = z.strictObject({ accountId: uuid });
const tokenId = accountId.extend({ tokenId: uuid });
const bindingId = accountId.extend({ bindingId: uuid });
const page = z.strictObject({ after: uuid.optional() });
const accountInput = z.strictObject({
  name: z.string().trim().min(1).max(80),
  purpose: z.string().trim().min(1).max(240),
  scopes: serviceScopeList,
  rateLimit: z.int().min(1).max(120),
});
const trustInput = z.strictObject({ issuer: identifier, publicKey: z.string().max(240) });
const createAccount = accountInput.extend({ mode: z.enum(["MACHINE", "DELEGATED"]), trust: trustInput.optional() });
const updateAccount = accountInput.partial().extend({
  grantVersion: z.int().positive(), active: z.boolean().optional(), trust: trustInput.optional(),
});
const createToken = z.strictObject({
  label: z.string().trim().min(1).max(80), scopes: serviceScopeList, rateLimit: z.int().min(1).max(120),
  days: z.int().min(1).max(90),
});
const rotateToken = z.strictObject({ days: z.int().min(1).max(90), overlapMinutes: z.int().min(0).max(15) });
const settingsSchema = z.strictObject({
  aiEnabled: z.boolean(), pauseNewJobs: z.boolean(),
  maxBatchImages: z.int().min(1).max(500), maxActiveJobs: z.int().min(1).max(4),
});
const defaults = { aiEnabled: false, pauseNewJobs: true, maxBatchImages: 100, maxActiveJobs: 1 };

const pageSize = 25;
const cursorWhere = (after?: string) => after ? { id: { gt: after } } : {};
function paginate<T extends { id: string }>(rows: T[]) {
  const data = rows.slice(0, pageSize);
  return { data, nextCursor: rows.length > pageSize ? data.at(-1)!.id : null };
}
function context(request: Request, operation: string, accountId?: string, tokenId?: string, resourceId?: string) {
  const user = request.auth!.user;
  return { tenantId: user.tenant.id, actorId: user.id, operation, accountId, tokenId, resourceId,
    requestId: request.res!.get("X-Request-ID") };
}
async function accountFor(db: Prisma.TransactionClient, tenantId: string, id: string, lock = false) {
  if (lock && !await lockAccount(db, tenantId, id)) throw new AppError(404, "Dienstkonto nicht gefunden");
  const account = await db.serviceAccount.findUnique({ where: { tenantId_id: { tenantId, id } } });
  if (!account) throw new AppError(404, "Dienstkonto nicht gefunden");
  return account;
}

function trustFields(mode: "MACHINE" | "DELEGATED", trust?: z.infer<typeof trustInput>): Partial<{ issuer: string; publicKey: string; keyId: string }> {
  if (!trust) return {};
  if (mode === "MACHINE") throw new AppError(400, "Maschinenkonten verwenden keine Delegation");
  const key = normalizeKey(trust.publicKey);
  if (!key) throw new AppError(400, "Ein öffentlicher Ed25519-Schlüssel im SPKI-Format ist erforderlich");
  return { issuer: trust.issuer, ...key };
}

function checkScopes(scopes: string[], mode: "MACHINE" | "DELEGATED", accountScopes = scopes) {
  if (scopes.some((scope) => !accountScopes.includes(scope) ||
    !operations.some((operation) => operation.id === scope && scopeFits(operation, mode)))) {
    throw new AppError(400, "Ein Recht ist für Konto oder Betriebsmodus nicht verfügbar");
  }
}
function future(days: number) { return new Date(Date.now() + days * 86_400_000); }

integrationsRouter.get("/configuration", async (req, res) => {
  const tenantId = req.auth!.user.tenant.id;
  const settings = await prisma.integrationSetting.findUnique({ where: { tenantId } });
  res.json({
    available: env.SERVICE_API_ENABLED, audience: env.SERVICE_API_AUDIENCE ?? null,
    identityAvailable, policyVersion: POLICY_VERSION, schemaVersion: SCHEMA_VERSION, auditDays: AUDIT_DAYS,
    tenantRateLimit: TENANT_RATE, uploadMaxBytes: env.MAX_UPLOAD_BYTES,
    profiles, operations, reservedScopes, settings: settings ?? defaults,
    provider: { status: computeStatus(computeConfigured ? await prisma.computePairing.findUnique({ where: { tenantId } }) : null).status, capabilities: [] },
  });
});
integrationsRouter.put("/configuration", async (req, res) => {
  const data = settingsSchema.parse(req.body);
  if (data.aiEnabled || !data.pauseNewJobs) {
    const row = computeConfigured && await prisma.computePairing.findUnique({ where: { tenantId: req.auth!.user.tenant.id } });
    if (!row || computeStatus(row).status !== "READY") throw new ServiceError("NOT_AVAILABLE");
  }
  const event = context(req, "integration.settings.update");
  res.json(await administer(event, (tx) => tx.integrationSetting.upsert({
    where: { tenantId: event.tenantId }, create: { tenantId: event.tenantId, ...data }, update: data,
  })));
});

integrationsRouter.get("/accounts", async (req, res) => {
  const { after } = page.parse(req.query);
  const items = await prisma.serviceAccount.findMany({
    where: { tenantId: req.auth!.user.tenant.id, ...cursorWhere(after) },
    orderBy: { id: "asc" }, take: pageSize + 1, select: accountFields,
  });
  res.json(paginate(items));
});
integrationsRouter.get("/accounts/:accountId", async (req, res) => {
  const { accountId: id } = accountId.parse(req.params);
  const account = await prisma.serviceAccount.findUnique({
    where: { tenantId_id: { tenantId: req.auth!.user.tenant.id, id } }, select: accountFields,
  });
  if (!account) throw new AppError(404, "Dienstkonto nicht gefunden");
  res.json(account);
});
integrationsRouter.post("/accounts", async (req, res) => {
  if (!env.SERVICE_API_AUDIENCE) throw new AppError(409, "Die Installation benötigt eine feste Audience");
  const input = createAccount.parse(req.body);
  const tenant = req.auth!.user.tenant;
  const id = randomUUID();
  const event = context(req, "integration.account.create", id);
  checkScopes(input.scopes, input.mode);
  const { trust, ...fields } = input;
  const data = await administer(event, (tx) => tx.serviceAccount.create({
    data: { ...fields, ...trustFields(fields.mode, trust), id, tenantId: tenant.id,
      tenantName: tenant.name, tenantSlug: tenant.slug, audience: env.SERVICE_API_AUDIENCE!, createdBy: event.actorId },
    select: accountFields,
  }));
  res.status(201).json(data);
});
integrationsRouter.patch("/accounts/:accountId", async (req, res) => {
  const { accountId: id } = accountId.parse(req.params);
  const { grantVersion, trust, ...update } = updateAccount.parse(req.body);
  const event = context(req, "integration.account.update", id);
  const tenant = req.auth!.user.tenant;
  const data = await administer(event, async (tx) => {
    const current = await accountFor(tx, event.tenantId, id, true);
    if (grantVersion !== current.grantVersion) throw new AppError(409, "Dienstkonto erneut laden");
    if (trust && await tx.servicePairing.findUnique({ where: { accountId: id } })) {
      throw new AppError(409, "Vertrauensschlüssel werden über die Harness-Paarung gewechselt");
    }
    const keys = trustFields(current.mode, trust);
    const issuerChanged = keys.issuer !== undefined && keys.issuer !== current.issuer;
    if ((update.active ?? current.active) && current.mode === "DELEGATED") {
      const issuer = keys.issuer ?? current.issuer;
      const activeBinding = issuer && !issuerChanged && await tx.serviceBinding.findFirst({
        where: { tenantId: tenant.id, accountId: id, issuer, revokedAt: null }, select: { id: true },
      });
      if (!identityAvailable || !(keys.publicKey ?? current.publicKey) || !activeBinding) {
        throw new AppError(409, "Eine aktive Identitätsbindung und ein Vertrauensschlüssel sind erforderlich. Bei Ausstellerwechsel zuerst das Konto sperren.");
      }
    }
    if (issuerChanged) {
      await tx.serviceBinding.updateMany({ where: { tenantId: tenant.id, accountId: id, revokedAt: null },
        data: { revokedAt: new Date() } });
    }
    if (update.scopes) {
      checkScopes(update.scopes, current.mode);
      const removed = current.scopes.filter((scope) => !update.scopes!.some((next) => next === scope));
      if (removed.length) {
        const tokens = await tx.apiToken.findMany({ where: { tenantId: tenant.id, accountId: id, scopes: { hasSome: removed } },
          select: { id: true, scopes: true } });
        for (const token of tokens) {
          await tx.apiToken.update({ where: { tenantId_id: { tenantId: tenant.id, id: token.id } },
            data: { scopes: token.scopes.filter((scope) => !removed.includes(scope)), grantVersion: { increment: 1 } } });
        }
      }
    }
    return tx.serviceAccount.update({ where: { tenantId_id: { tenantId: tenant.id, id } },
      data: { ...update, ...keys, tenantName: tenant.name, tenantSlug: tenant.slug, grantVersion: { increment: 1 } }, select: accountFields });
  });
  res.json(data);
});

integrationsRouter.get("/accounts/:accountId/tokens", async (req, res) => {
  const { accountId: id } = accountId.parse(req.params);
  const { after } = page.parse(req.query);
  const tenantId = req.auth!.user.tenant.id;
  await accountFor(prisma, tenantId, id);
  res.json(paginate(await prisma.apiToken.findMany({
    where: { tenantId, accountId: id, ...cursorWhere(after) }, orderBy: { id: "asc" }, take: pageSize + 1, select: tokenFields,
  })));
});
integrationsRouter.post("/accounts/:accountId/tokens", async (req, res) => {
  const { accountId: id } = accountId.parse(req.params);
  const { days, ...input } = createToken.parse(req.body);
  const secret = createCredential(req.auth!.user.tenant.id);
  const event = context(req, "integration.token.create", id, secret.id);
  const token = await administer(event, async (tx) => {
    const account = await accountFor(tx, event.tenantId, id, true);
    if (await tx.servicePairing.findUnique({ where: { accountId: id } })) throw new AppError(409, "Tokens werden über die Harness-Paarung ausgestellt");
    checkScopes(input.scopes, account.mode, account.scopes);
    if (input.rateLimit > account.rateLimit) throw new AppError(400, "Das Tokenlimit muss innerhalb des Kontolimits liegen");
    return tx.apiToken.create({ data: { ...input, id: secret.id, prefix: secret.prefix, verifier: secret.verifier,
      tenantId: event.tenantId, accountId: id, expiresAt: future(days), createdBy: event.actorId }, select: tokenFields });
  });
  res.status(201).json({ token, secret: secret.secret });
});

async function ownedToken(db: Prisma.TransactionClient, tenantId: string, accountId: string, id: string) {
  const token = await db.apiToken.findFirst({ where: { tenantId, accountId, id } });
  if (!token) throw new AppError(404, "Token nicht gefunden");
  return token;
}

integrationsRouter.post("/accounts/:accountId/tokens/:tokenId/rotate", async (req, res) => {
  const ids = tokenId.parse(req.params);
  const { days, overlapMinutes } = rotateToken.parse(req.body);
  const secret = createCredential(req.auth!.user.tenant.id);
  const event = context(req, "integration.token.rotate", ids.accountId, ids.tokenId, secret.id);
  const token = await administer(event, async (tx) => {
    const account = await accountFor(tx, event.tenantId, ids.accountId, true);
    if (await tx.servicePairing.findUnique({ where: { accountId: ids.accountId } })) throw new AppError(409, "Tokens werden über die Harness-Paarung rotiert");
    const old = await ownedToken(tx, event.tenantId, ids.accountId, ids.tokenId);
    const now = new Date();
    if (old.revokedAt || old.rotatedAt || old.expiresAt <= now) throw new AppError(409, "Dieses Token kann nicht mehr rotiert werden");
    await tx.apiToken.update({ where: { tenantId_id: { tenantId: event.tenantId, id: old.id } },
      data: { rotatedAt: now, ...(overlapMinutes === 0 ? { revokedAt: now } : {}),
        expiresAt: new Date(Math.min(old.expiresAt.getTime(), now.getTime() + overlapMinutes * 60_000)) } });
    return tx.apiToken.create({ data: { id: secret.id, prefix: secret.prefix, verifier: secret.verifier,
      scopes: old.scopes.filter((scope) => account.scopes.includes(scope)), label: old.label,
      rateLimit: Math.min(old.rateLimit, account.rateLimit), accountId: ids.accountId, tenantId: event.tenantId,
      expiresAt: future(days), createdBy: event.actorId }, select: tokenFields });
  });
  res.status(201).json({ token, secret: secret.secret });
});
integrationsRouter.post("/accounts/:accountId/tokens/:tokenId/revoke", async (req, res) => {
  const ids = tokenId.parse(req.params);
  z.strictObject({}).parse(req.body);
  const event = context(req, "integration.token.revoke", ids.accountId, ids.tokenId);
  await administer(event, async (tx) => {
    await accountFor(tx, event.tenantId, ids.accountId, true);
    const token = await ownedToken(tx, event.tenantId, ids.accountId, ids.tokenId);
    if (!token.revokedAt) await tx.apiToken.update({ where: { id: token.id },
      data: { revokedAt: new Date(), grantVersion: { increment: 1 } } });
  });
  res.sendStatus(204);
});

integrationsRouter.get("/accounts/:accountId/bindings", async (req, res) => {
  const { accountId: id } = accountId.parse(req.params);
  const { after } = page.parse(req.query);
  const tenantId = req.auth!.user.tenant.id;
  await accountFor(prisma, tenantId, id);
  res.json(paginate(await prisma.serviceBinding.findMany({
    where: { tenantId, accountId: id, ...cursorWhere(after) }, orderBy: { id: "asc" }, take: pageSize + 1,
  })));
});
integrationsRouter.post("/accounts/:accountId/bindings", async (req, res) => {
  const { accountId: id } = accountId.parse(req.params);
  const input = z.strictObject({ subject: identifier, userId: uuid, confirmed: z.literal(true) }).parse(req.body);
  const event = context(req, "integration.binding.create", id);
  const current = await accountFor(prisma, event.tenantId, id);
  if (current.mode !== "DELEGATED" || !current.issuer || !current.keyId) throw new AppError(409, "Zuerst die Vertrauensdaten hinterlegen");
  if (!await resolveMembership(event.tenantId, input.userId)) throw new AppError(404, "Aktive Mitgliedschaft nicht gefunden");
  const resourceId = randomUUID();
  res.status(201).json(await administer({ ...event, resourceId, approverId: event.actorId }, async (tx) => {
    const account = await accountFor(tx, event.tenantId, id, true);
    if (account.grantVersion !== current.grantVersion) throw new AppError(409, "Dienstkonto erneut laden");
    const key = { tenantId: event.tenantId, accountId: id, issuer: current.issuer!, subject: input.subject };
    const existing = await tx.serviceBinding.findUnique({ where: { tenantId_accountId_issuer_subject: key } });
    if (existing && !existing.revokedAt) throw new AppError(409, "Diese Identität ist bereits gebunden");
    // A re-enrolled subject gets a fresh binding ID. Old run context never transfers.
    if (existing) await tx.serviceBinding.delete({ where: { id: existing.id } });
    await tx.serviceAccount.update({ where: { id }, data: { grantVersion: { increment: 1 } } });
    return tx.serviceBinding.create({ data: { ...key, id: resourceId, userId: input.userId, createdBy: event.actorId } });
  }));
});
integrationsRouter.post("/accounts/:accountId/bindings/:bindingId/revoke", async (req, res) => {
  const ids = bindingId.parse(req.params);
  z.strictObject({}).parse(req.body);
  const event = context(req, "integration.binding.revoke", ids.accountId, undefined, ids.bindingId);
  await administer(event, async (tx) => {
    const account = await accountFor(tx, event.tenantId, ids.accountId, true);
    const count = await tx.serviceBinding.updateMany({ where: {
      id: ids.bindingId, tenantId: event.tenantId, accountId: ids.accountId, revokedAt: null,
    }, data: { revokedAt: new Date() } });
    if (!count.count) throw new AppError(404, "Aktive Bindung nicht gefunden");
    const available = await tx.serviceBinding.count({
      where: { tenantId: event.tenantId, accountId: ids.accountId, issuer: account.issuer!, revokedAt: null },
    });
    await tx.serviceAccount.update({ where: { id: ids.accountId },
      data: { ...(available === 0 ? { active: false } : {}), grantVersion: { increment: 1 } } });
  });
  res.sendStatus(204);
});
integrationsRouter.get("/accounts/:accountId/tokens/:tokenId/effective", async (req, res) => {
  const ids = tokenId.parse(req.params);
  const input = z.strictObject({ bindingId: uuid.optional() }).parse(req.query);
  const tenantId = req.auth!.user.tenant.id;
  const account = await accountFor(prisma, tenantId, ids.accountId);
  const token = await ownedToken(prisma, tenantId, ids.accountId, ids.tokenId);
  let role;
  if (input.bindingId && account.mode === "DELEGATED") {
    const binding = await prisma.serviceBinding.findFirst({
      where: { id: input.bindingId, tenantId, accountId: ids.accountId, issuer: account.issuer!, revokedAt: null },
    });
    if (!binding) throw new AppError(404, "Aktive Bindung nicht gefunden");
    if (identityAvailable) role = (await resolveMembership(tenantId, binding.userId))?.role;
  }
  const pairing = await prisma.servicePairing.findUnique({ where: { accountId: account.id },
    include: { credentials: { where: { tokenId: token.id, expiresAt: { gt: new Date() } }, select: { tokenId: true } } } });
  const ops = pairing?.activatedAt && (pairing.revokedAt || !pairing.credentials.length) ? [] :
    pairingOperations(effectiveOperations(account, token, req.auth!.license!, tenantId, role), pairing?.activatedAt ? pairing : null, role);
  res.json({ operations: ops.map(({ id }) => id), role: role ?? null, mode: account.mode,
    licenseFeature: INTEGRATION_FEATURE, policyVersion: POLICY_VERSION });
});

const auditQuery = page.extend({
  accountId: uuid.optional(), actorId: uuid.optional(), runId: uuid.optional(),
  operation: identifier.optional(), result: z.enum(["OK", "DENIED"]).optional(),
  from: z.iso.datetime().optional(), to: z.iso.datetime().optional(),
});

async function auditWhere(req: Request) {
  const { after, from, to, ...filter } = auditQuery.parse(req.query);
  const tenantId = req.auth!.user.tenant.id;
  const cutoff = auditCutoff();
  const createdAt = { gte: from ? new Date(Math.max(Date.parse(from), cutoff.getTime())) : cutoff,
    ...(to ? { lte: new Date(to) } : {}) };
  const where: Prisma.IntegrationAuditWhereInput = { tenantId, ...filter, createdAt };
  if (after) {
    const cursor = await prisma.integrationAudit.findFirst({ where: { ...where, id: after }, select: { createdAt: true } });
    if (!cursor) throw new AppError(400, "Ungültige Seitennavigation");
    where.OR = [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: after } }];
  }
  return where;
}
const auditOrder = [{ createdAt: "desc" }, { id: "desc" }] satisfies Prisma.IntegrationAuditOrderByWithRelationInput[];
integrationsRouter.get("/audit", async (req, res) => {
  const where = await auditWhere(req);
  res.json(paginate(await prisma.integrationAudit.findMany({ where, orderBy: auditOrder, take: pageSize + 1 })));
});
integrationsRouter.get("/audit/export", async (req, res) => {
  const where = await auditWhere(req);
  const records = await administer(context(req, "integration.audit.export"),
    (tx) => tx.integrationAudit.findMany({ where, orderBy: auditOrder, take: 1001 }));
  const data = records.slice(0, 1000);
  res.attachment("design-suite-audit.json").json({ data, nextCursor: records.length > 1000 ? data.at(-1)!.id : null });
});

integrationsRouter.use(integrationErrors);

export { integrationErrors as integrationAdminErrors };
