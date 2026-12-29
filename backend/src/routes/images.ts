import { DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import type { Prisma } from "../generated/prisma/client.ts";
import { AppError } from "../lib/errors.js";
import { createUploadUrl, s3 } from "../lib/s3.js";
import { enqueueImageProcessing } from "../queues/image-processing.js";
import { requireLicenseFeature, requirePermission } from "../auth/middleware.js";
import { normalizeTag } from "./tags.js";
import { ASSET_LINK_TTL, assetAccess, assetUrl, fileFor, imageMimeTypes, policyInput, projectAccess, safeLocalClasses } from "../assets/access.js";
import { libraryQuery, libraryWhere } from "../assets/search.js";
import { assetStorageErrors, forgetUpload, freezeUpload, readAssetObject } from "../assets/storage.js";
import { administer } from "../integrations/store.js";
import { integrationAdminErrors } from "../integrations/admin.js";

const uploadSchema = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  contentType: z.enum(imageMimeTypes),
  size: z.number().int().positive().max(env.MAX_UPLOAD_BYTES),
  title: z.string().trim().max(160).optional(),
  description: z.string().trim().max(2_000).optional(),
  visibility: z.enum(["PRIVATE", "RESTRICTED", "PUBLIC"]).default("PRIVATE"),
  rightsConfirmed: z.boolean().default(false),
  scope: z.enum(["TENANT", "PERSONAL", "PROJECT"]).default("TENANT"),
  projectId: z.uuid().optional(),
  tags: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        category: z
          .enum(["ROOM", "FURNITURE", "MATERIAL", "COLOR", "STYLE", "FEATURE"])
          .default("FEATURE"),
      }),
    )
    .max(30)
    .default([]),
}).refine(({ scope, projectId }) => (scope === "PROJECT") === Boolean(projectId),
  { path: ["projectId"], message: "Der Bildbereich und die Projekt-ID müssen zusammenpassen" });

const updateSchema = z.object({
  title: z.string().trim().max(160).nullable().optional(),
  description: z.string().trim().max(2_000).nullable().optional(),
  visibility: z.enum(["PRIVATE", "RESTRICTED", "PUBLIC"]).optional(),
  rightsConfirmed: z.boolean().optional(),
  tags: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        category: z.enum([
          "ROOM",
          "FURNITURE",
          "MATERIAL",
          "COLOR",
          "STYLE",
          "FEATURE",
          "TECHNICAL",
        ]),
      }),
    )
    .max(30)
    .optional(),
});

const idSchema = z.object({ id: z.string().uuid() });

export const imagesRouter = Router();

imagesRouter.post("/presign", requireLicenseFeature("public-content"), requirePermission("uploadImages"), async (request, response) => {
  const input = uploadSchema.parse(request.body);
  if (input.visibility !== "PRIVATE" && !input.rightsConfirmed) {
    throw new AppError(400, "Für eine externe Freigabe müssen die Bildrechte bestätigt werden");
  }
  if (input.scope !== "TENANT" && input.visibility !== "PRIVATE") {
    throw new AppError(400, "Persönliche und projektgebundene Bilder bleiben privat");
  }
  const auth = request.auth!;
  const id = crypto.randomUUID();
  const objectKey = `incoming/images/${id}`;

  await prisma.$transaction(async (tx) => {
    if (input.projectId && !await tx.assetProject.findFirst({
      where: { id: input.projectId, ...projectAccess(auth, true) }, select: { id: true },
    })) throw new AppError(404, "Projektbereich nicht gefunden");
    await tx.image.create({
      data: {
        id,
        objectKey,
        originalName: input.filename,
        title: input.title || null,
        description: input.description || null,
        mimeType: input.contentType,
        byteSize: BigInt(input.size),
        visibility: input.visibility,
        assetScope: input.visibility === "PRIVATE" ? input.scope : "SHARED",
        projectId: input.projectId,
        dataClass: input.scope === "PROJECT" ? "CONFIDENTIAL" : input.scope === "PERSONAL" ? "PERSONAL"
          : input.visibility === "PRIVATE" ? "UNKNOWN" : input.visibility === "PUBLIC" ? "PUBLIC" : "INTERNAL",
        source: "UPLOAD",
        ownerTenantId: request.auth!.user.tenant.id,
        ownerUserId: request.auth!.user.id,
        rightsConfirmedAt: input.rightsConfirmed ? new Date() : null,
        rightsConfirmedBy: input.rightsConfirmed ? request.auth!.user.id : null,
      },
    });
    await replaceImageTags(tx, id, input.tags);
  });
  const uploadUrl = await createUploadUrl({
    objectKey,
    contentType: input.contentType,
    size: input.size,
  });

  response.status(201).json({
    imageId: id,
    uploadUrl,
    expiresIn: env.S3_SIGNED_URL_TTL_SECONDS,
    headers: {
      "content-type": input.contentType,
    },
  });
});

