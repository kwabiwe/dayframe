/**
 * Another site's page can post a form here and sign the visitor in to its own account, so their time is saved
 * there. A browser names the page it came from; the iPhone app sends no Origin. A form can't send JSON.
 */
export function signInRequestRefused(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return true;
  if (request.headers.get("sec-fetch-site") === "cross-site") return true;
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  try {
    const from = new URL(origin).host;
    return from !== new URL(request.url).host && from !== request.headers.get("host");
  } catch {
    return true;
  }
}
