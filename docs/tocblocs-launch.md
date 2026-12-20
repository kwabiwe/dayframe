# tocblocs launch preparation

Staging only. Use lowercase tocblocs and tocblocs Staging. Keep the six-colour symbol. The outlined lockup is the same in both themes, with opposite text colours. Existing asset paths remain valid. Old artwork in the root archive is historical.

## Web and identity

- After approval, verify ownership and TLS for tocblocs.com on the existing web project. Test the apex first, then redirect www to the apex preserving paths and queries. A separate staging.tocblocs.com is optional and must point only to a verified Preview. Keep the current API hosts and old links reachable. Never redirect API POSTs to the marketing domain.
- Set canonical and share URLs on the public homepage only after cutover. Test login, signup, confirmation, password recovery and logout with exact, environment-specific redirect allowlists. Existing host cookies cannot move to another domain. Allow sign-in on the new host without ending old sessions.
- Do not switch the iOS API as part of DNS. backendIdentity.ts maps the two Vercel origins to dayframe-production and dayframe-staging. A new origin would need explicit, verified mappings, native shortcut and Watch allowlist checks, and migration tests for origin-keyed caches and diagnostics. Test queued work across an upgrade before any switch. Keep existing bundle, app group, keychain, shortcut, widget, scheme, APNs and notification identifiers.
- Retain the old deployments for rollback. Verify scheduled jobs, alerts, older clients, hosting budgets, timer sync, Health, location and paired Watch before releasing. Never rewrite existing titles, workspaces, user names or event history.

## Drafts for owner review

Keep the existing en-GB app record after the Apple conversion. Check name availability and signing continuity first. Use **tocblocs** with subtitle **Time tracking in blocks**. Keywords: timer,calendar,activities,workout,places,shortcuts,watch,reports.

Track your day in blocks. Start a timer from your iPhone or Apple Watch, review your week on iPad and see where your time went. Choose whether to add saved places, journeys or Apple Health summaries.

Release notes: Dayframe is now tocblocs. Your account, saved blocks and shortcuts stay with you.

Beta notes: Check the name and icon after updating. Try an offline block, reconnect, then check Today and both Watch complications.

Marketing https://tocblocs.com/ | Privacy https://tocblocs.com/privacy | Support https://tocblocs.com/support

Before publication, verify a monitored support address, controller details, retention and deletion policy, App Privacy declarations and consent copy. Replace beta feedback instructions with the public support channel. Capture fresh iPhone, iPad and Watch screenshots with synthetic data. Check beta invitations and public repository descriptions separately.

## Supabase email drafts

Keep the provider confirmation URL placeholder and existing authentication flow. Test in Staging before changing any external template. Verify sender domain, SPF, DKIM and DMARC before changing sender identity.

- Confirmation subject: Confirm your tocblocs account
- Confirmation body: Welcome to tocblocs. <a href="{{ .ConfirmationURL }}">Confirm your email</a> to start tracking. If you did not request this account, ignore this message.
- Recovery subject: Reset your tocblocs password
- Recovery body: <a href="{{ .ConfirmationURL }}">Choose a new password</a> for tocblocs. If you did not request a reset, ignore this message.
