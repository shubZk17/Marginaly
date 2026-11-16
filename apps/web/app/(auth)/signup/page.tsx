import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/server/auth";
import { oauthEnabled } from "@/lib/server/oauth";
import { AuthForm } from "../auth-form";

export const metadata: Metadata = { title: "Sign up" };

export default async function SignupPage() {
  if (await getSession()) redirect("/app/overview");
  return <AuthForm mode="signup" oauth={oauthEnabled()} />;
}