imagesRouter.post("/:id/complete", requireLicenseFeature("public-content"), requirePermission("uploadImages"), async (request, response) => {
  const { id } = idSchema.parse(request.params);
  const access = assetAccess(request.auth!, "manage");
  const image = await prisma.image.findFirst({ where: { AND: [{ id }, access] } });
  if (!image) throw new AppError(404, "Bild nicht gefunden");

  if (image.status === "PENDING_UPLOAD") {
    let candidate = image.objectKey;
    let cleanupKey: string | undefined;
    try {
      if (image.source === "UPLOAD") {
        const bytes = await readAssetObject(image.objectKey, image.byteSize, image.mimeType);
        candidate = await freezeUpload(id, bytes, image.mimeType);
      } else {
        const stored = await s3.send(new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: image.objectKey }));
        if (stored.ContentLength === undefined || BigInt(stored.ContentLength) !== image.byteSize ||
            stored.ContentLength > env.MAX_UPLOAD_BYTES || stored.ContentType !== image.mimeType) {
          throw new AppError(400, "Größe oder Inhaltstyp der Bilddatei stimmen nicht überein");
        }
      }
      const updated = await prisma.image.updateMany({
        where: { AND: [{ id, status: "PENDING_UPLOAD", policyRevision: image.policyRevision }, access] },
        data: { objectKey: candidate, status: "QUEUED", errorMessage: null },
      });
      if (!updated.count) throw new AppError(409, "Der Uploadstatus wurde inzwischen geändert");
      if (candidate !== image.objectKey) cleanupKey = image.objectKey;
    } catch (error) {
      const current = await prisma.image.findFirst({ where: { AND: [{ id }, access] }, select: { status: true, objectKey: true } });
      if (candidate !== image.objectKey) cleanupKey = current?.objectKey === candidate ? image.objectKey : candidate;
      if (!current || current.status === "PENDING_UPLOAD") throw error;
      if (current.status !== "QUEUED") {
        response.json({ imageId: id, status: current.status });
        return;
      }
    } finally {
      if (cleanupKey) await forgetUpload(cleanupKey);
    }
  } else if (image.status !== "QUEUED") {
    response.json({ imageId: id, status: image.status });
    return;
  }

  const job = await enqueueImageProcessing(id);

  response.status(202).json({ imageId: id, jobId: job.id, status: "QUEUED" });
});

imagesRouter.get("/", async (request, response) => {
  const query = libraryQuery.parse(request.query);
  const where = libraryWhere(request.auth!, query);
  const manageable = assetAccess(request.auth!, "manage");
  const [total, images] = await prisma.$transaction([
    prisma.image.count({ where }),
    prisma.image.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (query.page - 1) * query.limit,
      take: query.limit,
      include: { variants: true, tags: { include: { tag: true } } },
    }),
  ]);

  const managed = new Set((await prisma.image.findMany({
    where: { AND: [manageable, { id: { in: images.map(({ id }) => id) } }] }, select: { id: true },
  })).map(({ id }) => id));
  const data = await Promise.all(
    images.map(async (image) => {
      return {
        id: image.id,
        filename: image.originalName,
        title: image.title,
        description: image.description,
        mimeType: image.mimeType,
        byteSize: image.byteSize?.toString() ?? null,
        width: image.width,
        height: image.height,
        status: image.status,
        visibility: image.visibility,
        ownerTenantId: image.ownerTenantId,
        isExternal: image.ownerTenantId !== request.auth!.user.tenant.id,
        canManage: managed.has(image.id),
        createdAt: image.createdAt,
        tags: image.tags.map(({ tag }) => ({
          name: tag.name,
          slug: tag.slug,
          category: tag.category,
        })),
        thumbnailUrl: await assetUrl(image, "thumbnail"),
      };
    }),
  );

  response.json({ data, page: query.page, limit: query.limit, total });
});

