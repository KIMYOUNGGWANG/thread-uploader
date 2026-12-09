import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { mirrorThreadsFromPost } from "@/lib/channels/publication-mirror";
import { calculatePerformanceScore, getPerformanceTier } from "@/lib/growth-learning";
import { verifyCronSecret } from "@/lib/cron-auth";
import { getFreshBrandCredentials } from "@/lib/threads-api";
import type { ThreadsCredentials } from "@/lib/threads-api";
import { selectMetricsCandidates } from "@/lib/metrics-selection";

export const maxDuration = 300;

const THREADS_API_BASE = "https://graph.threads.net/v1.0";
const SIX_HOURS = 6 * 60 * 60 * 1000;
const FOURTEEN_DAYS = 14 * 24 * 60 * 60 * 1000;
// Posts never measured (e.g. the scheduler was disabled 2026-08-14..10-04) are backfilled up to 60 days.
const SIXTY_DAYS = 60 * 24 * 60 * 60 * 1000;
// ponytail: fixed batch keeps one call under maxDuration; raise or page when posting volume grows
const BATCH_SIZE = 40;
const CONCURRENCY = 4;
const REQUEST_DELAY_MS = 150;
const INSIGHTS_TIMEOUT_MS = 10_000;
const SOFT_TIME_BUDGET_MS = 120_000;

// A post deleted on Threads answers 400 "does not exist". Never-collected posts sort first for 60 days,
// so without archiving it the same dead post failed every run (cmtj7y2my…, 2026-09-02 → 10-21).
class ThreadsPostGoneError extends Error {}

async function fetchInsights(threadsId: string, accessToken: string) {
  const params = new URLSearchParams({
    metric: "views,likes,replies,reposts,quotes",
    access_token: accessToken,
  });

  const response = await fetch(`${THREADS_API_BASE}/${threadsId}/insights?${params}`, {
    signal: AbortSignal.timeout(INSIGHTS_TIMEOUT_MS),
  });
  const data = await response.json();

  if (!response.ok) {
    const message = `Insights API error (${response.status}): ${data.error?.message ?? "Unknown"}`;
    if (response.status === 400 && /does not exist/i.test(message)) throw new ThreadsPostGoneError(message);
    throw new Error(message);
  }

  const metrics: Record<string, number> = {};
  for (const item of data.data ?? []) {
    metrics[item.name] = item.values?.[0]?.value ?? 0;
  }

  return {
    views: metrics.views ?? 0,
    likes: metrics.likes ?? 0,
    replies: metrics.replies ?? 0,
    reposts: metrics.reposts ?? 0,
  };
}

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = Date.now();
  const eligible = await prisma.post.findMany({
    where: {
      status: "PUBLISHED",
      threadsId: { not: null },
      publishedAt: { lte: new Date(now - SIX_HOURS) },
      OR: [
        { publishedAt: { gte: new Date(now - FOURTEEN_DAYS) } },
        { metricsAt: null, publishedAt: { gte: new Date(now - SIXTY_DAYS) } },
      ],
    },
    select: {
      id: true,
      brandId: true,
      threadsId: true,
      publishedAt: true,
      metricsAt: true,
      clicks: true,
      conversions: true,
      manualPaidConversions: true,
    },
  });
  const posts = selectMetricsCandidates(eligible, {
    now,
    minAgeMs: SIX_HOURS,
    maxAgeMs: FOURTEEN_DAYS,
    uncollectedMaxAgeMs: SIXTY_DAYS,
    limit: BATCH_SIZE,
  });

  // Cache the Promise per brand so concurrent workers (and broken tokens) hit getFreshBrandCredentials once.
  const credentialsByBrand = new Map<string, Promise<ThreadsCredentials>>();
  const getCachedCredentials = (brandId: string): Promise<ThreadsCredentials> => {
    let pending = credentialsByBrand.get(brandId);
    if (!pending) {
      pending = getFreshBrandCredentials(brandId);
      credentialsByBrand.set(brandId, pending);
    }
    return pending;
  };

  const startedAt = Date.now();
  let nextIndex = 0;
  let updated = 0;
  let archived = 0;
  let stoppedForBudget: boolean = false;
  const errors: { id: string; error: string }[] = [];

  async function runWorker() {
    while (nextIndex < posts.length) {
      if (Date.now() - startedAt >= SOFT_TIME_BUDGET_MS) {
        stoppedForBudget = true;
        return;
      }
      const post = posts[nextIndex++];
      if (!post.threadsId) continue;
      try {
        const credentials = await getCachedCredentials(post.brandId);
        const insights = await fetchInsights(post.threadsId, credentials.accessToken);
        // Keep click/conversion counters in the score — insights alone would erase attribution weight
        const score = calculatePerformanceScore({ ...post, ...insights });

        await prisma.post.update({
          where: { id: post.id },
          data: {
            ...insights,
            metricsAt: new Date(),
            performanceScore: score,
            performanceTier: getPerformanceTier(score),
          },
        });
        await mirrorThreadsFromPost(post.id);
        updated++;
      } catch (err) {
        if (err instanceof ThreadsPostGoneError) {
          // Archive instead of zero metrics: zeros would teach the learner this formula flopped.
          await prisma.post.update({
            where: { id: post.id },
            data: { status: "ARCHIVED", errorLog: `Deleted on Threads: ${err.message}` },
          });
          await mirrorThreadsFromPost(post.id);
          archived++;
          continue;
        }
        errors.push({ id: post.id, error: err instanceof Error ? err.message : "Unknown error" });
      }
      if (nextIndex < posts.length && Date.now() - startedAt < SOFT_TIME_BUDGET_MS) {
        await new Promise((resolve) => setTimeout(resolve, REQUEST_DELAY_MS));
      }
    }
  }

  const workerCount = Math.min(CONCURRENCY, posts.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  return NextResponse.json({
    success: true,
    totalEligible: eligible.length,
    selected: posts.length,
    updated,
    archived,
    ...(stoppedForBudget ? { stoppedForBudget: true } : {}),
    errors,
  });
}
