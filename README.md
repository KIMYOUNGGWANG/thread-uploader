# Portfolio Growth OS

Internal growth workspace for promoting my owned products. The database/API still uses the legacy `Brand` name, but the product surface is now organized around product profiles, active experiments, channel content, and weekly evidence loops.

## What It Does

- Manage multiple owned products, each with its own Threads credentials, product positioning, and AI content settings.
- Store a product profile: product name, one-line description, target customer, offer promise, landing URL, positioning notes, primary channel, primary metric, and conversion metric.
- Track the active experiment for each product: hypothesis, stage, 7-day window, primary metric, guardrail metric, and current status.
- Generate batches of Threads posts from product topics, target audiences, situations, formulas, hooks, and CTA types.
- Publish pending posts manually or via cron.
- Collect Threads metrics and calculate a weighted performance score.
- Run 2-hour account intelligence snapshots for reply, format, link-ratio, and quality actions.
- Discover viral reference posts from product topics, public Threads profiles, manual imports, and owned post history.
- Manage viral sources per product: keyword searches, competitor handles, excluded terms, source adapters, and run limits.
- Extract viral hook, emotion, structure, topic, and CTA patterns.
- Learn winning and weak growth patterns, then feed that memory into future AI generation.
- Show a weekly scorecard on the dashboard: 7-day buckets of published/measured posts, median views, 10k-view breakout rate, click→conversion→paid funnel, linked vs unlinked views, per-formula rows, and one diagnosed bottleneck (sample → ops → reach → conversion) with a next action.
- Show a portfolio overview with experiment status, primary/conversion metrics, quality state, and next action.
- Morning report on `/` (first screen after login): what went up since yesterday per channel, what goes up today with a countdown and a cancel button, and a to-do list (make private TikTok posts public, reconnect expiring tokens, retry failed uploads, review drafts, low clip stock).
- Multi-channel distribution (`ChannelUpload`): finished factory videos → YouTube Shorts (public), Instagram Reels (public), TikTok (private until the app passes audit); top Threads posts → Instagram carousel card news; published Threads posts → X. Videos and card news wait out a cancel window (default 3h) first.

## Growth Loop

```
Choose product → Set active experiment → Generate channel content → Review/publish → Enter metrics → Learn → Pick next action
```

The default operating cadence is a 7-day evidence sprint. CosmicPath is one product profile in the portfolio, not the whole product.

Each generated post can store:

- `formulaId`
- `topic`
- `targetAudience`
- `situation`
- `hookType`
- `ctaType`
- `qualityScore`
- `performanceScore`
- `performanceTier`
- `campaignId`
- `campaignFormulaId`
- `qualityProfile`
- `qualityPass`
- `linkUrl`
- `utmContent`

Product-level `brandConfig.productProfile` stores the product context injected into future AI generation.
Product-level `brandConfig.activeExperiment` stores the current test and decision criteria.
Brand-level `growthMemory` stores the latest winners, weak signals, and next-batch recommendations.
Brand-level `viralMemory` stores viral reference patterns that are injected into future AI generation.
`AccountInsight` snapshots store recent account metrics and action recommendations.

## Commands

```bash
npm run dev
npm run test
npm run lint
npm run typecheck
npm run build
```

## Cron Endpoints

> 2026-11-09 사용자 결정으로 11/17 실험 동결을 풀었다. `video-factory.yml`(KST 06:00)·`render-video.yml`(KST 06:10)·`render-promo.yml`(월·목 KST 06:30) 스케줄을 다시 켰고, `account-intelligence.yml`은 2시간마다, `shorts.yml` snapshot은 매시간으로 되돌렸다. 새 `distribute.yml`이 30분마다 업로드를 돈다.

