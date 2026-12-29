import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "../auth/middleware.js";
import { prisma } from "../db/prisma.js";
import { integrationAdminErrors } from "../integrations/admin.js";
import { administer } from "../integrations/store.js";
import { AppError } from "../lib/errors.js";

import { projectAccess } from "./access.js";

export const assetProjectsRouter = Router();
assetProjectsRouter.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "X-Request-ID": randomUUID() });
  next();
});
const projectId = z.strictObject({ projectId: z.uuid() });

assetProjectsRouter.get("/", async (req, res) => {
  const { user } = req.auth!;
  const { after, access } = z.strictObject({
    after: z.uuid().optional(), access: z.enum(["view", "manage"]).optional(),
  }).parse(req.query);
  const projects = await prisma.assetProject.findMany({
    where: { tenantId: user.tenant.id, ...(after ? { id: { gt: after } } : {}),
      ...(user.role === "admin" && !access ? {} : projectAccess(req.auth!, access === "manage")) },
    orderBy: { id: "asc" }, take: 26, select: { id: true, name: true, archived: true },
  });
  const data = projects.slice(0, 25);
  res.json({ data, nextCursor: projects.length > 25 ? data.at(-1)!.id : null });
});

assetProjectsRouter.use(requirePermission("manageCompanySettings"));
assetProjectsRouter.post("/", async (req, res) => {
  const { name } = z.strictObject({ name: z.string().trim().min(1).max(160) }).parse(req.body);
  const { user } = req.auth!;
  const id = randomUUID();
  res.status(201).json(await administer({
    tenantId: user.tenant.id, actorId: user.id, resourceId: id, operation: "asset.project.create", requestId: res.get("X-Request-ID"),
  }, (tx) => tx.assetProject.create({ data: { id, name, tenantId: user.tenant.id, createdBy: user.id } })));
});

assetProjectsRouter.patch("/:projectId", async (req, res) => {
  const { projectId: id } = projectId.parse(req.params);
  const { archived } = z.strictObject({ archived: z.boolean() }).parse(req.body);
  const { user } = req.auth!;
  const tenantId = user.tenant.id;
  await administer({ tenantId, actorId: user.id, resourceId: id, operation: "asset.project.archive", requestId: res.get("X-Request-ID") },
    async (tx) => {
      const result = await tx.assetProject.updateMany({ where: { tenantId, id }, data: { archived } });
      if (!result.count) throw new AppError(404, "Projektbereich nicht gefunden");
    });
  res.sendStatus(204);
});

assetProjectsRouter.get("/:projectId/grants", async (req, res) => {
  const { projectId: id } = projectId.parse(req.params);
  const { after } = z.strictObject({ after: z.uuid().optional() }).parse(req.query);
  const tenantId = req.auth!.user.tenant.id;
  const project = await prisma.assetProject.findUnique({ where: { tenantId_id: { tenantId, id } } });
  if (!project) throw new AppError(404, "Projektbereich nicht gefunden");
  const rows = await prisma.assetProjectGrant.findMany({
    where: { tenantId, projectId: id, ...(after ? { userId: { gt: after } } : {}) },
    orderBy: { userId: "asc" }, take: 26, select: { userId: true, canManage: true },
  });
  const data = rows.slice(0, 25);
  res.json({ data, nextCursor: rows.length > 25 ? data.at(-1)!.userId : null });
});

assetProjectsRouter.put("/:projectId/grants/:userId", async (req, res) => {
  const ids = projectId.extend({ userId: z.uuid() }).parse(req.params);
  const input = z.strictObject({ access: z.enum(["view", "manage", "revoke"]) }).parse(req.body);
  const { user } = req.auth!;
  const key = { tenantId: user.tenant.id, ...ids };
  await administer({ tenantId: key.tenantId, actorId: user.id, resourceId: ids.projectId,
    operation: `asset.project.grant.${input.access}`, requestId: res.get("X-Request-ID") }, async (tx) => {
    const project = await tx.assetProject.findFirst({ where: { id: ids.projectId, tenantId: key.tenantId } });
    if (!project) throw new AppError(404, "Projektbereich nicht gefunden");
    if (input.access === "revoke") {
      await tx.assetProjectGrant.deleteMany({ where: key });
    } else {
      const data = { canManage: input.access === "manage", grantedBy: user.id };
      await tx.assetProjectGrant.upsert({ where: { tenantId_projectId_userId: key }, create: { ...key, ...data }, update: data });
    }
  });
  res.sendStatus(204);
});
assetProjectsRouter.use(integrationAdminErrors);
