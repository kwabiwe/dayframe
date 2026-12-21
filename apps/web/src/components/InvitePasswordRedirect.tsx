"use client";

import { useEffect } from "react";

/** Dashboard invitations return to the project's Site URL after Supabase verifies the link. */
export function InvitePasswordRedirect() {
  useEffect(() => {
    const fragment = window.location.hash;
    if (!fragment) return;
    const params = new URLSearchParams(fragment.slice(1));
    if (params.get("type") === "invite" || params.get("error_code") === "otp_expired") {
      window.location.replace("/reset-password" + fragment);
    }
  }, []);
  return null;
}
