import { app } from "./app.js";
import { env } from "./config/env.js";
import { prisma } from "./db/prisma.js";
import { queueConnection } from "./lib/redis.js";
import { ensureBucket } from "./lib/s3.js";
import { closeImageProcessingQueue } from "./queues/image-processing.js";

import { maintainComputeConnections } from "./integrations/compute-pairing.js";
import { maintainComputeJobs } from "./integrations/compute-jobs.js";
import { computeConfigured } from "./integrations/compute-transport.js";
import { startServiceListener } from "./integrations/listener.js";
import { retainIntegrationRecords } from "./integrations/store.js";

await ensureBucket();
const service = await startServiceListener();
const retain = () => void retainIntegrationRecords().catch(() => console.error("Integration retention failed"));
retain();
const retentionTimer = setInterval(retain, 15 * 60_000).unref();

let computeTimer: ReturnType<typeof setTimeout> | undefined;
let stopping = false;
let computeWork: Promise<void> | undefined;
const pollCompute = () => {
  if (stopping) return;
  computeWork = (async () => {
    await Promise.allSettled([maintainComputeConnections(), maintainComputeJobs()]);
    if (!stopping) computeTimer = setTimeout(pollCompute, 10_000).unref();
  })();
};
if (computeConfigured) pollCompute();

const server = app.listen(env.PORT, "0.0.0.0", () => {
  console.log(`API listening on port ${env.PORT}`);
});

async function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down`);
  stopping = true;
  clearInterval(retentionTimer);
  clearTimeout(computeTimer);
  const closeService = new Promise<void>((resolve) => {
    if (service) service.close(() => resolve());
    else resolve();
  });
  server.close(async () => {
    await computeWork;
    await Promise.allSettled([
      closeService,
      closeImageProcessingQueue(),
      queueConnection.status === "wait" ? queueConnection.disconnect() : queueConnection.quit(),
      prisma.$disconnect(),
    ]);
    process.exit(0);
  });
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