imagesRouter.get("/:id", async (request, response) => {
  const { id } = idSchema.parse(request.params);
  const image = await prisma.image.findFirst({
    where: { id, ...assetAccess(request.auth!) },
    include: { variants: true, tags: { include: { tag: true } } },
  });

  if (!image) {
    throw new AppError(404, "Bild nicht gefunden");
  }

  const canManage = Boolean(await prisma.image.findFirst({
    where: { AND: [{ id }, assetAccess(request.auth!, "manage")] }, select: { id: true },
  }));
  response.json({
    id: image.id,
    filename: image.originalName,
    title: image.title,
    description: image.description,
    mimeType: image.mimeType,
    byteSize: image.byteSize?.toString() ?? null,
    width: image.width,
    height: image.height,
    metadata: image.ownerTenantId === request.auth!.user.tenant.id ? image.metadata : null,
    status: image.status,
    visibility: image.visibility,
    ownerTenantId: image.ownerTenantId,
    isExternal: image.ownerTenantId !== request.auth!.user.tenant.id,
    canManage,
    policyManaged: image.policyRevision > 1 || image.assetScope === "PROJECT" || image.assetScope === "PERSONAL",
    rightsConfirmedAt: image.rightsConfirmedAt,
    createdAt: image.createdAt,
    updatedAt: image.updatedAt,
    tags: image.tags.map(({ tag }) => ({
      name: tag.name,
      slug: tag.slug,
      category: tag.category,
    })),
    imageUrl: await assetUrl(image, "preview"),
    thumbnailUrl: await assetUrl(image, "thumbnail"),
  });
});

imagesRouter.patch("/:id", requirePermission("manageOwnTenantImages"), async (request, response) => {
  const { id } = idSchema.parse(request.params);
  const input = updateSchema.parse(request.body);
  const auth = request.auth!;
  const access = assetAccess(auth, "manage");
  await prisma.$transaction(async (tx) => {
    const existing = await tx.image.findFirst({ where: { AND: [{ id }, access] } });
    if (!existing) throw new AppError(404, "Bild nicht gefunden");
    const nextVisibility = input.visibility ?? (input.rightsConfirmed === false ? "PRIVATE" : existing.visibility);
    const visibilityChanged = existing.visibility !== nextVisibility;
    const policyManaged = existing.policyRevision > 1 || existing.assetScope === "PROJECT" || existing.assetScope === "PERSONAL";
    if (policyManaged && (visibilityChanged ||
        (input.rightsConfirmed !== undefined && input.rightsConfirmed !== Boolean(existing.rightsConfirmedAt)))) {
      throw new AppError(409, "Rechte und Sichtbarkeit werden in der Bildrichtlinie verwaltet");
    }
    if (nextVisibility !== "PRIVATE" && !auth.license?.features.includes("public-content")) {
      throw new AppError(403, "Öffentliche Inhalte sind in dieser Lizenz nicht freigeschaltet");
    }
    const hasRights = input.rightsConfirmed ?? Boolean(existing.rightsConfirmedAt);
    if (nextVisibility !== "PRIVATE" && !hasRights) {
      throw new AppError(400, "Für eine externe Freigabe müssen die Bildrechte bestätigt werden");
    }
    const changed = await tx.image.updateMany({
      where: { AND: [{ id, updatedAt: existing.updatedAt, policyRevision: existing.policyRevision }, access] },
      data: {
        ...(input.title !== undefined ? { title: input.title || null } : {}),
        ...(input.description !== undefined ? { description: input.description || null } : {}),
        ...(visibilityChanged ? { visibility: nextVisibility, assetScope: nextVisibility === "PRIVATE" ? "TENANT" :
          "SHARED", dataClass: nextVisibility === "PUBLIC" ? "PUBLIC" : nextVisibility === "RESTRICTED" ? "INTERNAL" : "UNKNOWN",
          exportAllowed: false } : {}),
        ...(input.rightsConfirmed !== undefined && hasRights !== Boolean(existing.rightsConfirmedAt)
          ? { rightsConfirmedAt: hasRights ? new Date() : null, rightsConfirmedBy: hasRights ? auth.user.id : null } : {}),
      },
    });
    if (!changed.count) throw new AppError(409, "Bild erneut laden");
    if (input.tags) await replaceImageTags(tx, id, input.tags);
  });

  response.json({ id, updated: true });
});

