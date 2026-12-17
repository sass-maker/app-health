# Fleet product checklist

Goal: public products that people find, get value from, come back to and pay
for. Internal tools are out of scope. **Baseline** applies to every public
product on every material release. **Sections 1–6** apply to the 3 products in
growth mode. Every public product re-runs the relevant **§2 AI checks**
whenever model-dependent behaviour changes. Scoring and
evidence rules live in the [product scoreboard guide](product-scoreboard.md);
new-project setup, detailed evidence and AI-native workflow rules remain in the
[archived detailed checklist](archive/product-readiness-checklist-2026-11-29.md).

**Growth mode now** (owner decision, 29 November 2026): Pace, CodeVetter,
PostTrainLLM.

## 0. Focus

- [ ] At most **3 public products in growth mode**, each chosen for a real
      user problem, a reason to pick it over today's workaround, and a channel
      that can reach those users. The rest are maintenance: Baseline only.
- [ ] Before the test, set for each: target user, core job, first useful
      outcome, natural return window, primary channel, 30-day target, minimum
      sample to judge it, time/spend budget, review date.
- [ ] At review: **continue** (target hit), **fix** (one named blocker) or
      **park** (two measured misses). Too few users to judge means fix the
      channel or recruiting, not the product. Parking is not retiring.

## 1. First value

- [ ] The first useful outcome is the job done, not a page view or a raw AI
      reply: a graded drill, an evidence-backed verdict, a saved title, a
      usable export.
- [ ] A stranger gets there fast (default: under 60 s on web; for installs,
      time setup and first job separately). Sample input on the page, no
      signup before the first result unless the job needs it, permissions
      explained before they're requested.
- [ ] Native/desktop: on a clean supported machine, the signed download,
      first launch, first useful result, and update with existing data intact
      all work.
- [ ] Watch 3–5 target users try it unaided with their own task; fix where
      they stall.
- [ ] Landing promise, screenshots and pricing match the shipped product; the
      primary CTA goes to the first runnable step; required sign-in, downloads
      and device requirements are shown before users start.

## 2. AI quality

- [ ] The core job still works, or fails clearly, with the model unavailable.
- [ ] An eval set sized to risk (typically 20–50 real tasks, some held out,
      plus every past failure), with a rubric, a pass bar and named
      release-blocking failures, run against the shipped workflow. Re-run on
      any model, prompt, retrieval, tool or fallback change; keep a rollback.
      Public quality claims cover only the tasks and runtimes tested.
- [ ] Product-specific failure modes are tested (e.g. spoilers in hints,
      irrelevant recommendations, unsupported verdicts); grounded output or
      "I don't know" where facts matter.
- [ ] Where Fleet pays for inference: p95 latency and cost per successful job
      known; spend, retry and output caps set (free-ai gateway,
      `ai-client-standard`).
- [ ] Untrusted input tested (prompt injection, cross-account leakage);
      consequential actions confirmed before they run.

## 3. Come back

- [ ] Make the next occurrence of the job easier within its natural window
      (daily drill, next interview, next PR, next season): saved work,
      history/memory, progress, an integration or an opt-in reminder.
- [ ] Measure repeat useful outcomes among users who have had that window to
      return, and find where repeat use drops.

## 4. Share

- [ ] Only where users already want to send a result: a share link or export
      with a good preview and a "try your own" path; show what leaves the
      user's machine or account before it's shared; sensitive output private
      by default.

## 5. Distribute

Run **one primary channel test at a time**. Before it starts, set the
audience, offer, budget, deadline, minimum sample and activation target, and
check you can attribute first useful outcomes to the channel. If the sample
falls short, close the test as inconclusive and retry recruiting or switch
channels. Show a real result, not an ad. Humanizer pass before any public
post.

- [ ] **Communities and direct outreach:** where target users already ask for
      help (Reddit, X, HN, Discord, niche forums, partners).
- [ ] **AI answers** (if chosen as the channel): a fixed set of real problem,
      category and comparison questions on the engines your users use; track
      mention, accuracy and recommendation separately from brand lookups; fix
      the specific gap behind what they cite instead of you.
- [ ] **Agent ecosystems:** ship one valuable job as an MCP server, ChatGPT
      app, Claude connector or skill, list it in the relevant registries, and
      verify a new user can discover, connect (including auth) and complete
      that job in the actual host. Count completed jobs, not listings.
- [ ] **Directories and listicles:** relevant AI-tool directories and "best X
      tools" lists (`ai-listicle-outreach`).
- [ ] **Search:** useful pages for real job queries with a clear path into the
      product; indexing checked in Search Console. Quality over page count.
- [ ] Keep channels that bring users who reach the first useful outcome within
      budget; drop the rest.

## 6. Learn and earn

- [ ] Talk to target users, including people who abandoned or stopped coming
      back. In-app feedback at the result or the failure.
- [ ] Commercial: test a real price or paid pilot early; limits shown upfront;
      track conversion, revenue, churn and margin after model costs. Free:
      name the serving-cost limit.
- [ ] Weekly: one observed bottleneck → one change → one success criterion →
      verify live → check after the window.

## Baseline (every public product, every material release)

- [ ] Canonical domain, HTTPS, privacy policy matching the code, security
      headers, abuse controls, no secrets in repo, user data recoverable.
- [ ] Core-loop regression test, green CI, production matches main, shipped
      flow smoke-tested after release. Works on phone and desktop with
      designed loading/empty/error states and basic accessibility.
- [ ] When a change can amplify metered work, exercise the affected route or
      job on representative data. Compare equivalent outputs and count the
      operations that drive cost. Keep a repeatable regression test in the
      product's existing CI for any known expensive failure.
  - For an asset-only page, check its HTML and dependent assets with a
    browser and a crawler. Both should load with zero application Worker
    invocations or telemetry writes.
  - Where the edge already counts successful reads, verify success emits
    zero per-visit receipts while failures and intended user events remain visible.
  - For database and scheduled work, measure rows scanned and written,
    including index writes. Exercise a retry and an empty or unchanged run
    where relevant. Size batches, retry limits and retention for the
    available **account-wide** allowance.
  - Check Worker CPU and request counts separately. After a material
    release, use the existing account meter to check a comparable traffic
    window and a complete scheduled cycle before claiming bill savings.
- [ ] Every advertised app, CLI, API or MCP path: setup, one useful job and
      one recovery case verified in the shipped version.
- [ ] Content and data stay correct: exercises match answer keys, links work,
      synced catalogs are fresh, failed imports alert and the last good
      snapshot is served.
- [ ] Funnel measured where the job runs (App Health for web; privacy-safe
      local counts or opt-in pilot data for desktop): start → first useful
      outcome → repeat, verified by readback, QA and bots excluded. Unknown
      stays unknown.
- [ ] Catalog entry correct; web standards (footer contract, favicon, OG
      image, phone PSI, Clarity) met.

## What counts as a result

Real target users completing the core job; repeat completion where the job
recurs; paid conversion for commercial products. Discovery visibility is
reported separately from usage. Launches, listings, impressions and passing
checks are effort.
