import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findBrand: vi.fn(),
  findPosts: vi.fn(),
  updateBrand: vi.fn(async () => ({})),
  // brandConfig is saved through patchBrandConfig: re-read the brand (findBrand), then a compare-and-set updateMany
  updateBrandConfig: vi.fn(async () => ({ count: 1 })),
  updatePost: vi.fn(async () => ({})),
  executeRaw: undefined as ReturnType<typeof vi.fn> | undefined,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    brand: { findUnique: mocks.findBrand, update: mocks.updateBrand, updateMany: mocks.updateBrandConfig },
    post: { findMany: mocks.findPosts, update: mocks.updatePost },
    get $executeRaw() {
      return mocks.executeRaw;
    },
  },
}));

import { learnBrandGrowth } from "@/lib/growth-service";

function post(id: string, formulaId: string, views: number) {
  return {
    id,
    brandId: "brand_1",
    formulaId,
    topic: null,
    targetAudience: null,
    situation: null,
    hookType: null,
    ctaType: null,
    campaignId: null,
    views,
    likes: 0,
    replies: 0,
    reposts: 0,
    clicks: 0,
    conversions: 0,
    manualPaidConversions: 0,
    performanceScore: null,
    publishedAt: new Date("2026-10-01T00:00:00Z"),
    metricsAt: new Date("2026-10-05T00:00:00Z"),
  };
}

// Learning only ranks formulas with 5+ posts, so every fixture formula gets five.
const HIGH_VIEWS = [5000, 4000, 4500, 4800, 4200];
const LOW_VIEWS = [100, 120, 110, 90, 130];
const posts = (prefix: string, formulaId: string, views: number[]) =>
  views.map((count, index) => post(`${prefix}${index}`, formulaId, count));

