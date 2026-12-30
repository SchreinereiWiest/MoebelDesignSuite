import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { projectAccess } from "../assets/access.js";
import { prisma } from "../db/prisma.js";
import { AppError } from "../lib/errors.js";
import { identifier, ServiceError, uuid } from "./contracts.js";
import { normalizeKey } from "./credentials.js";
import { pairingEnabled, publicPairing } from "./pairing.js";
import { fingerprint } from "./pairing-contract.js";
import { resolveMembership } from "./policy.js";
import { administer, lockAccount } from "./store.js";

export const pairingAdmin = Router();
const params = z.strictObject({ id: uuid });
const approval = z.strictObject({ fingerprint, confirmed: z.literal(true), subject: identifier.optional(),
  userId: uuid.optional(), existingAccountId: uuid.optional() });

pairingAdmin.get("/", async (req, res) => {
  const rows = await prisma.servicePairing.findMany({ where: { tenantId: req.auth!.user.tenant.id },
    orderBy: { createdAt: "desc" }, take: 50, include: {
      exchanges: { where: { parentToken: null }, orderBy: { expiresAt: "desc" }, take: 1 },
      credentials: { orderBy: { generation: "desc" }, take: 1,
        select: { expiresAt: true, fingerprint: true, generation: true, token: { select: { revokedAt: true, expiresAt: true } } } },
    } });
  res.json({ available: pairingEnabled, data: rows.map(({ credentials: [current], ...row }) => {
    const result = publicPairing(row, current && { expiresAt: current.token.expiresAt,
      fingerprint: current.fingerprint, generation: current.generation });
    return { ...result, status: current?.token.revokedAt ? "REVOKED" : result.status };
  }) });
});

pairingAdmin.get("/drafts", async (req, res) => {
  const tenantId = req.auth!.user.tenant.id;
  const projects = await prisma.assetProject.findMany({ where: projectAccess(req.auth!, true), select: { id: true } });
  const data = await prisma.integrationDraft.findMany({ where: { tenantId, projectId: { in: projects.map(({ id }) => id) },
    expiresAt: { gt: new Date() } }, orderBy: { createdAt: "desc" }, take: 25,
    select: { id: true, projectId: true, operation: true, createdAt: true, input: true } });
  res.json({ data });
});

pairingAdmin.post("/:id/approve", async (req, res) => {
  if (!pairingEnabled) throw new ServiceError("NOT_AVAILABLE");
  const { id } = params.parse(req.params);
  const input = approval.parse(req.body);
  const { user, license } = req.auth!;
  const tenantId = user.tenant.id;
  const row = await prisma.servicePairing.findFirst({ where: { id, tenantId, accountId: null, revokedAt: null },
    include: { exchanges: { where: { parentToken: null, expiresAt: { gt: new Date() } }, take: 1 } } });
  const pending = row?.exchanges[0];
  if (!row || !pending || pending.fingerprint !== input.fingerprint) throw new AppError(404, "Offene Paarung nicht gefunden");
  const key = pending.delegation && normalizeKey(pending.delegation);
  const mode = key ? "DELEGATED" : "MACHINE";
  if (key && (!input.userId || !input.subject || !await resolveMembership(tenantId, input.userId))) {
    throw new AppError(400, "Eine aktive CP-Mitgliedschaft und ein bestätigtes Subject sind erforderlich");
  }
  if (!key && (input.userId || input.subject)) throw new AppError(400, "Diese Paarung verwendet keine Delegation");
  if (row.projectIds.length && await prisma.assetProject.count({ where: {
    ...projectAccess({ user, license }, true), id: { in: row.projectIds },
  } }) !== row.projectIds.length) throw new AppError(403, "Für die beantragten Projekte fehlt der Verwaltungszugriff");

  const accountId = input.existingAccountId ?? randomUUID();
  await administer({ tenantId, actorId: user.id, approverId: user.id, accountId, resourceId: id,
    operation: "pairing.approve" }, async (tx) => {
    if (input.existingAccountId) {
      if (!await lockAccount(tx, tenantId, accountId)) throw new AppError(404, "Dienstkonto nicht gefunden");
      const existing = await tx.serviceAccount.findUniqueOrThrow({ where: { id: accountId } });
      const registered = await tx.servicePairing.findUnique({ where: { accountId } });
      if (registered || !existing.active || existing.mode !== mode || existing.audience !== row.audience ||
        (key && existing.issuer !== row.peer) || row.scopes.some((scope) => !existing.scopes.includes(scope))) {
        throw new AppError(409, "Bestehendes Konto und beantragte Paarung stimmen nicht überein");
      }
      if (key && !await tx.serviceBinding.findFirst({ where: { tenantId, accountId, issuer: row.peer,
        subject: input.subject, userId: input.userId, revokedAt: null } })) {
        throw new AppError(409, "Die vorhandene Identitätsbindung stimmt nicht überein");
      }
    } else {
      await tx.serviceAccount.create({ data: { id: accountId, tenantId, tenantName: user.tenant.name, tenantSlug: user.tenant.slug,
        name: row.peer, purpose: "Harness", mode, audience: row.audience, active: true, scopes: row.scopes,
        rateLimit: 30, createdBy: user.id, ...(key ? { issuer: row.peer, ...key } : {}) } });
      if (key) await tx.serviceBinding.create({ data: { tenantId, accountId, issuer: row.peer,
        subject: input.subject!, userId: input.userId!, createdBy: user.id } });
    }
    const updated = await tx.servicePairing.updateMany({ where: { id, tenantId, revokedAt: null, accountId: null,
      exchanges: { some: { id: pending.id, expiresAt: { gt: new Date() } } } }, data: { accountId, createdBy: user.id } });
    if (!updated.count) throw new AppError(409, "Paarung erneut laden");
  });
  res.sendStatus(204);
});

pairingAdmin.post("/:id/revoke", async (req, res) => {
  const { id } = params.parse(req.params);
  z.strictObject({}).parse(req.body);
  const { user } = req.auth!;
  const tenantId = user.tenant.id;
  await administer({ tenantId, actorId: user.id, resourceId: id, operation: "pairing.revoke" }, async (tx) => {
    const row = await tx.servicePairing.findFirst({ where: { id, tenantId } });
    if (!row) throw new AppError(404, "Paarung nicht gefunden");
    if (row.accountId) await lockAccount(tx, tenantId, row.accountId);
    const current = await tx.servicePairing.update({ where: { id }, data: { revokedAt: new Date() } });
    if (current.accountId && current.activatedAt) {
      await tx.apiToken.updateMany({ where: { tenantId, accountId: current.accountId, revokedAt: null }, data: { revokedAt: new Date() } });
    }
  });
  res.sendStatus(204);
});
