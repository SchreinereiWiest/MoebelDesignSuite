import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { projectAccess } from "../assets/access.js";
import { prisma } from "../db/prisma.js";
import { AppError } from "../lib/errors.js";
import { ServiceError, uuid } from "./contracts.js";
import { checkComputeConnection, computeApproval, computeStatus, revokeComputeRemote } from "./compute-pairing.js";
import { computeConfigured } from "./compute-transport.js";
import { identityAvailable, resolveMembership } from "./policy.js";
import { administer } from "./store.js";

export const computeAdmin = Router();
computeAdmin.get("/", async (req, res) => {
  const row = await prisma.computePairing.findUnique({ where: { tenantId: req.auth!.user.tenant.id } });
  res.json(computeStatus(row));
});
computeAdmin.post("/approve", async (req, res) => {
  if (!computeConfigured || !identityAvailable) throw new ServiceError("NOT_AVAILABLE");
  const input = computeApproval.parse(req.body);
  const { user } = req.auth!;
  const tenantId = user.tenant.id;
  const member = await resolveMembership(tenantId, input.actorId);
  if (!member || !await prisma.assetProject.findFirst({ where: { id: input.projectId,
    AND: [projectAccess(req.auth!, true), { grants: { some: { tenantId, userId: input.actorId } } }],
  }, select: { id: true } })) throw new AppError(403, "Für Benutzer oder Projekt fehlt die Freigabe");
  const id = randomUUID();
  const row = await administer({ tenantId, actorId: user.id, resourceId: id, operation: "compute.approve" }, async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${`compute:${tenantId}`}, 0))`;
    const existing = await tx.computePairing.findUnique({ where: { tenantId } });
    if (existing && ((existing.status === "REVOKED" && (existing.nextCredential || existing.pending || (existing.envelope && existing.expiresAt && existing.expiresAt > new Date()))) ||
      (existing.status !== "REVOKED" && (!existing.expiresAt || existing.expiresAt > new Date())))) {
      throw new AppError(409, "Die vorhandene Verbindung muss erst widerrufen oder abgelaufen sein");
    }
    const data = { id, tenantName: user.tenant.name, tenantSlug: user.tenant.slug, actorId: input.actorId,
      projectId: input.projectId, scopes: input.scopes, status: "PENDING" };
    return tx.computePairing.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: { ...data,
      revision: { increment: 1 }, generation: 0, pending: null, envelope: null, nextCredential: null, remoteId: null,
      fingerprint: null, expiresAt: null, leaseUntil: null } });
  });
  res.status(202).json(computeStatus(row));
});
computeAdmin.post("/check", async (req, res) => {
  z.strictObject({}).parse(req.body);
  const tenantId = req.auth!.user.tenant.id;
  const row = await prisma.computePairing.findUnique({ where: { tenantId } });
  if (row?.status === "REVOKED") await revokeComputeRemote(row);
  else await checkComputeConnection(tenantId);
  res.json(computeStatus(await prisma.computePairing.findUnique({ where: { tenantId } })));
});
computeAdmin.post("/revoke", async (req, res) => {
  const { id } = z.strictObject({ id: uuid }).parse(req.body);
  const { user } = req.auth!;
  const tenantId = user.tenant.id;
  await administer({ tenantId, actorId: user.id, resourceId: id, operation: "compute.revoke" }, async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${`compute:${tenantId}`}, 0))`;
    const rows = await tx.computePairing.updateMany({ where: { id, tenantId }, data: { status: "REVOKED", leaseUntil: null } });
    if (!rows.count) throw new AppError(404, "Compute-Paarung nicht gefunden");
    await tx.computeJob.updateMany({ where: { tenantId, pairingId: id,
      status: { in: ["QUEUED", "WAITING_RESOURCES", "RUNNING", "CANCEL_REQUESTED"] } }, data: { status: "CANCEL_REQUESTED" } });
  });
  res.sendStatus(204);
});
