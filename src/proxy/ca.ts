/**
 * CA + server-cert factory for the secrets MITM proxy.
 *
 * A long-lived root CA is generated once and cached at
 * `~/.cache/opencode-daytona/ca.{crt,key}`. The cert PEM is uploaded into
 * every workspace sandbox's trust store so TLS termination at the secrets
 * proxy looks legitimate to SDKs inside the sandbox.
 *
 * Leaf certificates for each intercepted domain are minted on demand,
 * signed by the CA, and cached in-process.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import forge from "node-forge";

export interface CaPair {
  certPem: string;
  keyPem: string;
}

export interface LeafPair {
  certPem: string;
  keyPem: string;
}

const DEFAULT_SUBJECT = [
  { name: "commonName", value: "opencode-daytona proxy CA" },
  { name: "organizationName", value: "opencode-daytona" },
  { shortName: "OU", value: "local MITM" },
];

export function defaultCacheDir(): string {
  return join(
    process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
    "opencode-daytona",
  );
}

export function loadOrCreateCa(cacheDir = defaultCacheDir()): CaPair {
  mkdirSync(cacheDir, { recursive: true });
  const certPath = join(cacheDir, "ca.crt");
  const keyPath = join(cacheDir, "ca.key");

  if (existsSync(certPath) && existsSync(keyPath)) {
    return {
      certPem: readFileSync(certPath, "utf8"),
      keyPem: readFileSync(keyPath, "utf8"),
    };
  }

  const pair = generateCa();
  writeFileSync(certPath, pair.certPem);
  writeFileSync(keyPath, pair.keyPem);
  chmodSync(keyPath, 0o600);
  return pair;
}

function generateCa(): CaPair {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01" + Date.now().toString(16);
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date();
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 10);
  cert.setSubject(DEFAULT_SUBJECT);
  cert.setIssuer(DEFAULT_SUBJECT);
  cert.setExtensions([
    { name: "basicConstraints", cA: true, critical: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
    { name: "subjectKeyIdentifier" },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    certPem: forge.pki.certificateToPem(cert),
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
  };
}

const LEAF_CACHE = new Map<string, LeafPair>();

export function mintLeaf(domain: string, ca: CaPair): LeafPair {
  const cached = LEAF_CACHE.get(domain);
  if (cached) return cached;

  const caCert = forge.pki.certificateFromPem(ca.certPem);
  const caKey = forge.pki.privateKeyFromPem(ca.keyPem);
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "02" + Date.now().toString(16);
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date();
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 1);
  cert.setSubject([{ name: "commonName", value: domain }]);
  cert.setIssuer(caCert.subject.attributes);
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
    { name: "extKeyUsage", serverAuth: true, clientAuth: true },
    {
      name: "subjectAltName",
      altNames: [{ type: 2, value: domain }],
    },
  ]);
  cert.sign(caKey, forge.md.sha256.create());
  const pair: LeafPair = {
    certPem: forge.pki.certificateToPem(cert),
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
  };
  LEAF_CACHE.set(domain, pair);
  return pair;
}
