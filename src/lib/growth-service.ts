import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { withThreadsMetrics } from "@/lib/channels/learning-metrics";
import { diffLearningInputs } from "@/lib/channels/learning-input-diff";
import {
  buildGrowthMemory,
  buildGrowthReport,
  calculatePerformanceScore,
  computeWeeklyLift,
  getPerformanceTier,
} from "@/lib/growth-learning";
import {
  computeAdaptiveFormulaWeights,
  computeAdaptiveContextWeights,
  type ContextWeightAdjustmentResult,
} from "@/lib/growth-feedback-loop";
import { parseBrandConfig } from "@/types/brand";
import { patchBrandConfig } from "@/lib/brand-config-patch";
import { DOMAIN_MATRICES } from "@/lib/context-matrix-engine";
import { getDomainPreset } from "@/lib/domain-registry";
import { QUOTA_TRACKS } from "@/lib/quota-bandit-router";
import {
  updateThompsonPriors,
  type FormulaPerformanceObservation,
} from "@/lib/thompson-sampling-router";
import { isNewYearModeId } from "@/lib/new-year/new-year-season";
import { MATURITY_HOURS } from "@/lib/weekly-scorecard";
import { hasMatureSnapshot } from "@/lib/metrics-selection";
import { calculateGoalReward, calculateLearningScore, medianViews, resolveOptimizationGoal } from "@/lib/optimization-goal";

