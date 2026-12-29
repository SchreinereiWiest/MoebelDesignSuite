import { z } from "zod";
import type { AuthContext } from "../auth/types.js";
import type { Image, ImageVariant, Prisma } from "../generated/prisma/client.js";
import { env } from "../config/env.js";
import { createDownloadUrl } from "../lib/s3.js";

export const imageMimeTypes = ["image/avif", "image/jpeg", "image/png", "image/webp"] as const;
export const MAX_IMAGE_PIXELS = 40_000_000;
export const ASSET_LINK_TTL = Math.min(env.S3_SIGNED_URL_TTL_SECONDS, 60);
export const dataClasses = ["UNKNOWN", "PUBLIC", "INTERNAL", "PERSONAL", "CONFIDENTIAL", "RESTRICTED", "SECRET"] as const;
export const safeSharedClass = ["PUBLIC", "INTERNAL"] as const;
export const safeLocalClasses: Image["dataClass"][] = ["UNKNOWN", ...safeSharedClass];
const denied: Prisma.ImageWhereInput = { OR: [] };

type AssetPurpose = "view" | "manage" | "original" | "consultation" | "backup" | "local-analysis";

export function projectAccess(auth: AuthContext, manage = false): Prisma.AssetProjectWhereInput {
  const { user } = auth;
  if (user.role === "public" || (manage && user.role === "user")) return { OR: [] };
  return {
    tenantId: user.tenant.id, archived: false,
    grants: { some: { tenantId: user.tenant.id, userId: user.id, ...(manage ? { canManage: true } : {}) } },
  };
}

export function assetAccess(auth: AuthContext, purpose: AssetPurpose = "view"): Prisma.ImageWhereInput {
  const { user, license } = auth;
  const tenantId = user.tenant.id;
  const publicContent = license?.features.includes("public-content");
  if (license?.status !== "active" || license.tenantId !== tenantId ||
      (license.validUntil && !(Date.parse(license.validUntil) > Date.now()))) return denied;

  const manage = purpose === "manage";
  const isManager = user.role === "admin" || user.role === "manager";
  if (manage && !isManager) return denied;

  const own: Prisma.ImageWhereInput = {
    ownerTenantId: tenantId,
    OR: [
      { assetScope: { in: ["TENANT", "SHARED"] } },
      { assetScope: "PERSONAL", ownerUserId: user.id },
      { assetScope: "PROJECT", project: { is: projectAccess(auth, manage) } },
    ],
  };
  const shared: Prisma.ImageWhereInput = {
    assetScope: "SHARED",
    OR: [{ dataClass: { in: [...safeSharedClass] } }, { source: "LEGACY", policyRevision: 1, dataClass: "UNKNOWN" }],
    rightsConfirmedAt: { not: null }, rightsConfirmedBy: { not: null }, status: "READY",
    visibility: { in: user.role === "public" ? ["PUBLIC"] : ["RESTRICTED", "PUBLIC"] },
  };
  const visible = { displayAllowed: true };
  const view = user.role === "public"
    ? (publicContent ? shared : denied)
    : (publicContent ? { OR: [own, shared] } : own);

  switch (purpose) {
    case "manage":
      return own;
    case "view":
      return { AND: [visible, view] };
    case "original":
      return user.role === "public" ? denied : { AND: [visible, own, { status: "READY" }] };
    case "consultation":
      return !publicContent ? denied : { AND: [visible, shared, { exportAllowed: true }] };
    case "local-analysis":
      return user.role === "public" ? denied : { AND: [visible, own, {
        analysisAllowed: true, rightsConfirmedAt: { not: null }, rightsConfirmedBy: { not: null },
        dataClass: { in: ["PUBLIC", "INTERNAL", "PERSONAL", "CONFIDENTIAL", "RESTRICTED"] }, status: "READY",
      }] };
    case "backup":
      // Keep tenant catalog recovery for existing and ordinary browser imports. Scoped assets are excluded.
      return user.role !== "admin" ? denied : {
        ownerTenantId: tenantId, displayAllowed: true, assetScope: { in: ["TENANT", "SHARED"] },
        dataClass: { in: safeLocalClasses }, status: { in: ["READY", "QUEUED", "PROCESSING", "FAILED"] },
        OR: [{ policyRevision: 1 }, { exportAllowed: true, rightsConfirmedAt: { not: null } }],
      };
  }
}

