import { spawn } from "node:child_process";
import { createPublicKey, randomBytes, verify, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { z } from "zod";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "../config/env.js";
import { digest, normalizeKey } from "./credentials.js";
import { ServiceError } from "./contracts.js";

export async function openssl(args: string[], input?: string, diagnostic = false) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("openssl", args, { timeout: 2_000, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (value: Buffer) => chunks.push(value));
    child.stderr.on("data", (value: Buffer) => { if (diagnostic) stderr.push(value); });
    child.stdin.on("error", () => child.kill());
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(`${Buffer.concat(chunks).toString()}${Buffer.concat(stderr).toString()}`) : reject(new Error("OpenSSL request failed")));
    child.stdin.end(input);
  });
}

export async function csrKey(csr: string) {
  if (!/^-----BEGIN CERTIFICATE REQUEST-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE REQUEST-----\s*$/.test(csr)) {
    throw new ServiceError("INVALID_REQUEST");
  }
  try {
    const result = await openssl(["req", "-verify", "-pubkey", "-noout"], csr, true);
    const pem = result.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/)?.[0];
    const key = pem && result.includes("Certificate request self-signature verify OK") && normalizeKey(pem);
    if (!key) throw new Error("Invalid CSR key");
    return key;
  } catch {
    throw new ServiceError("INVALID_REQUEST");
  }
}

export function provesPossession(key: string, bytes: Buffer, proof?: string) {
  const signature = Buffer.from(proof ?? "", "base64url");
  return signature.length === 64 && signature.toString("base64url") === proof && verify(null, bytes, key, signature);
}

const issuance = z.object({ data: z.object({ certificate: z.string().max(8000) }) });
export const canIssue = Boolean(env.SERVICE_PAIRING_ISSUER_CERT_FILE &&
  (env.SERVICE_PAIRING_ISSUER_ORIGIN || env.SERVICE_PAIRING_ISSUER_KEY_FILE));

async function signRemotely(csr: string, san: string) {
  const ca = await readFile(env.SERVICE_PAIRING_ISSUER_TRANSPORT_CA_FILE!);
  const token = (await readFile(env.SERVICE_PAIRING_ISSUER_TOKEN_FILE!, "utf8")).trim();
  if (!/^[\x21-\x7e]{1,2048}$/.test(token)) throw new Error("Invalid issuer authorization");
  const path = `/v1/${env.SERVICE_PAIRING_ISSUER_MOUNT}/sign/${env.SERVICE_PAIRING_ISSUER_ROLE}`;
  const body = JSON.stringify({ csr, uri_sans: san, common_name: env.SERVICE_PAIRING_ISSUER_COMMON_NAME,
    exclude_cn_from_sans: true, ttl: "168h" });
  return new Promise<string>((resolve, reject) => {
    const req = httpsRequest(new URL(path, env.SERVICE_PAIRING_ISSUER_ORIGIN), {
      ca, minVersion: "TLSv1.2", rejectUnauthorized: true, signal: AbortSignal.timeout(3500), agent: false, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "X-Vault-Token": token },
    }, async res => {
      try {
        if (res.statusCode !== 200 || res.headers["content-type"]?.split(";")[0] !== "application/json") throw new Error("Issuer response");
        let length = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of res as AsyncIterable<Buffer>) {
          length += chunk.length;
          if (length > 32_768) throw new Error("Issuer response");
          chunks.push(chunk);
        }
        resolve(issuance.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))).data.certificate);
      } catch (error) { res.destroy(); reject(error); }
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function signLocally(csr: string, san: string, serviceId: string) {
  const dir = await mkdtemp(join(tmpdir(), "mds-issue-"));
  try {
    const request = join(dir, "request.pem");
    const extensions = join(dir, "extensions.conf");
    await writeFile(request, csr, { mode: 0o600 });
    await writeFile(extensions, ["basicConstraints=critical,CA:FALSE", "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=clientAuth", `subjectAltName=URI:${san}`].join("\n"), { mode: 0o600 });
    return await openssl(["x509", "-req", "-in", request, "-CA", env.SERVICE_PAIRING_ISSUER_CERT_FILE!,
      "-CAkey", env.SERVICE_PAIRING_ISSUER_KEY_FILE!, "-days", "7", "-set_serial", `0x${randomBytes(16).toString("hex")}`,
      "-subj", `/CN=${serviceId}`, "-copy_extensions", "none", "-extfile", extensions]);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function issueClientCertificate(csr: string, serviceId: string, keyId: string) {
  if (!canIssue) throw new ServiceError("NOT_AVAILABLE");
  try {
    const issuer = await readFile(env.SERVICE_PAIRING_ISSUER_CERT_FILE!, "utf8");
    const ca = new X509Certificate(issuer);
    const now = Date.now();
    const ttl = 7 * 86_400_000;
    if (!ca.ca || ca.checkIssued(ca) || ca.validToDate.getTime() < now + ttl) throw new Error("Invalid issuing CA");
    const san = `urn:mds:service:${serviceId}`;
    const result = env.SERVICE_PAIRING_ISSUER_ORIGIN ? await signRemotely(csr, san) : await signLocally(csr, san, serviceId);
    const pem = result.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0];
    if (!pem) throw new Error("Certificate missing");
    const cert = new X509Certificate(pem);
    if (cert.ca || !cert.checkIssued(ca) || !cert.verify(ca.publicKey) || cert.validFromDate.getTime() > Date.now() ||
        cert.validToDate.getTime() <= now || cert.validToDate.getTime() > now + ttl + 5000 ||
        cert.keyUsage?.length !== 1 || cert.keyUsage[0] !== "1.3.6.1.5.5.7.3.2" || cert.subjectAltName !== "URI:" + san ||
        digest(cert.publicKey.export({ type: "spki", format: "der" })) !== keyId) {
      throw new Error("Incorrect issued identity");
    }
    return { certificate: pem + "\n" + issuer, fingerprint: digest(cert.raw), expiresAt: cert.validToDate };
  } catch {
    throw new ServiceError("DEPENDENCY_UNAVAILABLE");
  }
}

export function publicKeyMatches(cert: X509Certificate, privateKey: string) {
  return cert.publicKey.export({ type: "spki", format: "der" })
    .equals(createPublicKey(privateKey).export({ type: "spki", format: "der" }));
}
