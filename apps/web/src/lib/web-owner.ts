/** The `userId:workspaceId` a change was made for: the server refuses it when the browser is now signed in to another. */
export const WEB_OWNER_HEADER = "x-dayframe-web-owner";

export const webOwnerKey = (owner: { userId: string; workspaceId: string }) => `${owner.userId}:${owner.workspaceId}`;

// Whose data this tab shows. All tabs share one sign-in, so another tab can change it under this one.
let tabOwner: { userId: string; workspaceId: string } | null = null;
let accountReloadStarted = false;

/**
 * The shell tells it whose data it just loaded. A workspace switch moves the tab on; another person never
 * does: whatever was typed here was the first person's, so the page starts again instead.
 */
export function setTabOwner(
  owner: { userId: string; workspaceId: string },
  reload: () => void = () => window.location.reload()
) {
  if (tabOwner && tabOwner.userId !== owner.userId) {
    if (!accountReloadStarted) {
      accountReloadStarted = true;
      reload();
    }
    return;
  }
  tabOwner = owner;
}

/** Every change names the account and workspace this tab shows, unless the caller already named one. */
export function withTabOwner(init?: RequestInit): RequestInit | undefined {
  if (!tabOwner || !init?.method || /^(get|head)$/i.test(init.method)) return init;
  if (new Headers(init.headers).has(WEB_OWNER_HEADER)) return init;
  const headers = init.headers instanceof Headers || Array.isArray(init.headers)
    ? Object.fromEntries(new Headers(init.headers)) : init.headers;
  return { ...init, headers: { ...headers, [WEB_OWNER_HEADER]: webOwnerKey(tabOwner) } };
}

export function resetTabOwnerForTests() {
  tabOwner = null;
  accountReloadStarted = false;
}
