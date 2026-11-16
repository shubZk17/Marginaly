"use server";

import { audit, currentProject, inWorkspace, mintProjectKey, ReadOnlyError, requireWriter } from "@/lib/server/auth";

/** Mint the key that is pre-filled into the onboarding snippet. Returned once, never stored in plaintext. */
export async function onboardingKeyAction(): Promise<{ secret?: string; error?: string }> {
  try {
    const s = await requireWriter();
    const project = await currentProject();
    const secret = await inWorkspace(s, async (tx) => {
      const key = await mintProjectKey(tx, s.workspaceId, project.id, project.env, "onboarding");
      await audit(tx, s, "key.create", project.id, { name: "onboarding" });
      return key;
    });
    return { secret };
  } catch (err) {
    if (err instanceof ReadOnlyError) return { error: "This session is read-only." };
    throw err;
  }
}
