"use client";
import { usePathname } from "next/navigation";
import { AppShell } from "./AppShell";

export function AccountBoundary({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  if (
    !/^\/(?:$|(?:automation|categories|entries|places|projects|reports|review|settings|tags|timeline)(?:\/|$))/.test(
      path,
    )
  )
    return children;
  return <AppShell>{children}</AppShell>;
}