- `GET /api/cron/publish` publishes one pending post per product profile. Optional `?brands=slug1,slug2` limits the run. It is the only publisher: GitHub Actions (`.github/workflows/cron.yml`) calls it every 15 minutes with `?slots=` (UTC hours), and the route publishes at most once per slot while the slot's 3-hour window is open, so late GitHub runs still post. The Cloudflare Worker in `cloudflare/scheduler/` calls the same route on the same cadence (see `docs/ops/external-scheduler.md`). Daily trust-tier quotas (newbie 1 / warming 2 / established 5 / authority 8, reset at KST midnight) skip the run with `daily_quota_reached` instead of demoting the post.
- `GET /api/cron/refresh-token` refreshes Threads tokens when they are within 14 days of expiry.
- `GET /api/cron/fetch-metrics` collects Threads insights (6h–14d posts, uncollected and 72h-mature first) and rescoring keeps click/conversion weight. A post Threads reports as deleted (400 "does not exist") is set to `ARCHIVED` with an `errorLog` instead of failing every run.
- `GET /api/cron/learn` refreshes product growth memory from collected metrics. Ranking follows `brandConfig.optimizationGoal` (settings → 캠페인 탭 → 학습 목표): `reach` (default) promotes, auto-queues and samples formulas by views; `conversion` uses the revenue-weighted score. Formula weights and Thompson priors are rebuilt from the recent window each run (never stacked on stored values). `growthMemory.formulaWinners` (formula-level, 2+ posts at or above the brand average) is what lets generated drafts skip review. GitHub Actions (`fetch-metrics.yml`) runs both daily at UTC 12:00.
- `GET /api/cron/viral` discovers viral references, has Claude analyze the top 5 `referenceScore` references among the latest 30 not-yet-analyzed ones, and refreshes product viral memory (keeping the feedback-owned top performers). External posts carry no engagement counts, so TOP-search rank, keyword overlap, and repeat sightings feed their score. GitHub Actions (`viral.yml`) runs it every 4 hours; Claude analysis only on the 00:41/12:41 UTC runs (`analyze=false` otherwise). After harvesting it tries the day's `ref_replay` draft, so the refill cron's own attempt is usually `already_today`.

  레퍼런스 레이더: `viral.yml`은 4시간마다 `viralDiscovery.keywords`로 Threads 키워드 검색 TOP 글을 수집하고, 저장되는 `ViralExample`의 `rawMetrics`에 `referenceScore`와 `eligibleSource`를 남긴다. refill 크론은 자격 있는 참고 글 중 점수 1위로 하루 최대 1개의 `ref_replay` 초안을 만든다(원본의 상황·감정선은 가져오고 문장·고유 디테일은 새로 쓰며, 원본 id는 `qualityReasons`에 태그. 2026-10-28부터 적용 — 이전에는 구조만 따랐으므로 그 이전 `ref_replay` 표본은 판정에서 구분해서 본다). `keywords`를 비우면 수집과 `ref_replay`가 모두 꺼진다(킬 스위치). 킬 스위치를 켜면 `viral` 크론이 그 브랜드를 통째로 건너뛰므로 cosmicpath의 own-post `viralMemory` 갱신도 함께 멈춘다. 최초 설정 시드: `npx tsx scripts/seed-reference-radar.ts [--dry-run] [--own-handle=<name>]`는 `cosmicpath`의 비어 있는 `keywords`·`ownHandle`만 채우고 기존 값은 덮어쓰지 않는다. 로컬 `.env`가 없으면 같은 동작을 `Seed Reference Radar` 워크플로(`GET /api/cron/seed-reference-radar?brand=cosmicpath[&apply=true]`)로 실행한다. 2026-11-04까지 cosmicpath 키워드는 한 번도 시드되지 않아 모든 viral 실행이 `no_keywords`로 끝났다.