export async function learnBrandGrowth(brandId: string) {
  const brand = await prisma.brand.findUnique({
    where: { id: brandId },
    select: { id: true, formulaWeights: true, brandConfig: true },
  });

  const fetchedPosts = await prisma.post.findMany({
    where: {
      brandId,
      status: "PUBLISHED",
      OR: [
        { views: { not: null } },
        { metricsAt: { not: null } },
        { manualPaidConversions: { gt: 0 } },
        { performanceScore: { not: null } },
      ],
    },
    orderBy: { metricsAt: "desc" },
    take: 300,
    include: {
      publications: {
        where: { channelAccount: { platform: "threads" } },
        take: 1,
        select: { views: true, likes: true, replies: true, reposts: true, metricsAt: true },
      },
    },
  });

  // Must run before withThreadsMetrics strips `publications`.
  const inputDiff = diffLearningInputs(fetchedPosts);

  // Score with current metrics before learning, so weights never use last run's stale scores
  // viewsReadAt: when the views were read. The Threads publication copies Post.metricsAt when it is mirrored, mostly
  // right after fetch-metrics/account-intelligence read views (also on publish and backfill), while Post.metricsAt
  // itself is also bumped by click/conversion events and manual metrics without re-reading views.
  const allScoredPosts = fetchedPosts
    .map((fetched) => ({ ...withThreadsMetrics(fetched), viewsReadAt: fetched.publications?.[0]?.metricsAt ?? fetched.metricsAt }))
    .map((post) => ({ ...post, performanceScore: calculatePerformanceScore(post) }));
  // New Year posts are seasonally inflated, so no learner sees them (their score is still written back).
  const posts = allScoredPosts.filter((post) => !isNewYearModeId(post.formulaId));
  const config = parseBrandConfig(brand?.brandConfig ?? "{}");
  const goal = resolveOptimizationGoal(config);

  // Filter out promotional / subsidized campaigns from organic formula weights to prevent data poisoning
  const organicPosts = posts.filter(
    (post) => !post.campaignId || !post.campaignId.toLowerCase().includes("promo")
  );

  // Posts younger than MATURITY_HOURS haven't collected their views yet and would be learned as failures.
  const matureBefore = Date.now() - MATURITY_HOURS * 60 * 60 * 1000;
  // Learning ranks by the brand's goal (reach = views); the stored performanceScore stays revenue-based for display.
  const learningPosts = (organicPosts.length > 0 ? organicPosts : posts)
    .filter((post) => post.publishedAt != null && post.publishedAt.getTime() <= matureBefore)
    // The reach goal scores `views ?? 0`, so views read before the 72h mark (or never) would be learned as a flop.
    // fetch-metrics re-reads such posts first, so they join the next run.
    .filter((post) => goal !== "reach" || (post.views != null && hasMatureSnapshot(post.publishedAt, post.viewsReadAt)))
    .map((post) => ({ ...post, performanceScore: calculateLearningScore(goal, post) }));
  const memory = buildGrowthMemory(learningPosts);

  let updatedWeights: Record<string, number> | undefined;
  let promotedFormulas: string[] = [];
  let demotedFormulas: string[] = [];
  let updatedBrandConfig: ReturnType<typeof parseBrandConfig> | undefined;
  let contextWeightResult: ContextWeightAdjustmentResult | undefined;

  if (brand) {
    const domainPreset = getDomainPreset(config.qualityProfile);
    const domainFormulaIds = Object.values(domainPreset.trackFormulas).flatMap((formulas) => formulas.map((f) => f.id));
    const campaignFormulaIds = config.campaigns.flatMap((c) => c.formulas.map((f) => f.id));
    const quotaTrackFormulaIds = Object.values(QUOTA_TRACKS).flatMap((t) => t.defaultFormulas);
    const postFormulaIds = posts.map((p) => p.formulaId).filter((id): id is string => typeof id === "string" && id.length > 0);

    const knownFormulaIds = Array.from(new Set([
      ...config.formulas.map((f) => f.id),
      ...campaignFormulaIds,
      ...domainFormulaIds,
      ...quotaTrackFormulaIds,
      ...postFormulaIds,
    ]));

    // Rebuild from the default weight every run: the 300-post window is re-read daily,
    // so stacking ±1 on the stored value walked top formulas to the ceiling without new evidence.
    const weightResult = computeAdaptiveFormulaWeights({}, learningPosts, knownFormulaIds);
    updatedWeights = weightResult.updatedWeights;
    promotedFormulas = weightResult.promotedFormulas;
    demotedFormulas = weightResult.demotedFormulas;

    const domainKey = DOMAIN_MATRICES[config.qualityProfile] ? config.qualityProfile : "saju_viral";
    const matrix = DOMAIN_MATRICES[domainKey] ?? DOMAIN_MATRICES.saju_viral;

    // Rebuilt from the default weight like formula weights, for the same reason.
    contextWeightResult = computeAdaptiveContextWeights({}, {}, learningPosts, matrix.personas, matrix.frictions);

    const observations: FormulaPerformanceObservation[] = learningPosts
      .filter((p) => Boolean(p.formulaId) && typeof p.views === "number")
      .map((p) => ({
        formulaId: p.formulaId!,
        views: p.views ?? 0,
        likes: p.likes ?? 0,
        replies: p.replies ?? 0,
        reposts: p.reposts ?? 0,
        linkClicks: p.clicks ?? 0,
        conversions: p.conversions ?? 0,
        paidConversions: p.manualPaidConversions ?? 0,
      }));

    // Rebuild from neutral priors every run: the 300-post window already covers history,
    // so stacking on stored priors would re-count the same posts daily and freeze exploration.
    const rewardContext = { medianViews: medianViews(observations.map((observation) => observation.views)) };
    const updatedPriors = updateThompsonPriors({}, observations, {
      reward: (observation) => calculateGoalReward(goal, observation, rewardContext),
    });

    updatedBrandConfig = {
      ...config,
      thompsonPriors: updatedPriors,
      contextWeights: {
        personaWeights: contextWeightResult.personaWeights,
        frictionWeights: contextWeightResult.frictionWeights,
      },
    };
  }

  await prisma.brand.update({
    where: { id: brandId },
    data: {
      growthMemory: JSON.stringify(memory),
      ...(updatedWeights && { formulaWeights: JSON.stringify(updatedWeights) }),
    },
  });
  // The run reads the brand first and computes over up to 300 posts; save only what it changed into the config stored now.
  if (updatedBrandConfig) await patchBrandConfig(brandId, brand?.brandConfig, updatedBrandConfig);

  const now = new Date();
  const { scoredPosts, scoreWriteFailures } = await persistPostScores(allScoredPosts, now);

  return {
    success: true,
    brandId,
    learnedPosts: posts.length,
    learningInputDiff: {
      missing: inputDiff.missing.length,
      changed: inputDiff.changed.length,
      changedPostIds: inputDiff.changed.slice(0, 20).map((entry) => entry.postId),
    },
    scoredPosts,
    scoreWriteFailures,
    updatedWeights,
    promotedFormulas,
    demotedFormulas,
    contextWeights: updatedBrandConfig?.contextWeights,
    promotedPersonas: contextWeightResult?.promotedPersonas ?? [],
    demotedPersonas: contextWeightResult?.demotedPersonas ?? [],
    promotedFrictions: contextWeightResult?.promotedFrictions ?? [],
    demotedFrictions: contextWeightResult?.demotedFrictions ?? [],
    weeklyLift: computeWeeklyLift(learningPosts, now),
    ...buildGrowthReport(posts, memory),
  };
}

