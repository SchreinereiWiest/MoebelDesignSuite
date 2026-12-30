import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID, verify, X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { pairingRequest, proofBytes } from "../src/integrations/pairing-contract.js";

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const audience = "urn:fixture:harness-compute";

export async function harnessComputeFixture(files: { dir: string; key: string; cert: string; issuerKey: string; issuerCert: string }) {
  const { dir, key, cert, issuerKey, issuerCert } = files;
  const serviceId = randomUUID();
  const pairingId = randomUUID();
  const harnessJob = randomUUID();
  const credentials = new Map<string, string>();
  const transfers = new Map<string, { bindingHash: string; expiresAt: string; uploaded: boolean; sha256: string; jobId: string | null }>();
  let handshake: { input: ReturnType<typeof pairingRequest.parse>; subject: string; previousPairingId: string | null;
    challenge: { version: 1; pairingId: string; exchangeId: string; nonce: string; fingerprint: string; expiresAt: string };
    publicKey: string } | undefined;
  let generation = 0;
  const state = { allow: false, providerAvailable: true, failSubmitResponse: false, cleaned: 0, revoked: false, submits: 0 };
  const server = createServer({ key, cert, ca: cert, requestCert: true, rejectUnauthorized: true }, async (req, res) => {
    const reply = (status: number, data: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    try {
      const peer = digest((req.socket as TLSSocket).getPeerX509Certificate()!.raw);
      const bootstrap = peer === digest(new X509Certificate(cert).raw);
      const token = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      if (!bootstrap && credentials.get(token) !== peer) return reply(403, {});
      const path = req.url!.slice("/api/app-compute/v1".length);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const data = (bytes.length && req.headers["content-type"] !== "image/png" ? JSON.parse(bytes.toString()) : {}) as Record<string, unknown>;
      if (path === "/pairing/discovery") return reply(200, { version: 1, audience, purpose: "design-library-compute", artifactGrants: 1,
        scopes: ["design-library-tagging"] });
      if (path === "/pairing/begin") {
        const { subject, previousPairingId, ...body } = data;
        const input = pairingRequest.parse(body);
        assert.equal(input.audience, audience);
        assert.equal(previousPairingId, bootstrap ? null : pairingId);
        const publicKey = execFileSync("openssl", ["req", "-pubkey", "-noout"], { input: input.csr }).toString();
        const der = Buffer.from(publicKey.replace(/-----(?:BEGIN|END) PUBLIC KEY-----|\s/g, ""), "base64");
        const challenge = { version: 1 as const, pairingId, exchangeId: randomUUID(), fingerprint: digest(der),
          nonce: randomBytes(32).toString("base64url"), expiresAt: new Date(Date.now() + 300_000).toISOString() };
        handshake = { input, subject: String(subject), previousPairingId: previousPairingId as string | null, challenge, publicKey };
        return reply(200, challenge);
      }
      if (path === "/pairing/exchange") {
        assert.ok(handshake);
        const { challenge, input, subject, previousPairingId, publicKey } = handshake;
        assert.equal(data.exchangeId, challenge.exchangeId);
        assert.equal(digest(String(data.code)), input.codeHash);
        const proof = Buffer.from(String(data.proof), "base64url");
        assert.ok(verify(null, proofBytes(input, challenge, { subject, previousPairingId }), publicKey, proof));
        if (!state.allow) return reply(200, { version: 1, status: "PENDING" });
        const reqPath = join(dir, `compute-${generation}.csr`);
        const extPath = join(dir, `compute-${generation}.ext`);
        await writeFile(reqPath, input.csr);
        await writeFile(extPath, `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\nsubjectAltName=URI:urn:harness:app-compute:${serviceId}\n`);
        const leaf = execFileSync("openssl", ["x509", "-req", "-in", reqPath, "-CA", issuerCert, "-CAkey", issuerKey,
          "-set_serial", String(200 + generation), "-days", "2", "-extfile", extPath], { stdio: ["ignore", "pipe", "ignore"] }).toString();
        const nextToken = randomBytes(32).toString("base64url");
        const certificate = new X509Certificate(leaf);
        credentials.set(nextToken, digest(certificate.raw));
        handshake = undefined;
        return reply(200, { version: 1, status: "READY", pairingId, serviceId, generation: ++generation, token: nextToken,
          certificate: leaf + await readFile(issuerCert, "utf8"), expiresAt: new Date(certificate.validTo).toISOString(), scopes: input.scopes });
      }
      if (path === "/pairing/revoke") {
        assert.equal(data.pairingId, pairingId);
        state.revoked = true;
        credentials.clear();
        transfers.clear();
        return reply(200, { version: 1, status: "REVOKED" });
      }
      if (bootstrap || state.revoked) return reply(403, {});
      if (path === "/capabilities") return reply(200, { version: 1, dataPolicy: "LOCAL_ONLY",
        available: state.providerAvailable ? ["ollama-vision-v1"] : [], pending: [] });
      const id = path.split("/")[2]!;
      if (path.endsWith("/close")) {
        transfers.delete(id);
        state.cleaned++;
        return reply(200, { version: 1, id, cleaned: true });
      }
      if (path.startsWith("/artifact-grants/")) {
        if (req.method === "GET") {
          const entry = transfers.get(id);
          return entry ? reply(200, { version: 1, id, bindingHash: entry.bindingHash, expiresAt: entry.expiresAt, jobId: entry.jobId }) : reply(404, {});
        }
        const { expiresAt, ...binding } = data;
        assert.equal(binding.id, id);
        assert.equal(binding.clientId, serviceId);
        assert.equal(binding.mimeType, "image/png");
        assert.equal(binding.dataPolicy, "LOCAL_ONLY");
        assert.ok(Date.parse(String(expiresAt)) > Date.now() && Date.parse(String(expiresAt)) <= Date.now() + 120_000);
        const entry = { bindingHash: digest(JSON.stringify(binding)), expiresAt: String(expiresAt), uploaded: false,
          sha256: String(binding.sha256), jobId: null };
        transfers.set(id, entry);
        return reply(200, { version: 1, id, bindingHash: entry.bindingHash, expiresAt });
      }
      if (path.startsWith("/assets/")) {
        const entry = transfers.get(id);
        if (!entry || entry.uploaded || Date.parse(entry.expiresAt) <= Date.now() || digest(bytes) !== entry.sha256 ||
          req.headers["x-content-sha256"] !== entry.sha256) return reply(403, {});
        entry.uploaded = true;
        return reply(201, { id, revision: 1, sha256: entry.sha256, dataPolicy: "LOCAL_ONLY" });
      }
      if (path === "/jobs") {
        const entry = transfers.get(String(data.item));
        assert.ok(entry?.uploaded);
        entry.jobId = harnessJob;
        state.submits++;
        if (state.failSubmitResponse) return res.destroy();
        return reply(202, { id: harnessJob, status: "QUEUED" });
      }
      if (path === `/jobs/${harnessJob}`) return reply(200, { id: harnessJob, status: "SUCCEEDED", reason: null,
        result: { observations: [{ category: "color", label: "Blau", confidence: "high", evidence: "Synthetische Farbfläche" }] } });
      return reply(404, {});
    } catch (error) {
      console.error(error);
      return reply(500, {});
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(5444, "127.0.0.1", resolve);
  });
  return { server, state, harnessJob, audience };
}
