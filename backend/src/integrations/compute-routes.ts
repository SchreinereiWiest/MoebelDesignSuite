import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { AppError } from "../lib/errors.js";
import { INTEGRATION_FEATURE, ServiceError, uuid } from "./contracts.js";
import { findComputeAsset, newComputeExpiry, submitCompute } from "./compute-jobs.js";
import { computeConfigured } from "./compute-transport.js";
import { integrationErrors } from "./http-errors.js";
import { currentLicenseAllows, identityAvailable, resolveMembership } from "./policy.js";
import { audit } from "./store.js";

export const computeRouter = Router();
computeRouter.use((req, _res, next) => {
  if (!computeConfigured || !identityAvailable) throw new ServiceError("NOT_AVAILABLE");
  const auth = req.auth!;
  if (auth.user.role === "public" || !auth.license || !currentLicenseAllows(auth.license, auth.user.tenant.id, INTEGRATION_FEATURE)) {
    throw new ServiceError("FORBIDDEN");
  }
  next();
});
const params = z.strictObject({ id: uuid });
const active = ["QUEUED", "WAITING_RESOURCES", "RUNNING", "CANCEL_REQUESTED"];

computeRouter.post("/jobs", async (req, res) => {
  const { runId: id, ...input } = submitCompute.parse(req.body);
  const { user } = req.auth!;
  const tenantId = user.tenant.id;
  if (!await resolveMembership(tenantId, user.id) || !await findComputeAsset({ ...input, userId: user.id, tenantId }, req.auth!)) {
    throw new AppError(404, "Bildrevision ist für diese Verarbeitung nicht freigegeben");
  }
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${`compute:${tenantId}`}, 0))`;
    const pairing = await tx.computePairing.findUnique({ where: { tenantId } });
    if (!pairing || !["READY", "LIMITED"].includes(pairing.status) || !pairing.expiresAt || pairing.expiresAt <= new Date() ||
      pairing.actorId !== user.id || pairing.projectId !== input.projectId || !pairing.scopes.includes(input.operation)) {
      throw new ServiceError("FORBIDDEN");
    }
    const existing = await tx.computeJob.findUnique({ where: { id } });
    if (existing) {
      if (existing.tenantId !== tenantId || existing.userId !== user.id || existing.pairingId !== pairing.id ||
        existing.imageId !== input.imageId || existing.projectId !== input.projectId || existing.contentHash !== input.contentHash ||
        existing.assetRevision !== input.assetRevision || existing.operation !== input.operation) throw new AppError(409, "Auftrags-ID ist belegt");
      return existing;
    }
    const settings = await tx.integrationSetting.findUnique({ where: { tenantId } });
    if (!settings?.aiEnabled || settings.pauseNewJobs) throw new ServiceError("NOT_AVAILABLE");
    const count = await tx.computeJob.count({ where: { tenantId, status: { in: active } } });
    if (count >= settings.maxActiveJobs) throw new ServiceError("RATE_LIMITED", 10);
    await audit(tx, { tenantId, actorId: user.id, runId: id, resourceId: input.imageId, operation: "compute.submit" });
    return tx.computeJob.create({ data: { ...input, id, tenantId, userId: user.id, pairingId: pairing.id,
      status: "QUEUED", expiresAt: newComputeExpiry() } });
  });
  res.status(202).json({ id: result.id, status: result.status });
});

computeRouter.get("/jobs/:id", async (req, res) => {
  const { id } = params.parse(req.params);
  const { user } = req.auth!;
  const row = await prisma.computeJob.findFirst({ where: { id, tenantId: user.tenant.id, userId: user.id } });
  if (!row || !await resolveMembership(row.tenantId, user.id) || !await findComputeAsset(row, req.auth!)) {
    throw new AppError(404, "Auftrag nicht gefunden");
  }
  const pairing = await prisma.computePairing.findFirst({ where: { id: row.pairingId, tenantId: row.tenantId,
    status: { not: "REVOKED" }, expiresAt: { gt: new Date() } } });
  if (!pairing) throw new AppError(404, "Auftrag nicht gefunden");
  res.json({ id, status: row.status, result: row.result, provenance: { harnessJobId: row.remoteId, imageId: row.imageId,
    projectId: row.projectId, contentHash: row.contentHash, revision: row.assetRevision, purpose: row.operation } });
});

computeRouter.post("/jobs/:id/cancel", async (req, res) => {
  const { id } = params.parse(req.params);
  z.strictObject({}).parse(req.body);
  const { user } = req.auth!;
  const changed = await prisma.computeJob.updateMany({ where: { id, tenantId: user.tenant.id, userId: user.id,
    status: { in: active } }, data: { status: "CANCEL_REQUESTED" } });
  if (!changed.count && !await prisma.computeJob.findFirst({ where: { id, tenantId: user.tenant.id, userId: user.id } })) {
    throw new AppError(404, "Auftrag nicht gefunden");
  }
  res.sendStatus(204);
});
computeRouter.use(integrationErrors);
