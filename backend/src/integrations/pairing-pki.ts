import { spawn } from "node:child_process";
import { createPublicKey, randomBytes, verify, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

export const canIssue = Boolean(env.SERVICE_PAIRING_ISSUER_CERT_FILE && env.SERVICE_PAIRING_ISSUER_KEY_FILE);
export async function issueClientCertificate(csr: string, serviceId: string, keyId: string) {
  if (!canIssue) throw new ServiceError("NOT_AVAILABLE");
  const dir = await mkdtemp(join(tmpdir(), "mds-issue-"));
  try {
    const issuer = await readFile(env.SERVICE_PAIRING_ISSUER_CERT_FILE!, "utf8");
    const ca = new X509Certificate(issuer);
    if (!ca.ca || ca.checkIssued(ca) || Date.parse(ca.validTo) < Date.now() + 7 * 86_400_000) throw new Error("Invalid issuing CA");
    const request = join(dir, "request.pem");
    const extensions = join(dir, "extensions.conf");
    await writeFile(request, csr, { mode: 0o600 });
    await writeFile(extensions, ["basicConstraints=critical,CA:FALSE", "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=clientAuth", `subjectAltName=URI:urn:mds:service:${serviceId}`].join("\n"), { mode: 0o600 });
    const result = await openssl(["x509", "-req", "-in", request, "-CA", env.SERVICE_PAIRING_ISSUER_CERT_FILE!,
      "-CAkey", env.SERVICE_PAIRING_ISSUER_KEY_FILE!, "-days", "7", "-set_serial", `0x${randomBytes(16).toString("hex")}`,
      "-subj", `/CN=${serviceId}`, "-copy_extensions", "none", "-extfile", extensions]);
    const pem = result.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n?/)?.[0];
    if (!pem) throw new Error("Certificate missing");
    const cert = new X509Certificate(pem);
    if (!cert.verify(ca.publicKey) || digest(cert.publicKey.export({ type: "spki", format: "der" })) !== keyId) {
      throw new Error("Incorrect issued identity");
    }
    return { certificate: pem + issuer, fingerprint: digest(cert.raw), expiresAt: new Date(cert.validTo) };
  } catch {
    throw new ServiceError("DEPENDENCY_UNAVAILABLE");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function publicKeyMatches(cert: X509Certificate, privateKey: string) {
  return cert.publicKey.export({ type: "spki", format: "der" })
    .equals(createPublicKey(privateKey).export({ type: "spki", format: "der" }));
}
