# Fleet product checklist (archived 2026-11-29)

> Superseded by the [current checklist](../product-readiness-checklist.md).
> Kept for the detailed scoring, evidence, new-project setup and AI-native
> workflow rules that the Site Health scoreboard still uses.

Use this canonical checklist for initial readiness and ongoing product care.
New projects require an explicit owner request. Each item points at its owning
workflow; this is the index, not another tracker.

The operating cycle is **inspect → prioritize → improve → verify live →
measure outcomes → decide the next action**. A collector, source audit or report
covers only part of that cycle. A review may justify leaving a surface alone,
with a reason and next review date.

## Current two-category framework

Owner decision, 27 October 2026: keep the next review simple, with **Product &
design** and **SEO & growth**. Both have separate Effort and Result readings,
/10 per category and independent /20 totals before justified exemptions.

- Product effort covers the core loop, all promised features, understandable
  workflows, exceptional design/motion, AI/CLI/API/MCP readiness, technical
  delivery/recovery, PSI Swarm performance and ongoing measurement/maintenance.
- Growth effort covers technical SEO/footer, keyword research, 100+ useful
  pages and 1,000+ intent-matched coverage where applicable, indexing checks,
  AI-readable facts, backlinks/distribution and measured passive/active actions.
- Product Results: **DAU, high-intent actions, revenue and churn**.
- Growth Results: **discoverability, visits and AI & Google answers**.
- Question intent levels: brand, category, problem, alternatives/comparisons and
  specific buying intent. Keep Google position and AI mention, recommendation,
  citation and accuracy separate. Intent levels are not passed scoring gates.

Each detailed effort item is scored individually, /10, for every current product.
Product has eight items: core loop, promised features, understandable journeys,
design/motion, AI workflows, technical delivery/recovery, speed, and measurement/
maintenance. Growth has eight: foundations/footer, research,100 useful published
pages,1,000 useful pages where applicable, AI-readable facts, distribution,
acquisition measurement, and content upkeep. Do not collapse them into five
compound gates or copy old gate scores into the new item records.

Every item retains completed/remaining work, confidence, verification status and
dated evidence. Item score is completion percentage divided by ten. Anchors are
0 checked absence,2.5 foundations,5 substantial implementation,7.5 most work and
10 all applicable work. An absent review is unknown, not a made-up design score.
Source files alone do not prove design quality or performance. Reuse retained
observations with their dates and limits before running another audit.

Category effort averages all applicable item scores, with one decimal. Unknown
items widen a bounded range; they never disappear from the denominator or count
as observed zero. Scope exemptions require reasons/proof and leave the denominator.
Confidence describes support; it never discounts completion. Results and their
benchmarks remain separate. Publishing is effort; indexing/rank/citations are results.

The UI opens the Portfolio scoreboard across all current products, with total
effort, design work, desktop/mobile PSI, SEO work and measured source readings.
The view selector retains checklist-item comparisons and UI Library adoption;
opening a product reveals all 16 item scores, dated proof and next levers.
Edit details and proof in a secondary panel. The optional state.checklist field
is additive; previous combined requirements, six-category assessments and all
ledger events are retained without conversion. Old gate verification levels
remain historical context, not individual item proof. Detailed state permits24KB
(legacy12KB), with bounded28KB readiness events/requests; other events retain16KB.

The interface definitions live in
[`readiness-framework.ts`](../../apps/web/src/features/readiness/readiness-framework.ts).
Historical six-category assessments, evidence, usage and lever history remain
unchanged under **Previous assessments**; they are not converted to the new
framework. The detailed operational phases below remain supporting references,
not additional top-level categories. The earlier [scoreboard guide](../product-scoreboard.md)
describes the retained historical scoring model.

## Shared UI Library adoption

Track this separately from design quality and the effort score. In Readiness,
choose **UI Library adoption** in the checklist selector, or open a product's
**UI Library** disclosure for web, landing and native source breakdowns.

The percentage is shared controls divided by identified reusable controls in
committed source. It is an estimate, not rendered area or current deployment
coverage. Show exact counts, source revision/date, unmeasured cases and gaps.
Shared shells/footer blocks and direct token-import files are separate counts;
installed packages and unused imports earn no credit. Do not transfer adoption
into design acceptance, joy, accessibility or outcome scores.

