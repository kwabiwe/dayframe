import { getAuthMode } from "@/lib/session";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/AuthForm";
import { AccountPage } from "@/components/AccountPage";
import { getOptionalPageSession } from "@/lib/auth/server";
import { safeNextPath } from "@/lib/auth/next-path";

export const dynamic = "force-dynamic";

export default async function SignupPage({
  searchParams
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const next = safeNextPath((await searchParams).next);
  const session = await getOptionalPageSession();
  if (session) redirect(next ?? "/");

  if (getAuthMode() === "provider") return <AccountPage>
    <div className="auth-card-head">
      <h1>Have an invitation?</h1>
      <p>tocblocs is invite-only. Open the invitation in your email to create your account.</p>
    </div>
    <Link className="account-action" href={next ? "/login?next=" + encodeURIComponent(next) : "/login"}>Log in</Link>
    <p className="auth-switch">Invitation expired? <a href="mailto:accounts@tocblocs.com">Get help</a></p>
  </AccountPage>;
  return (
    <AccountPage>
      <AuthForm mode="signup" next={next} />
    </AccountPage>
  );
}
