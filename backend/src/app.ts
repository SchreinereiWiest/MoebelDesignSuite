import cors from "cors";
import express, { type ErrorRequestHandler } from "express";
import helmet from "helmet";
import { ZodError } from "zod";
import { allowedOrigins } from "./config/env.js";
import { AppError } from "./lib/errors.js";
import { healthRouter } from "./routes/health.js";
import { collectionsRouter } from "./routes/collections.js";
import { imagesRouter } from "./routes/images.js";
import { tagsRouter } from "./routes/tags.js";
import { authRouter } from "./routes/auth.js";
import { licenseRouter } from "./routes/license.js";
import { settingsRouter } from "./routes/settings.js";
import { backupsRouter } from "./routes/backups.js";
import { requireActiveSuiteLicense, refreshAssetLicense, requireIdentity, requireLicenseFeature } from "./auth/middleware.js";
import { verifyBrowserRequest } from "./auth/security.js";

import { assetProjectsRouter } from "./assets/projects.js";
import { computeRouter } from "./integrations/compute-routes.js";
import { integrationsRouter } from "./integrations/admin.js";

export const app = express();

app.disable("x-powered-by");
app.use(helmet());
app.use("/api/service", (_request, response) => {
  response.set("Cache-Control", "no-store").status(404).json({ error: "NOT_AVAILABLE" });
});
app.use(
  cors({
    credentials: true,
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new AppError(403, "Origin ist nicht erlaubt"));
    },
  }),
);
app.use(express.json({ limit: "1mb" }));
app.use(verifyBrowserRequest);

app.use("/health", healthRouter);
app.use("/api/health", healthRouter);
app.use("/api/auth", authRouter);
app.use("/api/license", requireIdentity, licenseRouter);
app.use("/api/compute/library", requireIdentity, refreshAssetLicense, computeRouter);
app.use("/api/settings/integrations", requireIdentity, integrationsRouter);
app.use("/api/settings/asset-projects", requireIdentity, refreshAssetLicense, assetProjectsRouter);
app.use("/api/settings", requireIdentity, requireActiveSuiteLicense, settingsRouter);
app.use("/api/backups", requireIdentity, refreshAssetLicense, backupsRouter);
app.use("/api/images", requireIdentity, refreshAssetLicense, imagesRouter);
app.use("/api/tags", requireIdentity, refreshAssetLicense, tagsRouter);
app.use("/api/collections", requireIdentity, refreshAssetLicense, requireLicenseFeature("moodboards"), collectionsRouter);

app.use((_request, response) => {
  response.status(404).json({ error: "Route nicht gefunden" });
});

const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
  if (response.headersSent || response.destroyed) {
    response.destroy();
    return;
  }
  if (error instanceof ZodError) {
    response.status(400).json({ error: "Ungültige Anfrage", details: error.issues });
    return;
  }

  if (error instanceof AppError) {
    response.status(error.statusCode).json({ error: error.message, details: error.details });
    return;
  }

  console.error(error);
  response.status(500).json({ error: "Interner Serverfehler" });
};

app.use(errorHandler);