Refresh with `node apps/backend/scripts/ui-library-coverage.mjs --fleet-root
/absolute/fleet` after relevant UI work and at the existing weekly review. The
collector reads SaaS Maker's shared `tooling/scripts/ui-library-coverage.mjs`
from its exact local `origin/main` Git revision, preserving dirty checkouts;
private output defaults to Application Support/Fleet Ops/ui-library-coverage.
It scans39 current catalog identities and excludes nested product sources from
their host product. Separate shared-factory landing sources stay explicitly
outside the checkout estimate until scoped. Retain this observation separately
from the readiness ledger when moving devices; it never changes saved scores.

## Scope and completion

- [ ] Use the current catalog lifecycle, audience, and owner intent. Public
      growth applies where growth is intended; private tools need evidence of
      usefulness and reliability. Preserve inactive scope and privacy choices.
- [ ] For each applicable area, identify the intended outcome, baseline,
      acceptance condition, responsible owner, and review date in existing
      project issues or reports. Record justified Not applicable decisions.
- [ ] Keep implementation, live verification, and observed outcomes separate.
      Record the relevant release/URL, evidence date, measurement window and
      coverage. An old pass does not qualify a changed product indefinitely.
- [ ] Set realistic targets and review horizons; report improving, flat,
      declining or unknown outcomes with reasons and a next action.
      Instrumentation does not establish growth; flat results alone do not
      justify endless expansion.
- [ ] Finish safe work within the authorized scope, following the global
      release-autonomy policy. Small fixes and additive compatible changes have
      standing release authorization after checks and rollback preparation;
      other public releases need approval unless already approved. Do not install
      schedules or send outreach merely by checking a box.

## 0. Decide

- [ ] Owner asked for this project explicitly (not inferred from a task)
- [ ] Name and domain: `name-domains` skill for candidates; pick the canonical
      URL before building surfaces around it
- [ ] One-line pitch, audience, and category (support, personal+free-tool,
      personal+saas, data, research, support+saas)
- [ ] Core user problem, first useful result, relevant alternatives, and why
      the intended audience would choose this product are explicit
- [ ] Stack choice per the Fleet stack-quality rule in the root `AGENTS.md`:
      strongest evidenced fit, not fastest to implement
- [ ] Repo placement: new repo vs. existing repo vs. shared tooling

## 1. Scaffold

Via the `fleet-init` skill (`tooling/scripts/fleet-init.sh`):

- [ ] GitHub repo created and cloned into `~/Desktop/fleet/<name>/`
- [ ] `AGENTS.md`, `PROJECT_STATUS.md` (all 6 required sections), `.gitignore`
- [ ] CI workflow (lint + typecheck + test), green on the scaffold
- [ ] Wrangler config if Cloudflare; schema + first migration if a DB
- [ ] README that gets a stranger running, plus a local clone-to-serving check
      (`tooling/scripts/verify-local.mjs`)

The Fleet root is unversioned; the catalog in phase 2 is the project list.

## 2. Register in the portfolio

- [ ] `catalog/projects.json` entry in Site Health: classification, purpose,
      lifecycle, repositories, deployment
- [ ] `pnpm catalog:sync` in saas-maker, then `pnpm --dir ../site-health
      docs:projects` so the project dossier generates
- [ ] `presentation.directory` metadata filled (a few material `technologies`,
      not a dependency dump) when the product is publicly listed
- [ ] Canonical entity identity so the name-agreement check has something to
      compare against (`tooling/docs/agent-indexing-standard.md`)

## 3. Landing + design

- [ ] Landing engine chosen: `tooling/templates/web-landing`, the
      `ios-landings` factory, or the app homepage itself. Bespoke needs a
      written reason; see `tooling/docs/landing-surface-classification.md`
