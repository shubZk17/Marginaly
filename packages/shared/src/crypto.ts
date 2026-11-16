import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

// ------------------------------------------------------------------ project keys

export interface GeneratedKey {
  /** Full secret. Shown to the user exactly once and never stored. */
  key: string;
  /** sha256 of the key: the only thing persisted. */
  hash: string;
  /** Non-secret display prefix, e.g. "mk_live_a1b2c3". */
  prefix: string;
}

export function generateProjectKey(env: "prod" | "staging"): GeneratedKey {
  const key = `mk_${env === "prod" ? "live" : "test"}_${randomBytes(24).toString("base64url")}`;
  return { key, hash: sha256Hex(key), prefix: key.slice(0, 14) };
}

export function looksLikeProjectKey(s: string): boolean {
  return /^mk_(live|test)_[A-Za-z0-9_-]{20,64}$/.test(s);
}

// ------------------------------------------------------------------ envelope encryption

/**
 * Key-management interface. Each workspace has its own data key (DEK); the DEK is stored
 * wrapped by the KMS and provider API keys are encrypted with the DEK. Swap in AWS KMS /
 * GCP KMS by implementing these two methods.
 */
export interface Kms {
  wrapKey(dek: Buffer): Promise<string>;
  unwrapKey(wrapped: string): Promise<Buffer>;
}

function seal(key: Buffer, plaintext: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(".");
}

function open(key: Buffer, sealed: string): Buffer {
  const [v, iv, tag, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || ct === undefined) throw new Error("malformed ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]);
}

/** Local-dev KMS adapter: wraps DEKs with a master key from the environment. */
export class LocalKms implements Kms {
  private readonly master: Buffer;

  constructor(masterKeyBase64: string) {
    this.master = Buffer.from(masterKeyBase64, "base64");
    if (this.master.length !== 32) throw new Error("KMS_MASTER_KEY must be 32 bytes, base64-encoded");
  }

  async wrapKey(dek: Buffer): Promise<string> {
    return seal(this.master, dek);
  }

  async unwrapKey(wrapped: string): Promise<Buffer> {
    return open(this.master, wrapped);
  }
}

export function kmsFromEnv(): Kms {
  const key = process.env.KMS_MASTER_KEY;
  if (!key) throw new Error("KMS_MASTER_KEY is not set");
  return new LocalKms(key);
}

export async function newWrappedDek(kms: Kms): Promise<string> {
  return kms.wrapKey(randomBytes(32));
}

export async function encryptSecret(kms: Kms, wrappedDek: string, plaintext: string): Promise<string> {
  return seal(await kms.unwrapKey(wrappedDek), Buffer.from(plaintext, "utf8"));
}

export async function decryptSecret(kms: Kms, wrappedDek: string, sealed: string): Promise<string> {
  return open(await kms.unwrapKey(wrappedDek), sealed).toString("utf8");
}

// ------------------------------------------------------------------ webhook signatures

/** `t=<unix seconds>,v1=<hex hmac-sha256 of "<t>.<body>">` (same shape as Stripe). */
export function signWebhook(secret: string, body: string, timestampSeconds: number): string {
  const mac = createHmac("sha256", secret).update(`${timestampSeconds}.${body}`).digest("hex");
  return `t=${timestampSeconds},v1=${mac}`;
}

export function verifyWebhook(secret: string, body: string, header: string, toleranceSeconds = 300, now = Date.now()): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  if (Math.abs(now / 1000 - t) > toleranceSeconds) return false;
  return safeEqual(signWebhook(secret, body, t), `t=${t},v1=${parts.v1}`);
}
