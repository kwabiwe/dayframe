import {getOptionalPageSession} from "@/lib/auth/server";

import { notFound } from "next/navigation";
import { PasswordResetClient } from "@/components/PasswordResetClient";
import { AccountPage } from "@/components/AccountPage";
import { getAuthMode } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Where a Supabase recovery email returns (UIA-317); hosted (provider) sign-in only. */
export default async function ResetPasswordPage() {
  if (getAuthMode() !== "provider") notFound();
  return (
    <AccountPage>
      <PasswordResetClient signedIn={Boolean(await getOptionalPageSession())} />
    </AccountPage>
  );
}
