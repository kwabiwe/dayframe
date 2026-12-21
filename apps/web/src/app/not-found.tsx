import Link from "next/link";
import { AccountPage } from "@/components/AccountPage";
import { getOptionalPageSession, isAuthenticatedPageSession } from "@/lib/auth/server";

export default async function NotFound() {
  const signedIn = isAuthenticatedPageSession(await getOptionalPageSession());
  return <AccountPage>
    <div className="auth-card-head">
      <div className="account-404" aria-label="404" role="img" />
      <h1>Page not found</h1>
      <p>This link may be out of date. Check the address or head back to tocblocs.</p>
    </div>
    <Link className="account-action" href={signedIn ? "/" : "/login"}>{signedIn ? "Go to Today" : "Go to log in"}</Link>
  </AccountPage>;
}
