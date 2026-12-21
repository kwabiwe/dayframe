import Link from "next/link";
import type { ReactNode } from "react";
import { DayframeBrand } from "@/components/brand/DayframeBrand";

export function AccountPage({ children }: { children: ReactNode }) {
  return (
    <main className="auth-page">
      <div className="account-content">
        <Link href="/" className="auth-home-link" aria-label="tocblocs home">
          <DayframeBrand decorative size="lg" />
        </Link>
        {children}
      </div>
      <div className="account-art" aria-hidden="true" />
    </main>
  );
}
