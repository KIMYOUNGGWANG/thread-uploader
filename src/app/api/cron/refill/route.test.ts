import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findBrand: vi.fn(),
  countPosts: vi.fn(),
  findPosts: vi.fn<(args: { where: { status: string } }) => Promise<unknown[]>>(async () => []),
  generate: vi.fn(),
  refillReference: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { brand: { findUnique: mocks.findBrand }, post: { count: mocks.countPosts, findMany: mocks.findPosts } },
}));
vi.mock("@/lib/generate-posts", () => ({ generatePostsForBrand: mocks.generate }));
vi.mock("@/lib/reference-replay-refill", () => ({ refillReferenceReplay: mocks.refillReference }));

const call = async (query: string) => {
  const { GET } = await import("@/app/api/cron/refill/route");
  const response = await GET({ headers: new Headers(), nextUrl: new URL(`http://localhost/api/cron/refill?${query}`) } as never);
  return { status: response.status, body: await response.json() };
};

describe("GET /api/cron/refill", () => {
  beforeEach(() => {
    mocks.findBrand.mockResolvedValue({ id: "b1", slug: "cosmicpath" });
    mocks.generate.mockReset();
    mocks.refillReference.mockReset().mockResolvedValue({ generated: 1, sourceId: "ex_1" });
  });

  it("tops the backlog up to the target without auto-approving campaigns", async () => {
    mocks.countPosts.mockResolvedValue(7);
    mocks.generate.mockResolvedValue({ ok: true, summary: { count: 3, failedCount: 0, linkedCount: 1, campaignId: null, auditSummary: { total: 3, passed: 3, needsReview: 0 } } });

    const { body } = await call("brand=cosmicpath&target=10");

    expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ id: "b1" }), expect.objectContaining({ count: 3, approvedCampaignStart: false }));
    expect(body.generated).toBe(3);
  });

  it("never counts the instagram bio anchor toward the backlog", async () => {
    mocks.countPosts.mockResolvedValue(10);
    await call("brand=cosmicpath&target=10");
    expect(JSON.stringify(mocks.countPosts.mock.calls[0])).not.toContain("ANCHOR");
  });

  // 2026-11-04: ten unapproved promo videos (created NEEDS_REVIEW) held 10 of 14 backlog slots and stopped text refill.
  // 2026-11-05: cosmicpath-global had 7 drafts from 11-01/02 nobody reviewed, target 4 → backlog_full every day.
  // 2026-12-10..24: 12 held cosmicpath drafts (PENDING, qualityPass false) kept refill at backlog_full.
  it("counts publishable posts and text drafts in review under 48h old, but not held drafts or promo videos waiting for approval", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-05T00:00:00.000Z"), toFake: ["Date"] });
    try {
      mocks.countPosts.mockResolvedValue(10);
      await call("brand=cosmicpath&target=10");
      const [args] = mocks.countPosts.mock.calls.at(-1) as unknown as [{ where: { OR: unknown[] } }];
      expect(args.where.OR).toEqual([
        { status: "PENDING", qualityPass: true },
        {
          status: "NEEDS_REVIEW",
          createdAt: { gte: new Date("2026-11-03T00:00:00.000Z") },
          OR: [{ formulaId: null }, { NOT: { formulaId: { startsWith: "video:" } } }],
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves drafts scheduled more than 48h ahead out of the backlog", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-09T12:00:00.000Z"), toFake: ["Date"] });
    try {
      mocks.countPosts.mockResolvedValue(7);
      mocks.generate.mockResolvedValue({ ok: true, summary: { count: 3, failedCount: 0, linkedCount: 0, campaignId: null, auditSummary: { total: 3, passed: 3, needsReview: 0 } } });

      const { body } = await call("brand=cosmicpath&target=10");

      const [args] = mocks.countPosts.mock.calls.at(-1) as unknown as [{ where: { scheduledAt: { lte: Date } } }];
      expect(args.where.scheduledAt.lte.toISOString()).toBe("2026-11-11T12:00:00.000Z");
      expect(body.generated).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips generation when the backlog already meets the target", async () => {
    mocks.countPosts.mockResolvedValue(12);
    const { body } = await call("brand=cosmicpath&target=10");
    expect(body.skipped).toBe("backlog_full");
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("reports generation failures instead of throwing", async () => {
    mocks.countPosts.mockResolvedValue(0);
    mocks.generate.mockRejectedValue(new Error("All 6 drafts failed to generate"));
    const { status, body } = await call("brand=cosmicpath&target=10");
    expect(status).toBe(500);
    expect(body.error).toBe("All 6 drafts failed to generate");
  });

  it("runs the reference replay before the batch and reports it even on backlog_full", async () => {
    const order: string[] = [];
    mocks.refillReference.mockImplementation(async () => (order.push("replay"), { generated: 1, sourceId: "ex_1" }));
    mocks.countPosts.mockImplementation(async () => (order.push("backlog"), 12)); // backlog_full
    const { body } = await call("brand=cosmicpath&target=10");
    expect(body.skipped).toBe("backlog_full");
    expect(body.referenceReplay).toEqual({ generated: 1, sourceId: "ex_1" });
    expect(order).toEqual(["replay", "backlog"]);
    expect(mocks.refillReference).toHaveBeenCalledWith(expect.objectContaining({ id: "b1" }), expect.any(Date));
  });

  it("keeps the normal batch when the reference replay throws", async () => {
    mocks.countPosts.mockResolvedValue(7);
    mocks.refillReference.mockRejectedValue(new Error("threads search down"));
    mocks.generate.mockResolvedValue({ ok: true, summary: { count: 3, failedCount: 0, linkedCount: 1, campaignId: null, auditSummary: { total: 3, passed: 3, needsReview: 0 } } });
    const { body } = await call("brand=cosmicpath&target=10");
    expect(body.generated).toBe(3);
    expect(body.referenceReplay).toEqual({ generated: 0, skipped: "dropped", reason: "threads search down" });
  });

  it("includes the reference replay result in the normal batch response", async () => {
    mocks.countPosts.mockResolvedValue(7);
    mocks.generate.mockResolvedValue({ ok: true, summary: { count: 3, failedCount: 0, linkedCount: 1, campaignId: null, auditSummary: { total: 3, passed: 3, needsReview: 0 } } });
    const { body } = await call("brand=cosmicpath&target=10");
    expect(body.referenceReplay).toEqual({ generated: 1, sourceId: "ex_1" });
  });

  it("rejects missing params", async () => {
    expect((await call("brand=cosmicpath")).status).toBe(400);
  });

  it("under a length experiment, refills by per-arm pending drafts instead of the backlog", async () => {
    const lengthExperiment = { startAt: "2026-01-01T00:00:00.000Z", sequence: "LS", shortMax: 260, longMin: 390 };
    mocks.findBrand.mockResolvedValue({ id: "b1", slug: "cosmicpath", brandConfig: JSON.stringify({ lengthExperiment }) });
    mocks.countPosts.mockResolvedValue(12); // NEEDS_REVIEW nobody will approve during the experiment
    const shortDraft = { content: "가".repeat(200), postCategory: "GROWTH", formulaId: "f", createdAt: new Date("2026-02-01T00:00:00.000Z") };
    mocks.findPosts.mockImplementation(async ({ where }: { where: { status: string } }) => (where.status === "PENDING" ? Array(5).fill(shortDraft) : []));
    mocks.generate.mockResolvedValue({ ok: true, summary: { count: 5, failedCount: 0, linkedCount: 0, campaignId: null, auditSummary: { total: 5, passed: 5, needsReview: 0 } } });

    const { body } = await call("brand=cosmicpath&target=10");

    expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ id: "b1" }), expect.objectContaining({ count: 5 }));
    expect(body.lengthExperiment).toEqual({ arm: "L", pending: { S: 5, L: 0 } });
  });
});
