import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";

function v4ToInt(ip: string): number {
  const p = ip.split(".").map(Number);
  return ((p[0]! << 24) | (p[1]! << 16) | (p[2]! << 8) | p[3]!) >>> 0;
}

const BLOCKED_V4: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
];

/** True for loopback, private, link-local (incl. cloud metadata 169.254.169.254), CGNAT, multicast and reserved ranges. */
export function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const n = v4ToInt(ip);
    return BLOCKED_V4.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (n & mask) === (v4ToInt(base) & mask);
    });
  }
  if (family === 6) {
    const a = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
    if (mapped) return isBlockedAddress(mapped[1]!);
    if (a === "::" || a === "::1") return true;
    const first = parseInt(a.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (a.startsWith("64:ff9b:") || a.startsWith("::ffff:")) return true; // NAT64 / other v4-mapped forms
    return false;
  }
  return true; // not an IP at all
}

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfError";
  }
}

/** Syntactic check used when a user saves a webhook URL. The network-level check happens at send time. */
export function validateOutboundUrl(raw: string, opts: { allowPrivate?: boolean } = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError("not a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new SsrfError("only http(s) URLs are allowed");
  if (url.username || url.password) throw new SsrfError("credentials in URLs are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!opts.allowPrivate) {
    if (isIP(host) && isBlockedAddress(host)) throw new SsrfError("address is in a private or reserved range");
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local"))
      throw new SsrfError("internal hostnames are not allowed");
  }
  return url;
}

export interface SafePostResult {
  status: number;
  body: string;
}

/**
 * POST to a user-supplied URL without letting it reach internal services:
 *  - the DNS answer is validated inside the socket's own lookup, so the address that was
 *    checked is the address that is connected to (no DNS-rebinding window);
 *  - redirects are not followed;
 *  - the request has a hard timeout and the response body is capped.
 */
type DnsLookup = (hostname: string, options: { all: true }, cb: (err: Error | null, addresses: { address: string; family: number }[]) => void) => void;

/**
 * A socket `lookup` that rejects any hostname with a private or reserved address among its
 * DNS answers. Because the check runs inside the connection's own resolution, the address that
 * was validated is the address that gets connected to: there is no DNS-rebinding window.
 */
export function createGuardedLookup(allowPrivate: boolean, resolve: DnsLookup = dnsLookup as unknown as DnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...(options as object), all: true }, (err, list) => {
      if (err) return callback(err, "", 0);
      if (!allowPrivate) {
        const bad = list.find((a) => isBlockedAddress(a.address));
        if (bad) return callback(new SsrfError(`${hostname} resolves to a private or reserved address`), "", 0);
      }
      if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: typeof list) => void)(null, list);
      callback(null, list[0]!.address, list[0]!.family);
    });
  };
}

export async function safePost(
  rawUrl: string,
  body: string,
  headers: Record<string, string>,
  opts: { timeoutMs?: number; allowPrivate?: boolean } = {},
): Promise<SafePostResult> {
  const allowPrivate = opts.allowPrivate ?? process.env.ALLOW_PRIVATE_WEBHOOKS === "1";
  const url = validateOutboundUrl(rawUrl, { allowPrivate });
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const guardedLookup = createGuardedLookup(allowPrivate);

  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(
      url,
      {
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body).toString() },
        lookup: guardedLookup,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size <= 16_384) chunks.push(c);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    const hardTimer = setTimeout(() => req.destroy(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    req.on("timeout", () => req.destroy(new Error(`timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    req.on("close", () => clearTimeout(hardTimer));
    req.end(body);
  });
}