export const policyInput = z.strictObject({
  expectedRevision: z.int().positive(),
  scope: z.enum(["TENANT", "PERSONAL", "PROJECT", "SHARED"]),
  projectId: z.uuid().nullable(),
  dataClass: z.enum(dataClasses),
  visibility: z.enum(["PRIVATE", "RESTRICTED", "PUBLIC"]),
  displayAllowed: z.boolean(),
  analysisAllowed: z.boolean(),
  exportAllowed: z.boolean(),
  sourceRef: z.string().trim().min(1).max(240).nullable(),
  rightsEvidence: z.string().trim().min(1).max(500).nullable(),
  confirmed: z.boolean(),
}).superRefine((input, ctx) => {
  if ((input.scope === "PROJECT") !== Boolean(input.projectId) ||
      (input.scope === "SHARED") !== (input.visibility !== "PRIVATE")) {
    ctx.addIssue({ code: "custom", message: "Bildbereich, Projekt und Sichtbarkeit müssen zusammenpassen" });
  }
  if ((input.scope === "SHARED" || input.exportAllowed || input.analysisAllowed) &&
      (!input.confirmed || !input.rightsEvidence || !input.sourceRef)) {
    ctx.addIssue({ code: "custom", message: "Herkunft, Rechtenachweis und Bestätigung sind erforderlich" });
  }
  if ((input.scope === "SHARED" || input.exportAllowed) &&
      (!(input.dataClass === "PUBLIC" || input.dataClass === "INTERNAL") ||
        input.scope === "PROJECT" || input.scope === "PERSONAL")) {
    ctx.addIssue({ code: "custom", message: "Der Bildbereich oder die Datenklasse verbietet Freigabe und Export" });
  }
  if ((input.visibility === "PUBLIC" && input.dataClass !== "PUBLIC") ||
      (!safeLocalClasses.includes(input.dataClass) && input.scope !== "PERSONAL" && input.scope !== "PROJECT")) {
    ctx.addIssue({ code: "custom", message: "Die Datenklasse erfordert eine passende Sichtbarkeit und einen geschützten Bildbereich" });
  }
  if (input.analysisAllowed && (input.dataClass === "UNKNOWN" || input.dataClass === "SECRET")) {
    ctx.addIssue({ code: "custom", message: "Die Datenklasse verbietet Analyse" });
  }
});

export type AssetUrlKind = "thumbnail" | "preview" | "original";
export type AssetFile = Pick<Image, "id" | "objectKey" | "assetScope" | "dataClass" | "status" | "mimeType" | "policyRevision"> & {
  variants: Pick<ImageVariant, "kind" | "objectKey" | "mimeType">[];
};

export function fileFor(image: AssetFile, kind: AssetUrlKind) {
  if (image.status !== "READY") return null;
  if (kind === "original") return { objectKey: image.objectKey, mimeType: image.mimeType };
  return image.variants.find((variant) => variant.kind === (kind === "preview" ? "PREVIEW" : "THUMBNAIL")) ?? null;
}

export async function assetUrl(image: AssetFile, kind: AssetUrlKind, purpose: "view" | "consultation" = "view") {
  const file = fileFor(image, kind);
  if (!file) return null;
  if (purpose === "view" && image.assetScope === "TENANT" && image.policyRevision === 1 &&
      safeLocalClasses.includes(image.dataClass)) {
    return createDownloadUrl(file.objectKey, ASSET_LINK_TTL);
  }
  return `/api/images/${image.id}/content/${purpose === "consultation" ? `consultation-${kind}` : kind}`;
}