imagesRouter.delete("/:id", requirePermission("manageOwnTenantImages"), async (request, response) => {
  const { id } = idSchema.parse(request.params);
  const image = await prisma.image.findFirst({
    where: { AND: [{ id }, assetAccess(request.auth!, "manage")] },
    include: { variants: true },
  });

  if (!image) {
    throw new AppError(404, "Bild nicht gefunden");
  }

  const deleted = await prisma.image.deleteMany({ where: { AND: [{ id, updatedAt: image.updatedAt }, assetAccess(request.auth!, "manage")] } });
  if (!deleted.count) throw new AppError(409, "Bild erneut laden");
  await s3.send(
    new DeleteObjectsCommand({
      Bucket: env.S3_BUCKET,
      Delete: {
        Objects: [image.objectKey, ...image.variants.map((variant) => variant.objectKey)].map(
          (Key) => ({ Key }),
        ),
        Quiet: true,
      },
    }),
  );
  response.status(204).send();
});

imagesRouter.get("/:id/url", async (request, response) => {
  const { id } = idSchema.parse(request.params);
  const image = await prisma.image.findFirst({
    where: { AND: [{ id }, assetAccess(request.auth!, "original")] },
    include: { variants: true },
  });
  if (!image) throw new AppError(404, "Bild nicht gefunden");
  const url = await assetUrl(image, "original");
  response.json({ url, expiresIn: url?.startsWith("/api/") ? null : ASSET_LINK_TTL });
});

imagesRouter.get("/:id/content/:kind", async (request, response) => {
  const { id, kind } = idSchema.extend({ kind: z.enum(["thumbnail", "preview", "original", "consultation-preview", "consultation-thumbnail"]) }).parse(request.params);
  const purpose = kind.startsWith("consultation-") ? "consultation" : kind === "original" ? "original" : "view";
  const image = await prisma.image.findFirst({
    where: { AND: [{ id }, assetAccess(request.auth!, purpose)] }, include: { variants: true },
  });
  const file = image && fileFor(image, kind === "consultation-preview" ? "preview" : kind === "consultation-thumbnail" ? "thumbnail" : kind);
  if (!file || !imageMimeTypes.some((type) => type === file.mimeType)) throw new AppError(404, "Bild nicht gefunden");
  const signal = AbortSignal.timeout(20_000);
  const object = await s3.send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: file.objectKey }), { abortSignal: signal });
  if (!object.Body) throw new AppError(404, "Bild nicht gefunden");
  response.set("Cross-Origin-Resource-Policy", "same-site").type(file.mimeType);
  await pipeline(object.Body as Readable, response, { signal });
});

imagesRouter.get("/:id/policy", requirePermission("manageOwnTenantImages"), async (request, response) => {
  const { id } = idSchema.parse(request.params);
  const image = await prisma.image.findFirst({
    where: { AND: [{ id }, assetAccess(request.auth!, "manage")] },
    select: { id: true, assetScope: true, dataClass: true, visibility: true, projectId: true, source: true,
      sourceRef: true, rightsEvidence: true, rightsConfirmedAt: true, rightsConfirmedBy: true,
      displayAllowed: true, analysisAllowed: true, exportAllowed: true, policyRevision: true, createdAt: true, ownerUserId: true },
  });
  if (!image) throw new AppError(404, "Bild nicht gefunden");
  response.json({ ...image, processing: "LOCAL_ONLY" });
});

