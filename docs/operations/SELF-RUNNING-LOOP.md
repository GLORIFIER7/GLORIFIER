# The self-improvement loop and the income loop

What runs on its own, what waits for a person, and where each step can be checked. A step counts as
working only when the place named here shows it, not because the code exists.

## Self-improvement

| Step | What does it | Where to check |
|---|---|---|
| Find what is broken on main | `scripts/repair-queue.mjs`, every three hours | The issue labeled `repair-queue` |
| Fix it | A person or an authorized coding agent takes the first item under "To fix" and opens a draft pull request | The pull request |
| Review and merge | The independent reviewer and the owner, under the existing branch rules | The pull request |
| Deploy | Railway and Cloudflare Pages follow main. The public API Worker is deployed by the owner only | "What is live" in the issue |
| Confirm | The same workflow passes on main, and the item leaves the list by itself | The issue |

The list reads the last finished run of each workflow, because the last 50 runs of the whole repository
can miss a failure: runs started by review comments fill that window. It gives nobody permission to
merge, deploy, spend or change access. Nobody ticks an item off by hand.

Items stay out of "To fix" when a code change can't help yet: a timed job that failed once in the last
two days, a job that never got a machine, a workflow that changed after it failed and has not run since,
and a workflow that is only started by hand. The first two are listed for a check that merging requires.

## Income

| Step | What does it | Where to check |
|---|---|---|
| A customer finds the product | `public/store/`, linked from the app, the project page, the README and the sitemap | https://glorifier.pages.dev/store/ |
| The customer pays and gets it | Gumroad sells and delivers the GitHub Actions starter kit | The Gumroad dashboard |
| The sale is recorded | `src/lib/revenue/gumroad.ts`, about every 30 minutes, once the owner sets `GUMROAD_ACCESS_TOKEN` | The `revenue_ledger` table |
| Sales are compared with cost | `getFundingStatus()`, once the owner sets `GLORIFIER_MONTHLY_COST_USD` | `funding` in the owner's `/api/payouts` answer |

- The import only reads from Gumroad. It stores no buyer name or email address and moves no money.
- Gumroad pays the seller directly, so this income never becomes a balance that the app can pay out.
- A refund, a partial refund or a dispute takes the whole sale off, in the month of the sale. A dispute
  that the seller wins puts it back. A sale is recorded once its fee is known.
- The share of an affiliate is not income. It comes off together with Gumroad's fee.
- `salesCoverCost` is `null` until the owner enters the cost. Unknown is not the same as covered.
- A sale is not money received. Gumroad holds it until it pays the seller, and nothing here verifies a
  payout yet, so `receivedUsd` and `fundsItself` stay `null`.
- The checkout for the Pro and Business plans is not part of this loop. What it still needs is in the
  [release gates](../CUSTOMER-COMMERCE-AND-AGENT-GOVERNANCE-RELEASE-GATES.md).

## Settings for the server

| Name | What it is |
|---|---|
| `GUMROAD_ACCESS_TOKEN` | A read-only Gumroad token. Without it nothing is read. |
| `GLORIFIER_MONTHLY_COST_USD` | What the enterprise costs each month, in US dollars. It is shown only to the owner. |