- `GET /api/cron/trends?brands=slug` (brands required) harvests the last 72h of Korean community tension from two sources — Threads keyword search with the brand's own token (per-domain keywords, 72h window, ranked by TOP-search placement and keyword overlap since the public API exposes no engagement counts, usernames stripped) and Claude (Sonnet) web search — transposes it into brand hooks, and stores `brandConfig.trendRadar`, which generation injects as timely material. GitHub Actions (`trends.yml`) runs it daily at KST 06:29 for `vars.TREND_BRAND_SLUGS` (default `cosmicpath`).
- `GET /api/cron/refill?brand=slug&target=N` tops a product's backlog (publishable PENDING, i.e. `qualityPass` true, + NEEDS_REVIEW under 48h old) up to `target`, at most 6 drafts per run (plus 1 `ref_replay` draft, generated separately), through the same generation pipeline as the dashboard. Drafts from unproven formulas still land in NEEDS_REVIEW, and campaign starts are never auto-approved. GitHub Actions (`refill.yml`) runs it daily at KST 07:13, right after the trend radar.
- `GET /api/cron/account-intelligence` refreshes 48-hour account insight snapshots, intended for a 2-hour cadence.
- `GET /api/cron/shorts/discover?brands=slug1,slug2` harvests YouTube Shorts published in the last 48h for each product's `viralDiscovery.youtube` keywords (falls back to the first 3 product topics) and channel handles, keeping videos ≤ `maxDurationSec` (default 180s), and stores them as `ViralExample` rows with `source = youtube_shorts`. Only products whose `youtube_shorts` adapter is enabled run; `?brands=` narrows the set. Costs up to ~820 quota units per product per run (search.list is 100 units; capped at 8 searches). GitHub Actions (`shorts.yml`) runs it every 6 hours at `:07` for `vars.SHORTS_BRAND_SLUGS` (default `cosmicpath`). Shorts never feed Threads learning: `learn`, `viral` analysis and the viral report exclude `source = youtube_shorts`.
- `GET /api/cron/shorts/snapshot` re-reads statistics for shorts published in the last 72h (one `videos.list` per 50 ids), records an hourly `ViralExampleSnapshot`, recomputes `velocityScore` as views-per-hour over the last 6h window, and deletes shorts older than 7 days (YouTube API caching terms). GitHub Actions (`shorts.yml`) runs it hourly at `:37`. The feed is at `/brands/[slug]/shorts`, sorted by `velocityScore` with 24h/48h and 국내/해외 filters.

- `GET /api/cron/distribute[?brands=slug1,slug2][&schedule=false]` queues uploads, then runs every due one within ~200s. Queuing: `COMPLETED` video drafts whose `autoPublishAt` (render time + `distribution.cancelWindowHours`) passed in the last 48h, are not canceled and not judged "bad" → one row per connected video channel; card news → the most-viewed published Threads post of the last `cardNews.lookbackDays` with 2+ slides, up to `cardNews.dailyCap` per KST day, scheduled after the cancel window; X → Threads posts published in the last 24h, fitted to X's weighted 280 limit, up to `x.dailyCap` per KST day. Running: a row is claimed as `UPLOADING` before any platform call; a transient error requeues with 10m/30m/2h backoff (3 attempts), a 4xx is final; a row still `UPLOADING` after its lock (10 min) is marked `FAILED` for a human to check instead of re-uploading. Instagram and TikTok are polled from `PROCESSING` until live (24h cap). GitHub Actions (`distribute.yml`) runs it at :11 and :41.
- `GET /api/cron/channel-metrics` reads views/likes/comments/shares for uploads published in the last 14 days (every 6h at most per row). Runs inside `fetch-metrics.yml`. TikTok private posts have no readable stats; TikTok stats also need `video.list` in `TIKTOK_SCOPES`.

### Connecting YouTube, TikTok and X

Settings → 기본 → "영상·카드뉴스·X 배포". Each button goes through `/api/oauth/{youtube|tiktok|x}/start?brandId=`; register `https://<APP_URL>/api/oauth/{platform}/callback` as the redirect URI in each developer console. Tokens are stored encrypted on `ChannelAccount` and refreshed automatically. Instagram keeps using the existing connection on `Brand`.

