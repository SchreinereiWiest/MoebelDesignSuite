import { z } from "zod";
import type { AuthContext } from "../auth/types.js";
import type { Prisma } from "../generated/prisma/client.js";
import { assetAccess } from "./access.js";

export const assetArea = z.object({
  scope: z.enum(["LIBRARY", "PERSONAL", "PROJECT"]).default("LIBRARY"),
  projectId: z.uuid().optional(),
}).refine(({ scope, projectId }) => (scope === "PROJECT") === Boolean(projectId),
  { path: ["projectId"], message: "Der Suchbereich und die Projekt-ID müssen zusammenpassen" });

export const libraryQuery = assetArea.safeExtend({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(24),
  search: z.string().trim().max(100).optional(),
  tag: z.string().trim().max(80).optional(),
  tags: z.string().trim().max(500).optional(),
  match: z.enum(["all", "any"]).default("all"),
  visibility: z.enum(["PRIVATE", "RESTRICTED", "PUBLIC"]).optional(),
  status: z.enum(["PENDING_UPLOAD", "QUEUED", "PROCESSING", "READY", "FAILED"]).optional(),
});

export function assetAreaWhere(auth: AuthContext, area: z.infer<typeof assetArea>): Prisma.ImageWhereInput {
  const resource: Prisma.ImageWhereInput = area.scope === "LIBRARY" ? { assetScope: { in: ["TENANT", "SHARED"] } }
    : area.scope === "PERSONAL" ? { assetScope: "PERSONAL" }
      : { assetScope: "PROJECT", projectId: area.projectId };
  return { AND: [assetAccess(auth), resource] };
}

export function libraryWhere(auth: AuthContext, query: z.infer<typeof libraryQuery>): Prisma.ImageWhereInput {
  const filters: Prisma.ImageWhereInput[] = [assetAreaWhere(auth, query)];
  if (query.search) {
    const contains = { contains: query.search, mode: "insensitive" as const };
    filters.push({ OR: [{ originalName: contains }, { title: contains }, { description: contains }] });
  }
  if (query.status) filters.push({ status: query.status });
  if (query.visibility) filters.push({ visibility: query.visibility });
  if (query.tag) filters.push({ tags: { some: { tag: { slug: query.tag } } } });
  const slugs = (query.tags ?? "").split(",").map((slug) => slug.trim()).filter(Boolean);
  if (slugs.length) {
    if (query.match === "all") filters.push(...slugs.map((slug) => ({ tags: { some: { tag: { slug } } } })));
    else filters.push({ tags: { some: { tag: { slug: { in: slugs } } } } });
  }
  return { AND: filters };
}