describe("learnBrandGrowth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.executeRaw = undefined;
    mocks.findBrand.mockResolvedValue({
      id: "brand_1",
      // Stored weights already drifted to the ceiling from previous daily runs.
      formulaWeights: JSON.stringify({ winner: 10, loser: 1 }),
      brandConfig: "{}",
    });
    mocks.findPosts.mockResolvedValue([
      ...posts("w", "winner", HIGH_VIEWS),
      ...posts("l", "loser", LOW_VIEWS),
    ]);
  });

  it("reports learning input differences between posts and Threads publications", async () => {
    const pub = (views: number) => ({ views, likes: 0, replies: 0, reposts: 0, metricsAt: new Date("2026-10-05T00:00:00Z") });
    mocks.findPosts.mockResolvedValue([
      { ...post("same", "f", 100), publications: [pub(100)] },
      { ...post("diff", "f", 100), publications: [pub(250)] },
      { ...post("none", "f", 100), publications: [] },
    ]);

    const result = await learnBrandGrowth("brand_1");

    expect(result.learningInputDiff).toEqual({ missing: 1, changed: 1, changedPostIds: ["diff"] });
  });

  it("under the default reach goal, a paid conversion on a low-view formula does not make it the winner", async () => {
    mocks.findPosts.mockResolvedValue([
      ...posts("w", "winner", HIGH_VIEWS),
      ...posts("l", "loser", LOW_VIEWS).map((lowPost) => ({ ...lowPost, manualPaidConversions: 1 })),
    ]);

    const result = await learnBrandGrowth("brand_1");

    expect(result.promotedFormulas).toEqual(["winner"]);
    expect(result.demotedFormulas).toEqual(["loser"]);
    expect(result.memory.formulaWinners).toEqual(["winner"]);
  });

  it("under the conversion goal, the paying formula wins", async () => {
    mocks.findBrand.mockResolvedValue({ id: "brand_1", formulaWeights: "{}", brandConfig: JSON.stringify({ optimizationGoal: "conversion" }) });
    mocks.findPosts.mockResolvedValue([
      ...posts("r", "reach", HIGH_VIEWS),
      ...posts("m", "money", LOW_VIEWS).map((lowPost) => ({ ...lowPost, manualPaidConversions: 1 })),
    ]);

    const result = await learnBrandGrowth("brand_1");

    expect(result.promotedFormulas).toEqual(["money"]);
  });

  it("rebuilds formula weights from the window instead of stacking on stored weights", async () => {
    const result = await learnBrandGrowth("brand_1");

    expect(result.updatedWeights?.winner).toBe(4);
    expect(result.updatedWeights?.loser).toBe(2);
    expect(mocks.updateBrand).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ formulaWeights: expect.stringContaining('"winner":4') }),
    }));
  });

  it("learns only from posts measured for at least 72 hours", async () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
    mocks.findPosts.mockResolvedValue([
      { ...post("f", "fresh", 50), publishedAt: hoursAgo(24) },
      { ...post("m", "mature", 50), publishedAt: hoursAgo(100), metricsAt: new Date() },
      { ...post("n", "unpublished", 50), publishedAt: null },
    ]);

    await learnBrandGrowth("brand_1");

    const saved = mocks.updateBrandConfig.mock.calls[0] as unknown as [{ data: { brandConfig: string } }];
    const priors = (JSON.parse(saved[0].data.brandConfig) as { thompsonPriors: Record<string, unknown> }).thompsonPriors;
    expect(Object.keys(priors)).toEqual(["mature"]);
  });

  // Reach learning scores `views ?? 0`, so a post that is old enough but whose views were last read early
  // (or never) would be taught as a flop. fetch-metrics already re-reads such posts first, so waiting is cheap.
  it("under the reach goal, keeps posts whose views were last read before the 72h mark out of learning", async () => {
    mocks.findPosts.mockResolvedValue([
      ...posts("w", "winner", HIGH_VIEWS),
      ...posts("l", "loser", LOW_VIEWS),
      // published 2026-10-01, views read 6 hours later
      ...posts("e", "early", [10, 10, 10, 10, 10]).map((earlyPost) => ({ ...earlyPost, metricsAt: new Date("2026-10-01T06:00:00Z") })),
    ]);

    const result = await learnBrandGrowth("brand_1");

    expect(result.demotedFormulas).not.toContain("early");
    expect(result.updatedWeights?.early).toBe(3);
    expect(JSON.stringify(result.memory)).not.toContain("early");
  });

  it("reads when the views were taken from the Threads publication, since clicks and manual metrics also bump Post.metricsAt", async () => {
    const earlyPublication = { views: 10, likes: 0, replies: 0, reposts: 0, metricsAt: new Date("2026-10-01T06:00:00Z") };
    mocks.findPosts.mockResolvedValue([
      ...posts("w", "winner", HIGH_VIEWS),
      ...posts("l", "loser", LOW_VIEWS),
      // the post row looks freshly measured (a click arrived on 10-20), but its views are the 6h publication snapshot
      ...posts("c", "clicked", [10, 10, 10, 10, 10]).map((clickedPost) => ({
        ...clickedPost,
        metricsAt: new Date("2026-10-20T00:00:00Z"),
        publications: [earlyPublication],
      })),
    ]);

    const result = await learnBrandGrowth("brand_1");

    expect(result.demotedFormulas).not.toContain("clicked");
    expect(result.updatedWeights?.clicked).toBe(3);
    expect(JSON.stringify(result.memory)).not.toContain("clicked");
  });

  it("keeps posts younger than 72 hours out of formula weights and growth memory", async () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
    mocks.findPosts.mockResolvedValue([
      ...posts("w", "winner", HIGH_VIEWS),
      ...posts("l", "loser", LOW_VIEWS),
      ...posts("f", "fresh", [10, 10, 10, 10, 10]).map((freshPost) => ({ ...freshPost, publishedAt: hoursAgo(6) })),
    ]);

    const result = await learnBrandGrowth("brand_1");

    expect(result.demotedFormulas).not.toContain("fresh");
    expect(result.updatedWeights?.fresh).toBe(3);
    expect(JSON.stringify(result.memory)).not.toContain("fresh");
  });

  it("rebuilds persona and friction weights instead of stacking on stored context weights", async () => {
    const top = "점집에서 10만원 내고 나온 20대";
    const bottom = "월급이 들어오면 바로 사라지는 사람";
    mocks.findBrand.mockResolvedValue({
      id: "brand_1",
      formulaWeights: "{}",
      brandConfig: JSON.stringify({ qualityProfile: "saju_viral", contextWeights: { personaWeights: { [top]: 10, [bottom]: 1 }, frictionWeights: {} } }),
    });
    mocks.findPosts.mockResolvedValue([
      ...posts("w", "winner", HIGH_VIEWS).map((highPost) => ({ ...highPost, targetAudience: top })),
      ...posts("l", "loser", LOW_VIEWS).map((lowPost) => ({ ...lowPost, targetAudience: bottom })),
    ]);

    const result = await learnBrandGrowth("brand_1");

    expect(result.contextWeights?.personaWeights?.[top]).toBe(4);
    expect(result.contextWeights?.personaWeights?.[bottom]).toBe(2);
  });

  // The run reads the brand first and then computes over up to 300 posts. A settings save in between used to be
  // reverted because the whole learned config was merged into the raw string read at the start.
  it("saves the learned config on top of the config stored now, not the one read at the start", async () => {
    mocks.findBrand
      .mockResolvedValueOnce({ id: "brand_1", formulaWeights: "{}", brandConfig: JSON.stringify({ topics: ["topic at start"] }) })
      .mockResolvedValueOnce({ brandConfig: JSON.stringify({ topics: ["topic saved meanwhile"] }) });

    await learnBrandGrowth("brand_1");

    const saved = mocks.updateBrandConfig.mock.calls[0] as unknown as [{ data: { brandConfig: string } }];
    const config = JSON.parse(saved[0].data.brandConfig) as { topics: string[]; thompsonPriors: Record<string, unknown> };
    expect(config.topics).toEqual(["topic saved meanwhile"]);
    expect(Object.keys(config.thompsonPriors).length).toBeGreaterThan(0);
  });

  it("keeps New Year posts out of every learner", async () => {
    const savedConfig = async (fixture: ReturnType<typeof post>[]) => {
      mocks.updateBrand.mockClear();
      mocks.updateBrandConfig.mockClear();
      mocks.findPosts.mockResolvedValue(fixture);
      await learnBrandGrowth("brand_1");
      const saved = mocks.updateBrand.mock.calls[0] as unknown as [{ data: { formulaWeights: string; growthMemory: string } }];
      const savedConfig = mocks.updateBrandConfig.mock.calls[0] as unknown as [{ data: { brandConfig: string } }];
      const { data } = saved[0];
      return {
        priors: (JSON.parse(savedConfig[0].data.brandConfig) as { thompsonPriors: Record<string, unknown> }).thompsonPriors,
        weights: JSON.parse(data.formulaWeights) as Record<string, number>,
        memory: { ...(JSON.parse(data.growthMemory) as Record<string, unknown>), updatedAt: undefined },
      };
    };
    const normal = posts("a", "normal", [100, 120, 140]);

    const withSeason = await savedConfig([...normal, ...posts("n", "ny_ranking", [5000, 5000])]);
    const withoutSeason = await savedConfig(normal);

    expect(Object.keys(withSeason.priors)).toEqual(["normal"]);
    expect(Object.keys(withSeason.weights).filter((id) => id.startsWith("ny_"))).toEqual([]);
    expect(withSeason).toEqual(withoutSeason);
  });

  it("still writes back the score of New Year posts", async () => {
    mocks.findPosts.mockResolvedValue([...posts("a", "normal", [100]), ...posts("n", "ny_ranking", [5000])]);

    await learnBrandGrowth("brand_1");

    const updatedIds = mocks.updatePost.mock.calls.map((call) => (call as unknown as [{ where: { id: string } }])[0].where.id);
    expect(updatedIds.sort()).toEqual(["a0", "n0"]);
  });

  it("batches post score updates via $executeRaw when available and falls back on error", async () => {
    mocks.executeRaw = vi.fn(async () => 2);
    mocks.findPosts.mockResolvedValue([...posts("a", "normal", [100]), ...posts("b", "normal", [500])]);

    const bulkResult = await learnBrandGrowth("brand_1");
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
    expect(mocks.updatePost).not.toHaveBeenCalled();
    expect(bulkResult.scoredPosts).toBe(2);
    expect(bulkResult.scoreWriteFailures).toBe(0);

    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.executeRaw = vi.fn().mockRejectedValueOnce(new Error("raw update failed"));
    const fallbackResult = await learnBrandGrowth("brand_1");
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
    expect(mocks.updatePost).toHaveBeenCalledTimes(2);
    expect(fallbackResult.scoredPosts).toBe(2);
  });
});
