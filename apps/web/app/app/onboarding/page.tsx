import type { Metadata } from "next";
import { currentProject, requireSession } from "@/lib/server/auth";
import { collectorUrl, gatewayUrl } from "@/lib/server/db";
import { OnboardingWizard } from "./wizard";

export const metadata: Metadata = { title: "Connect your app" };

export default async function OnboardingPage() {
  const session = await requireSession();
  const project = await currentProject();
  return <OnboardingWizard collectorUrl={collectorUrl()} gatewayUrl={gatewayUrl()} projectName={project.name} readOnly={session.readOnly} />;
}
