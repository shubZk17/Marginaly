import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ActionForm } from "@/components/action-forms";
import { CopyButton } from "@/components/client";
import { Code, Field, Input } from "@/components/ui";
import { adminTotpAction } from "@/lib/server/actions/admin";
import { ensureTotpSecret, getAdmin, totpFor } from "@/lib/server/admin-auth";

export const metadata: Metadata = { title: "Admin two-factor" };

export default async function AdminTotpPage() {
  const admin = await getAdmin();
  if (!admin) redirect("/admin/login");
  if (admin.totpVerified) redirect("/admin");
  const secret = admin.totpEnabled ? null : await ensureTotpSecret(admin.id);

  return (
    <div className="space-y-4">
      {secret ? (
        <div className="space-y-2 text-sm">
          <p>Two-factor authentication is required for the admin console. Add this account to your authenticator app, then enter the 6-digit code.</p>
          <p className="break-all"><Code>{secret}</Code> <CopyButton text={secret} label="Copy key" /></p>
          <p className="text-muted">
            Or open <a className="underline" href={totpFor(admin.email, secret).toString()}>this otpauth link</a> on a device with an authenticator app.
          </p>
        </div>
      ) : <p className="text-sm">Enter the 6-digit code from your authenticator app.</p>}
      <ActionForm action={adminTotpAction} submit="Verify">
        <Field label="Code" htmlFor="code">
          <Input id="code" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} required autoFocus />
        </Field>
      </ActionForm>
    </div>
  );
}
