# Managing access to tocblocs

The platform owner manages invitations and identity providers. Use a project administrator account. Check [the environment](README.md) first. Keep public registration and anonymous sign-in off.

## Invite someone

1. In Supabase select the project and open Authentication > Users. Search for the exact address first. An existing user should log in or use Forgot password.
2. For a new user choose Add user > Send invitation. Check the address with the requester and send once.
3. The recipient opens the email link, sets their first password and logs in with that email. Check that the correct project records the sign-in. An app invitation and access to a private TestFlight build are separate.
4. If a link expired, check the recipient and project before issuing another link. Never ask for a password or forward a sign-in link.

## Resolve an access problem

- Confirm which website or build the person is using. Check Authentication > Users for the account and last sign-in. Do not create a duplicate to fix a password problem.
- Have the user choose Forgot password on the correct login screen. The same reply appears for any email. A successful reset signs the account out across devices. For a signed-in user, use Settings to change a password.
- For an invitation sent to the wrong person or suspected compromise, escalate immediately to the platform owner. Restrict access in Supabase and verify revocation of app sessions separately. Do not delete the account or workspace as a troubleshooting step.
- In Supabase check Authentication > Emails for templates and SMTP, and URL Configuration for approved redirects. Zoho ZeptoMail EU sends account mail using separate credentials for each project. Check delivery status there. Zoho Mail receives replies to accounts@tocblocs.com. See [email configuration](../vercel-supabase-hosting.md#forgot-password-uia-317).

## Check an invitation reported as spam

Check the specific message's original headers for SPF, DKIM and DMARC results. Keep addresses, message contents and invitation links private. Compare delivery in ZeptoMail EU with the recipient's report. Accepted mail can still go into spam. For an expected invitation the recipient can mark it as not spam.

Namecheap > tocblocs.com > Advanced DNS holds the monitoring-only DMARC policy at `_dmarc`, ZeptoMail DKIM at `20225318._domainkey` and the return path at `bounce-zem`. Check both authoritative servers. Keep Zoho Mail's own domain SPF and DKIM separate. Investigate before enforcing a stricter policy.

## Social sign-in

Production and Staging use separate Apple and Google clients. Both use the browser sign-in flow on web and iOS. Keep the Apple Services ID as the OAuth client ID. The provider callback goes to Supabase, which then redirects to an approved app destination.

| Production setting | Value |
| --- | --- |
| Apple primary app and Services ID | `com.layereight.dayframe` and `com.layereight.dayframe.signin` |
| Apple key | tocblocs Production Login |
| Google project and client | `tocblocs-production` and tocblocs Production Supabase |
| Apple and Google callback | `https://qgsefvzydilaihctyxgm.supabase.co/auth/v1/callback` |
| Supabase sign-in destinations | `https://tocblocs.com/login`, `https://dayframe-web.vercel.app/login`, `dayframe://auth/callback` |

Google's production consent screen accepts Google identities. Supabase must keep new registrations off. The app requires an existing matching user and workspace. A Staging invitation gives no production access. Leave both password recovery URLs in place when changing login redirects.

The invitation and first password establish the account. Use the same verified email for social sign-in. A different address, including an Apple relay alias, cannot be matched by name. Use email login instead. Never switch on public registration to resolve a provider error.

- Supabase > Authentication > Sign In / Providers. Keep each provider limited to its intended client. Check URL Configuration for both Staging web hosts at /login and the iOS return URL dayframe-staging://auth/callback. Register the Supabase callback shown by the provider editor with Apple and Google. For Staging both should point to `https://odliezqccngruksynkts.supabase.co/auth/v1/callback`.
- Apple Developer > Certificates, Identifiers & Profiles > Identifiers. The Services ID `com.layereight.dayframe.staging.signin` is grouped with `com.layereight.dayframe.staging` only. Refresh the Staging provisioning profile after capability changes. Keys > tocblocs Staging Login signs the client secret. The private key is held outside Git in the owner's restricted local Apple key directory. Arrange an encrypted backup before replacing that Mac.
- **Renew by 14 May 2027**. Both Apple client secrets expire 14 June 2027. Generate a fresh signed secret with the same team, key and Services ID, update the matching Supabase project, one environment at a time, verify sign-in, then record the new expiry. Retain the previous valid secret securely until verification. [Apple provider instructions](https://supabase.com/docs/guides/auth/social-sign-in/auth-apple)
- Google Cloud > tocblocs Staging > Google Auth Platform. Use project `tocblocs-staging` and web client `tocblocs Staging Supabase`. Keep Audience in Testing. Under Test users choose Add users, enter the approved Staging address, save and check the list. Remove access here when testing ends. This list does not grant workspace access or revoke existing app sessions.
- Google Groups > tocblocs-support > Group settings. Keep joining restricted, conversations visible to members and membership visible to owners only. Allow external support enquiries. Under Google Auth Platform > Branding check that the support address is tocblocs-support@googlegroups.com. Keep accounts@tocblocs.com as the developer contact. Never expose a personal mailbox as the support address.
- Verify invited and uninvited cases on web and iPhone, including cancellation, logout and return to the same workspace. Check timer Start and Stop across devices. Reaching a provider screen alone does not verify login. If a provider fails, disable only that provider in the affected project and verify email login. Keep the previous deployment available for rollback.
