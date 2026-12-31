"use client";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { setTabOwner } from "@/lib/web-owner";
import { AppShell } from "./AppShell";

/** `owner` is who the server drew this page for: the tab is theirs before anything can be typed or loaded in it. */
export function AccountBoundary({ children, owner: { userId, workspaceId } }: {
  children: React.ReactNode;
  owner: { userId: string; workspaceId: string };
}) {
  const path = usePathname();
  useEffect(() => setTabOwner({ userId, workspaceId }), [userId, workspaceId]);
  if (
    !/^\/(?:$|(?:automation|categories|entries|places|projects|reports|review|settings|tags|timeline)(?:\/|$))/.test(
      path,
    )
  )
    return children;
  return <AppShell>{children}</AppShell>;
}
