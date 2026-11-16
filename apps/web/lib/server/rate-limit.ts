import { RATE_LUA } from "@marginly/shared/redis";
import { headers } from "next/headers";
import { redis } from "./db";

export async function clientIp(): Promise<string> {
  const h = await headers();
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
}

/**
 * Fixed-window limiter for public web endpoints (login, signup, OAuth, exports).
 * Returns true when the caller is over the limit. If Redis is unreachable the request is
 * allowed: an outage of the limiter must not lock everyone out.
 */
export async function rateLimited(bucket: string, limit: number, windowSeconds = 60): Promise<boolean> {
  const ip = await clientIp();
  const window = Math.floor(Date.now() / 1000 / windowSeconds);
  try {
    const n = (await redis().eval(RATE_LUA, 1, `rlweb:${bucket}:${ip}:${window}`, 1, windowSeconds * 2)) as number;
    return n > limit;
  } catch {
    return false;
  }
}
