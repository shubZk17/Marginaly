import { rows, sql } from "@marginly/shared/db/client";
import { cache } from "react";
import { database } from "./db";

/** Feature flags set in the admin console. Read once per request; unknown keys are off. */
const allFlags = cache(async (): Promise<Map<string, boolean>> => {
  const list = await rows<{ key: string; enabled: boolean }>(database().db, sql`select key, enabled from feature_flags`);
  return new Map(list.map((f) => [f.key, f.enabled]));
});

export async function flagOn(key: string): Promise<boolean> {
  return (await allFlags()).get(key) ?? false;
}