export const runGrowthFeedbackLoop = learnBrandGrowth;

const SCORE_UPDATE_BATCH_SIZE = 150;
const SCORE_UPDATE_CONCURRENCY = 10;

async function updatePostScoreIndividually(
  posts: Array<{ id: string; performanceScore: number }>,
  now: Date
): Promise<{ scoredPosts: number; scoreWriteFailures: number }> {
  let scoredPosts = 0;
  let scoreWriteFailures = 0;

  for (let i = 0; i < posts.length; i += SCORE_UPDATE_CONCURRENCY) {
    const chunk = posts.slice(i, i + SCORE_UPDATE_CONCURRENCY);
    const results = await Promise.all(
      chunk.map(async (post) => {
        try {
          await prisma.post.update({
            where: { id: post.id },
            data: {
              performanceScore: post.performanceScore,
              performanceTier: getPerformanceTier(post.performanceScore),
              learnedAt: now,
            },
          });
          return true;
        } catch (error) {
          console.warn(
            `[growth] score write skipped for ${post.id}:`,
            error instanceof Error ? error.message : error
          );
          return false;
        }
      })
    );
    for (const ok of results) {
      if (ok) scoredPosts++;
      else scoreWriteFailures++;
    }
  }

  return { scoredPosts, scoreWriteFailures };
}

async function persistPostScores(
  posts: Array<{ id: string; performanceScore: number }>,
  now: Date
): Promise<{ scoredPosts: number; scoreWriteFailures: number }> {
  if (posts.length === 0) return { scoredPosts: 0, scoreWriteFailures: 0 };

  const executeRaw = (prisma as { $executeRaw?: typeof prisma.$executeRaw }).$executeRaw;
  if (typeof executeRaw !== "function") {
    return updatePostScoreIndividually(posts, now);
  }

  let scoredPosts = 0;
  let scoreWriteFailures = 0;

  for (let i = 0; i < posts.length; i += SCORE_UPDATE_BATCH_SIZE) {
    const chunk = posts.slice(i, i + SCORE_UPDATE_BATCH_SIZE);
    try {
      const values = chunk.map((post) =>
        Prisma.sql`(${post.id}::text, ${post.performanceScore}::integer, ${getPerformanceTier(post.performanceScore)}::text)`
      );
      const updatedCount = await executeRaw.call(
        prisma,
        Prisma.sql`
          UPDATE "Post" AS p
          SET "performanceScore" = v.score,
              "performanceTier" = v.tier,
              "learnedAt" = ${now}
          FROM (VALUES ${Prisma.join(values)}) AS v(id, score, tier)
          WHERE p.id = v.id
        `
      );
      const updated = typeof updatedCount === "number" ? updatedCount : chunk.length;
      scoredPosts += updated;
      if (updated < chunk.length) {
        scoreWriteFailures += chunk.length - updated;
      }
    } catch (error) {
      console.warn(
        `[growth] batch score write failed for chunk (${chunk.length} posts), falling back to individual updates:`,
        error instanceof Error ? error.message : error
      );
      const fallback = await updatePostScoreIndividually(chunk, now);
      scoredPosts += fallback.scoredPosts;
      scoreWriteFailures += fallback.scoreWriteFailures;
    }
  }

  return { scoredPosts, scoreWriteFailures };
}
