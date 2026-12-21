
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/AuthForm";
import { AccountPage } from "@/components/AccountPage";
import { getOptionalPageSession } from "@/lib/auth/server";
import { safeNextPath } from "@/lib/auth/next-path";
import { getAuthMode } from "@/lib/session";

export const dynamic = "force-dynamic";

export default async function LoginPage({
  searchParams
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Where to go once signed in (a same-site path only), e.g. Settings from the iPhone.
  const next = safeNextPath((await searchParams).next);
  const session = await getOptionalPageSession();
  if (session) redirect(next ?? "/");

  return (
    <AccountPage>
      <AuthForm requestReset={(await searchParams).reset === "1"} allowPasswordReset={getAuthMode() === "provider"} mode="login" next={next} />
    </AccountPage>
  );
}
