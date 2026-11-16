import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/server/auth";
import { oauthEnabled } from "@/lib/server/oauth";
import { AuthForm } from "../auth-form";

export const metadata: Metadata = { title: "Log in" };

export default async function LoginPage() {
  if (await getSession()) redirect("/app/overview");
  return <AuthForm mode="login" oauth={oauthEnabled()} />;
}