- YouTube: Google Cloud OAuth client (Web) with the YouTube Data API v3 enabled. While the OAuth consent screen is in "Testing", Google expires refresh tokens after 7 days — publish the consent screen to keep the connection. Uploads (`videos.insert`) take a large share of the default daily quota; check the project's quota page before raising volume.
- TikTok: an app with Login Kit + Content Posting API (Direct Post). Until TikTok audits the app, posts can only be `SELF_ONLY`; the morning report lists them to switch to public by hand.
- X: an OAuth 2.0 app (confidential client) with read+write. The free tier allows a small monthly post count; keep `x.dailyCap` low.

Distribution settings live in `brandConfig.distribution` (`cancelWindowHours`, `video.channels`, `cardNews.{enabled,dailyCap,minViews,lookbackDays}`, `x.{enabled,dailyCap}`) and are edited on the same settings card.

Vercel Cron only runs the daily feedback job (`/api/cron/feedback` in `vercel.json`; Hobby allows daily schedules only). Every other cron is called by GitHub Actions, and the time-sensitive ones also by the Cloudflare Worker.
The cron publish route refreshes tokens at the publish boundary via `getFreshBrandCredentials`.
`CRON_SECRET` is required in production: cron calls must send `Authorization: Bearer <CRON_SECRET>` (query-string secrets are rejected), and with no secret set every cron call is refused.

## Environment

Copy `.env.example` to `.env` and configure:

- `DATABASE_URL`
- `ANTHROPIC_API_KEY`
- `CRON_SECRET`
- `ENCRYPTION_KEY` (required: session signing + token encryption, never reuse `CRON_SECRET`)
- `CONVERSION_WEBHOOK_SECRET` (server-only; required for paid events sent to `/api/webhooks/conversion` via `x-webhook-secret` header. Browser tracker sends click/conversion only)
- `YOUTUBE_API_KEY` — YouTube Data API v3 key for the shorts radar; optional, adapter is off by default.
- `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` — Google OAuth client for Shorts uploads.
- `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` — TikTok app for video uploads. Optional `TIKTOK_SCOPES` (default `user.info.basic,video.publish`; add `video.list` for stats once approved).
- `X_CLIENT_ID`, `X_CLIENT_SECRET` — X OAuth 2.0 app for cross-posting.
- `APP_URL` — public base URL; card news slide URLs (`/api/cards/<postId>?slide=N&format=jpg`) are built from it and must be reachable by Instagram.
- Optional GitHub variable `VIDEO_FACTORY_BRANDS` (default `cosmicpath`) — brands the video factory renders for.
- Optional `APP_URL` GitHub repository variable for the manual account intelligence workflow fallback. Defaults to `https://thread-uploader.vercel.app`.
- Use the manual GitHub workflow or another external scheduler for sub-daily account intelligence on Vercel Hobby.
- Legacy fallback Threads settings if needed

## Non-Goals

- No external team onboarding or customer workspace is part of this cycle.
- No payment, plan, or seat-management surface is part of this cycle.
- TikTok public posting waits for TikTok's app audit; until then uploads are private and switched to public by hand.

## Database

Prisma schema lives in `prisma/schema.prisma`. Every schema change ships with a migration in `prisma/migrations/`; the `Prisma migration drift` workflow fails a PR whose migrations do not build exactly that schema.

To change the schema, with `DATABASE_URL` pointing at a **local** Postgres:

```bash
npx prisma migrate dev --name <change>
```

Review the generated SQL and commit it with the schema. After the PR is merged, apply it to production from a `main` checkout with `migrate deploy` against the direct (non-pooled) URL. Never run `migrate dev`, `db push` or `migrate reset` against production. Details, the one-time reconcile and recovery steps: `docs/ops/db-migrations.md`.