- [ ] Use [design-workflow](https://github.com/sass-maker/saas-maker/blob/main/tooling/skills/design-workflow/SKILL.md): preserve an
      existing surface's direction; new surfaces or explicit redesigns get
      distinct rendered directions for the owner to choose
- [ ] Landing, onboarding and application follow the same product design
      system and vocabulary; promises, screenshots, pricing and access match
      the actual product. Follow the real CTA to the first useful app state
- [ ] Footer contract: authored product footer, then project strip + Ask AI
      shared extension (Site Health `docs/footer-compliance-latest.md`)
- [ ] Favicon set and OG/social image
- [ ] Verified at 390 / 768 / 1440 px; no invented screenshots, customers,
      numbers, or integrations anywhere on the page
- [ ] Readability, keyboard/focus behavior, contrast, touch targets, and
      loading/empty/error/success states work in the rendered core journey;
      review changes after release. A design score or screenshot alone is
      insufficient evidence of usability

## 4. Trust + security basics

- [ ] Privacy policy (and terms if applicable), linked from the footer, that
      only claims what the code actually does
- [ ] Security headers; Turnstile on public forms/waitlists where applicable
- [ ] No secrets in the repo; cookie flags, CORS, and rate limiting where
      relevant
- [ ] Dependencies, privacy disclosures, data retention and recovery paths
      remain appropriate as the product changes; failures have an owner and a
      tested recovery path where data or service continuity requires one

## 5. Deploy + links

- [ ] Confirm release authorization under the global policy above; prepare
      rollback and verify the actual live change after release
- [ ] Deployed (Cloudflare by default); every Cloudflare resource attributed
      to this project in the catalog/dossier, nothing unowned
- [ ] `cloudflare-spend-guard`: new resources stay inside free tier or
      explicitly approved spend
- [ ] DNS + canonical URL settled; www/apex redirect and HTTPS correct
- [ ] GitHub repo metadata: homepage URL, description, topics (catalog-approved
      values only)
- [ ] `fleet-deploy-parity` deploy guard clean before the first real deploy

## 6. SEO + GEO + content growth

### SEO: maintain useful pages and earn relevant discovery

- [ ] [seo-research](https://github.com/sass-maker/saas-maker/blob/main/tooling/skills/seo-research/SKILL.md): identify audience,
      language/market, relevant queries and intent. Inspect current search
      results and competing pages for priority opportunities; keyword matching
      means satisfying the searcher's task, not repeating exact phrases
- [ ] Map priority intent/query groups to existing or proposed pages. Use
      [content-coverage](https://github.com/sass-maker/saas-maker/blob/main/tooling/skills/content-coverage/SKILL.md) to identify useful
      gaps, weak coverage and overlap. Choose refresh, new page, investigation
      or leave alone; prioritize product fit before search volume
- [ ] Qualify third-party brand-profile and distribution platforms by intended
      audience fit, editorial quality, cost, submission terms, and privacy.
      Keep product name, canonical URL, category, description, and claims accurate;
      record the selected platform, resulting public URL, publication date, and
      any submission or indexing receipt. A published profile or submitted URL
      records effort only, not indexing, traffic, or ranking
- [ ] Distribute original or meaningfully adapted material only where the
      destination serves the audience. Keep an evidence-backed destination and
      date for each contribution; avoid duplicate blasts, unsupported claims,
      or treating publication volume as growth
- [ ] Before every public post, run the Humanizer skill. If it is not listed
      with advertised skills, check the managed install at
      `~/.local/share/agent-config/skills/humanizer/SKILL.md`. Review the rewrite
      against approved facts and preserve claims, links, and disclosures; retain
      the final copy revision. If the skill cannot be loaded, hold that post and
      report the missing step
- [ ] Keep important pages accurate as the product and market change:
      capabilities, instructions, comparisons, examples, screenshots, pricing,
      links and sources. Refresh stale answers substantively; do not change a
      date merely to imply freshness
- [ ] Pages offer original, supported value and a clear relevant next step.
      Internal links connect the reader to the next useful answer or workflow;
      remove unsupported claims and consolidate competing pages when justified
- [ ] [seo-audit](https://github.com/sass-maker/saas-maker/blob/main/tooling/skills/seo-audit/SKILL.md): verify live titles,
      descriptions, canonicals, redirects/status codes, sitemap/robots,
      headings, alt text and structured data against actual visible content
- [ ] Structured data uses the canonical entity identity, with Organization
      and WebSite/app nodes per `tooling/docs/agent-indexing-standard.md`
- [ ] Search Console property and sitemap are configured. Inspect discovery,
      crawl, indexing and Google-selected canonicals for important changed
      pages, not only the homepage. A submission is not proof of indexing
- [ ] For changed owned URLs, record the first-observed index state, inspected
      URL, selected canonical, and evidence time in Search Console. This is not
      the exact index event time, and absence from a `site:` query alone does
      not prove exclusion. For external profiles, use evidence available from
      the relevant engine or destination. Recheck at a stated observation
      window; no fixed 24-hour interval guarantees indexing
- [ ] Review relevant query–page pairs: impressions, position, CTR, clicks,
      intent and downstream actions. Investigate declines and high-exposure,
      low-click pages before selecting a content, snippet or technical fix
- [ ] Compare complete windows with consistent filters. Separate brand and
      non-brand discovery, relevant and off-intent queries, and concentration
      in a few pages/products. Report qualified visits and useful conversions
      where available; do not equate more pages or impressions with growth
- [ ] For a fixed query set, record unique owned URLs appearing in the top 20
      results with engine, query, date, and position. Measure non-QA referral
      visits that complete a useful conversion over a stated window; missing
      attribution stays unknown

### GEO: earn accurate inclusion in AI answers

- [ ] Maintain consistent product identity and accurate, readable answers on
      owned pages: clear capabilities, limitations, use cases, comparisons,
      documentation and evidence that a reader or engine can verify
- [ ] Agent indexing follows the Fleet contract: `llms.txt`, `/api/ai`,
      markdown alternates, robots/sitemap, name agreement and HEAD/GET parity.
      Use `tooling/templates/agent-surfaces` and
      [agent-ready](https://github.com/sass-maker/saas-maker/blob/main/tooling/skills/agent-ready/SKILL.md). These support access;
      their presence does not establish citations or recommendations
- [ ] Measure a versioned set of real audience questions, separating neutral
      problem/category/comparison prompts from brand lookup. Record engine,
      surface, date and coverage; distinguish mentions, citations, factual
      accuracy and recommendations. Search ranking is a separate measurement
- [ ] Inspect the actual answers and cited competitor/third-party pages when
      our product is absent, misrepresented or unsupported. Identify the
      specific missing answer, proof, entity signal or access barrier before
      proposing owned-page changes or legitimate third-party contributions
- [ ] Keep brand-controlled third-party profiles and contributed facts
      consistent with verifiable owned evidence and known product limits.
      Record profile and contribution URLs/dates as effort; measure citations
      to brand-authored URLs as distribution results, separately from
      independent editorial citations and accurate recommendations
- [ ] Verify authorized changes live, then repeat comparable observations on
      the same prompt set and engine/surface. Review citation and mention
      changes separately from attributable referrals and useful actions;
      keep small samples, failed captures and missing attribution explicit
- [ ] Separate effort (qualified profiles, useful published contributions,
      versioned prompt runs, and retained submission/index receipts) from result
      (first-observed index state/evidence time, unique owned top-20 URLs,
      citations to brand-authored URLs, independent AI citations, accurate
      recommendations, and non-QA referral conversions). Publishing, submission,
      impressions, or screenshots can document activity or visibility but do not
      establish qualified use or growth by themselves. None is guaranteed by a
      publication or a 24-hour wait

Public distribution is applicable only where the catalog records a public
audience and the owner intends discovery. Internal, private, local, or otherwise
non-public products may record Not applicable with the reason; do not expose
their URLs or force a public profile. Missing evidence remains unknown rather
than zero, and this checklist is guidance—not an auto-ticked readiness state.

Use [evidence and exact-edit review](https://github.com/sass-maker/saas-maker/blob/main/tooling/skills/seo-research/references/opportunity-review.md)
for both lanes. Google's guidance on
[helpful content](https://developers.google.com/search/docs/fundamentals/creating-helpful-content)
and [AI features](https://developers.google.com/search/docs/appearance/ai-features)
also applies; technical eligibility does not guarantee visibility or growth.

## 7. Analytics + observability

- [ ] Use the existing [App Health integration](https://github.com/sass-maker/app-health/blob/main/docs/integration-readiness.md) for applicable browser/native analytics, source attribution, named product actions, endpoint health and intentional logs; verify each capability, project and environment without building duplicate measurement.
- [ ] Define meaningful discovery-to-core-task and repeated-value steps. Distinguish clicks, completed outcomes, failures, repeats and returning use; collect only privacy-appropriate data.
- [ ] Verify accepted events and bounded, labelled QA readbacks: scope, source, window, retries/deduplication, alerts and daily counts where applicable. Exclude QA from organic demand; source wiring alone proves neither delivery nor report correctness.
- [ ] Configure applicable Microsoft Clarity and verify live collection with `clarity-fleet-health`; preserve holds/N/A decisions and use it for browser behavior alongside App Health.
- [ ] Use `ping` for useful alertable events such as signup, waitlist.join or payment.failed; verify the selected destination without adding unrequested notifications.
- [ ] Verify Site Health picks up the domain for performance and Search Console collection; catalog registration is not proof of collection.
- [ ] For every catalog product, including internal/local tools, provide automatic rolling 30-day usage collection with unit, exact window, freshness, coverage, sampling, bot and identity limits; keep people, browser IDs, devices, sessions, actions and backend requests distinct. Define meaningful core actions separately from the audience proxy. Use privacy-safe local counters or existing first-party metadata when public browser analytics is inapplicable; do not require manual owner-use reports or add hosted telemetry to private tools. Unknown is a tracking gap, never zero, and new counters cannot reconstruct earlier use.
- [ ] Treat only fresh, healthy, complete, qualified exact core-action zero across the full 30-day window as closure-review evidence; positive audience alone is not use, sampled/estimated/lower-bound zero never qualifies, and verified inactivity prompts owner review rather than automatic closure or archive.
- [ ] Verify scheduled execution and surface failures using existing operational tooling.

## 8. Product acceptance + launch (owner approves the launch plan)

- [ ] Compare promised core workflows with alternatives and category expectations. Record required capabilities, deliberate omissions and actual gaps; prioritize fit and complete useful tasks over feature counts. Do not claim parity from a feature list or mockup.
- [ ] Verify the promised workflow end to end, including applicable signup/install, permissions, input, useful result, save/reopen/export and recovery. Check supported platforms and package/app versions; keep unavailable private/native checks explicit.
- [ ] For applicable CLI/API/MCP and agent surfaces, document discovery, setup, auth scopes, errors and bounded/idempotent actions; test a supported agent through a real core workflow and recovery. Justify N/A where the product does not benefit from an interface. Presence or documentation alone is not end-to-end proof.
- [ ] `test-quality`: a regression test on the core loop
- [ ] Positioning/copy pass (`marketing` skill): claims match what shipped
- [ ] `launch-campaign`: one owner-approved plan; directory runs use its
      launchkit reference (`tooling/launchkit/`). Honest-evidence rules apply
      (`submitted` is not `scheduled` is not `live`)
- [ ] Match distribution to a specific audience and useful demonstrated task.
      Attribute relevant channels through the existing analytics; review visits,
      completed outcomes and feedback. Adapt weak positioning or handoffs from
      evidence instead of counting listings, posts or submissions as adoption

## 9. Post-launch verification

- [ ] `public-product-smoke`: a guest can complete the core loop
- [ ] Performance baseline and relevant budgets recorded (`web-perf`): loading,
      interaction and layout stability on representative devices, routes and
      data. Investigate real regressions; verify optimizations on comparable
      workloads. CI/Lighthouse alone does not prove real-user performance
- [ ] `fleet-deploy-parity`: production matches `origin/main`
- [ ] `PROJECT_STATUS.md` updated to reflect what is actually live
- [ ] GEO tracking: query added to `geo-observatory` scope if the product
      should be measured weekly
- [ ] `content-coverage` audit if the product should grow organic traffic

## 10. Ongoing review and improvement

- [ ] Give applicable areas a named cadence and event-triggered review after
      meaningful product, content or deployment changes. Reuse existing Site
      Health reporting and App Health collection; verify actual execution,
      current coverage and failed/stale streams before interpreting trends
- [ ] Refresh automatic usage sources in the weekly review. Combine App Health
      and internal-tool reports once, preserve their source dates and limits,
      and verify a fresh visible-scoreboard export after import. Apply local
      reports after disabled browser sources; retain prior scores and history.
- [ ] For actively maintained products, review collection health, relevant
      acquisition/conversion trends and regressions weekly. Review priority-page
      freshness, keyword/intent and competitive coverage, AI-answer evidence,
      design and core-workflow gaps monthly. Use existing configured measurement
      panels and justify lifecycle-appropriate exceptions; this does not install
      a new routine or enlarge a frozen measurement scope
- [ ] Each review connects observations to a decision: keep, refresh, fix,
      investigate, retire or wait for a defined observation window. Name the
      affected page/workflow, reason, expected outcome and follow-up date;
      complete in-scope repairs rather than only producing another report
- [ ] Maintain freshness, intent fit, competitive coverage, AI-answer accuracy,
      usability, core-workflow parity, performance and reliability; prioritize
      evidenced gaps within the product's intended lifecycle
- [ ] After an authorized release, verify the live change against the recorded baseline; explain flat/declining results, concurrent changes and uncertainty without claiming before/after causation.
- [ ] Keep unresolved work in the owning repository's existing GitHub Issues
      and update the existing acceptance record. Status reports distinguish
      implemented, live-verified and outcome-reviewed work, with justified
      exceptions and current dates. Checklist completion never means every
      future outcome is guaranteed
- [ ] For scored product work, update the affected private assessment and lever:
      work completed, observed result, dated proof, remaining gate and best next
      action. Keep prior assessments/progress, validate the import, refresh the
      live workspace and export a backup as the scoreboard guide describes

## AI-native workflows

Review **every current application**, including internal tools, private products and
native apps. Scope follows the current catalog, independently of which products
already have a score assessment. Missing assessments do not exempt an application.
Choose interfaces that benefit its core job; do not require every app to ship a
CLI, API and MCP server. For each application, retain applicability, dated proof,
remaining gaps, a reason for each exemption and the next bounded improvement.

1. **Appropriate entry point.** Declare the core task, intended operator and the
   CLI, API, MCP, agent workflow, browser or native automation that serves it.
   Include platform permissions and installation. A missing promised interface is
   a gap, not an exemption; explain why an excluded interface does not help the job.
2. **Discoverable instructions.** Align capability discovery, installed version/help,
   setup, scoped authentication, instructions, skills and runnable examples with
   shipped behavior. A fresh agent must find the starting point and limits without
   hidden owner context. Public indexing is separate from operational usability.
3. **Dependable contract.** Verify structured inputs/outputs, schema and version
   expectations, errors and exit codes, bounded timeouts and cancellation. Exercise
   real API/MCP discovery and end-to-end calls. For native or browser workflows,
   document the result and recovery contract appropriate to the platform.
4. **Safe, scoped actions.** Verify least privilege, revocable access, explicit
   read/write boundaries, previews or confirmation where appropriate, idempotent
   mutations, bounded retries, private prompt/data handling, untrusted-input defenses
   and recovery from interrupted actions. Preserve owner data and recovery paths.
5. **Shipped workflow proof.** Have a fresh agent complete a core task and a negative
   or recovery case in the actual shipped runtime. Retain replayable steps, version,
   date, permission scope, useful output and observed failure/recovery behavior.
   Interface presence, a screenshot or passing source tests alone is insufficient.
6. **Useful use and follow-up.** Measure core completions and successful recovery
   over a stated window. Keep QA, background activity and real agent-assisted use
   separate; missing tracking stays unknown. Record work completed separately from
   its observed result and compare evidence after the next bounded improvement.

This is cross-category Product, Engineering and Measurement evidence, not GEO or
a seventh category. It does not change the six-category formula, imported ratings
or backup schema. An applicable check without evidence remains unverified.

## Conditional branches

- **iOS / native app**: the public page comes from the `ios-landings`
  factory, not `web-landing`. `apple-native` covers build and QA,
  `apple-release` covers release.
- **LLM-powered product**: follow `tooling/docs/ai-client-standard.md`; set spend, retry and output caps before launch.
- **No public web surface**: public landing/SEO/GEO and Clarity checks can be
  N/A with a cataloged reason. Product design, core usefulness, reliability,
  privacy and appropriate measurement still apply.
