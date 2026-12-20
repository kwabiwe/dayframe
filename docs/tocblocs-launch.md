# tocblocs launch preparation

Use lowercase tocblocs in production and tocblocs Staging in the test environment. Keep the six-colour symbol. The outlined lockup is the same in both themes, with opposite text colours. Existing asset paths remain valid. Old artwork in the root archive is historical.

## Web and identity

- The invite-only production app runs at https://tocblocs.com. The www hostname redirects to the apex. Staging runs at https://staging.tocblocs.com with its own database and users. Keep the existing Vercel hosts available for clients and recovery links.
- A new browser origin needs its own sign-in. Retain the exact production recovery redirect alongside the existing fallback. Verify the destination separately on each environment before changing email delivery.
- Do not switch the iOS API as part of DNS. backendIdentity.ts maps the two Vercel origins to dayframe-production and dayframe-staging. A new origin would need explicit, verified mappings, native shortcut and Watch allowlist checks, and migration tests for origin-keyed caches and diagnostics. Test queued work across an upgrade before any switch. Keep existing bundle, app group, keychain, shortcut, widget, scheme, APNs and notification identifiers.
- Retain the old deployments for rollback. Verify scheduled jobs, alerts, older clients, hosting budgets, timer sync, Health, location and paired Watch before releasing. Never rewrite existing titles, workspaces, user names or event history.

## Private TestFlight

The existing en-GB Apple record uses **tocblocs**, with the subtitle **Time tracking in blocks**. The internal beta description covers iPhone, iPad and Apple Watch. Marketing, privacy and support point to the corresponding pages on tocblocs.com. Build 172 is internal. Its tester notes explain the change from Dayframe. The App Store version is a draft.

A future public release would need its own approval, public support contact, privacy disclosures and screenshots using synthetic data.

## Supabase account emails

The [six account email templates](tocblocs-auth-email.json) contain subjects and message bodies only. Links use the URL issued by the sending Supabase project. Reauthentication uses the provider’s one-time code. Before applying a template, compare its placeholders with the active template to preserve the existing flow.

Both hosted dashboards currently require a custom sender to edit these templates. Verify the outgoing domain with the mail provider, then test invitations and password recovery with a disposable Staging account. Check the delivered sender, link destination and completed action before enabling production delivery. Keep domain forwarding, signup policy and existing account sessions independent of sender setup.
