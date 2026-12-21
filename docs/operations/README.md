# tocblocs operations

Start here when supporting a user or changing a service. Update the relevant guide with the change. Keep incident logs, screenshots and release evidence out of this handbook. Keep keys, links containing tokens and personal details out of Git and tickets.

| Environment | Website | Fallback and iOS API | Supabase project |
| --- | --- | --- | --- |
| Staging | [staging.tocblocs.com](https://staging.tocblocs.com) | dayframe-staging.vercel.app | dayframe-staging |
| Production | [tocblocs.com](https://tocblocs.com) | dayframe-web.vercel.app | dayframe |

Check the project name and hostname before every change. The two environments have separate credentials, users and databases. A production account alone gives no access to Staging. Use disposable accounts on Staging.

## Find the right guide

- [Accounts, invitations, email and identity providers](accounts.md)
- [Hosting, redirects, schedules and releases](../vercel-supabase-hosting.md)
- [iPhone setup and checks](../ios-hosted-supabase-runbook.md)
- [TestFlight and rollback checks](../../.codex/reference/release-and-testflight.md)
- [Usage monitoring and release budgets](../../.codex/reference/performance.md)
- [Runtime ownership and data flow](../architecture.md)

For each new procedure record the owner, environment, console path, required access, steps, expected result, recovery action and any renewal date. Link to existing instructions instead of maintaining two copies.
