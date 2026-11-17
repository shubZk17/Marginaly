import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ActionForm } from "@/components/action-forms";
import { Field, Input } from "@/components/ui";
import { adminLoginAction } from "@/lib/server/actions/admin";
import { getAdmin } from "@/lib/server/admin-auth";

export const metadata: Metadata = { title: "Admin sign-in" };

export default async function AdminLoginPage() {
  const admin = await getAdmin();
  if (admin) redirect(admin.totpVerified ? "/admin" : "/admin/totp");
  return (
    <ActionForm action={adminLoginAction} submit="Continue">
      <Field label="Email" htmlFor="email"><Input id="email" name="email" type="email" autoComplete="username" required /></Field>
      <Field label="Password" htmlFor="password"><Input id="password" name="password" type="password" autoComplete="current-password" required /></Field>
    </ActionForm>
  );
}