imagesRouter.put("/:id/policy", requirePermission("manageOwnTenantImages"), async (request, response) => {
  const { id } = idSchema.parse(request.params);
  const input = policyInput.parse(request.body);
  const auth = request.auth!;
  const event = { tenantId: auth.user.tenant.id, actorId: auth.user.id, resourceId: id,
    operation: "asset.policy.update", ...(input.confirmed ? { approverId: auth.user.id } : {}) };
  await administer(event, async (tx) => {
    const access = assetAccess(auth, "manage");
    const current = await tx.image.findFirst({ where: { AND: [{ id }, access] } });
    if (!current) throw new AppError(404, "Bild nicht gefunden");
    if (input.expectedRevision !== current.policyRevision) throw new AppError(409, "Bildrichtlinie erneut laden");
    if (input.scope === "SHARED" && !auth.license?.features.includes("public-content")) {
      throw new AppError(403, "Das Lizenzmodul für öffentliche Inhalte fehlt");
    }
    if (!safeLocalClasses.includes(current.dataClass) && safeLocalClasses.includes(input.dataClass)) {
      throw new AppError(409, "Geschützte Bilddaten können in dieser Richtlinie nicht herabgestuft werden");
    }
    if (input.scope === "PERSONAL" && !current.ownerUserId) throw new AppError(409, "Das Bild hat keine persönliche Eigentümer-ID");
    if (input.projectId) {
      const project = await tx.assetProject.findFirst({
        where: { id: input.projectId, ...projectAccess(auth, true) }, select: { id: true },
      });
      if (!project) throw new AppError(404, "Projektbereich nicht gefunden");
    }
    if ((current.assetScope === "PROJECT" || current.assetScope === "PERSONAL") &&
        (input.scope !== current.assetScope || input.projectId !== current.projectId)) {
      throw new AppError(409, "Persönliche und projektgebundene Bilder bleiben in ihrem ursprünglichen Bereich");
    }
    const updated = await tx.image.updateMany({ where: { AND: [{ id, updatedAt: current.updatedAt, policyRevision: input.expectedRevision }, access] },
      data: {
        assetScope: input.scope, dataClass: input.dataClass, projectId: input.projectId,
        visibility: input.visibility, displayAllowed: input.displayAllowed, analysisAllowed: input.analysisAllowed,
        exportAllowed: input.exportAllowed, sourceRef: input.sourceRef, rightsEvidence: input.rightsEvidence,
        rightsConfirmedAt: input.confirmed ? new Date() : null, rightsConfirmedBy: input.confirmed ? auth.user.id : null,
        policyRevision: { increment: 1 },
      },
    });
    if (!updated.count) throw new AppError(409, "Bildrichtlinie erneut laden");
  });
  response.json({ id, policyRevision: input.expectedRevision + 1 });
});
imagesRouter.use(integrationAdminErrors, assetStorageErrors);

async function replaceImageTags(
  transaction: Prisma.TransactionClient,
  imageId: string,
  tags: Array<{
    name: string;
    category: "ROOM" | "FURNITURE" | "MATERIAL" | "COLOR" | "STYLE" | "FEATURE" | "TECHNICAL";
  }>,
) {
  await transaction.imageTag.deleteMany({ where: { imageId } });
  for (const input of tags) {
    const normalizedName = normalizeTag(input.name);
    const tag = await transaction.tag.findFirst({
      where: {
        category: input.category,
        OR: [
          { normalizedName },
          { aliases: { some: { normalizedName } } },
        ],
      },
    });
    if (!tag) {
      throw new AppError(400, `„${input.name}“ ist noch kein freigegebener globaler Tag`);
    }
    await transaction.imageTag.upsert({ where: { imageId_tagId: { imageId, tagId: tag.id } }, create: { imageId, tagId: tag.id }, update: {} });
  }
}
