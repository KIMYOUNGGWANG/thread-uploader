import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    brand: { findUnique: vi.fn() },
    viralExample: { createManyAndReturn: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    viralExampleSnapshot: { createMany: vi.fn(), findMany: vi.fn() },
    $executeRaw: vi.fn(),
  },
}));

vi.mock("./youtube-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./youtube-api")>()),
  createYoutubeClient: vi.fn(),
}));
vi.mock("./shorts-harvester", () => ({ harvestShorts: vi.fn() }));

import { prisma } from "@/lib/prisma";
import { harvestShorts, type ShortsCandidate } from "./shorts-harvester";
import { createYoutubeClient, YoutubeQuotaError, type YoutubeVideo } from "./youtube-api";
import {
  SHORTS_SOURCE,
  cleanupShorts,
  discoverShorts,
  saveCandidates,
  snapshotShorts,
  updateChannelBaselines,
} from "./shorts-service";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-10-22T10:30:00.000Z");

const candidate: ShortsCandidate = {
  videoId: "vid1",
  channelId: "ch1",
  channelTitle: "채널",
  title: "제목",
  description: "d".repeat(400),
  publishedAt: new Date(NOW.getTime() - 5 * HOUR),
  durationSec: 30,
  thumbnailUrl: "https://img/1.jpg",
  country: "KR",
  views: 1000,
  likes: 10,
  comments: 2,
  searchKeyword: "ai",
  searchRank: 3,
  keywordHits: 2,
};

type Fn = ReturnType<typeof vi.fn>;
const db = prisma as unknown as {
  brand: { findUnique: Fn };
  viralExample: Record<"createManyAndReturn" | "findMany" | "deleteMany", Fn>;
  viralExampleSnapshot: Record<"createMany" | "findMany", Fn>;
  $executeRaw: Fn;
};

// Rows written by the batched UPDATE whose VALUES alias is `alias`, one object per tuple, in column order.
function updatedRows(alias: string, columns: string[]): Array<Record<string, unknown> & { rawMetrics: Record<string, unknown> }> {
  return db.$executeRaw.mock.calls
    .filter(([strings]) => (strings as string[]).join("").includes(alias))
    .flatMap(([, { values }]) =>
      Array.from({ length: values.length / columns.length }, (_, i) => {
        const tuple = columns.map((column, j) => [column, values[i * columns.length + j]]);
        const written = Object.fromEntries(tuple) as Record<string, unknown>;
        return { ...written, rawMetrics: JSON.parse(written.rawMetrics as string) as Record<string, unknown> };
      }),
    );
}
const scoreUpdates = () => updatedRows("v(id, velocity, viral, metrics)", ["id", "velocityScore", "viralScore", "rawMetrics"]);
const baselineUpdates = () => updatedRows("v(id, viral, metrics)", ["id", "viralScore", "rawMetrics"]);
const exampleUpdates = () =>
  updatedRows("v(id, content, country, views, likes, replies, metrics)", ["id", "content", "country", "views", "likes", "replies", "rawMetrics"]);

function createdRow(): Record<string, unknown> {
  return db.viralExample.createManyAndReturn.mock.calls[0][0].data[0];
}

function storeExample(rawMetrics: string) {
  db.viralExample.findMany.mockResolvedValue([{ id: "ex1", sourceKey: "vid1", rawMetrics }]);
}

// vid1 -> ex1
async function createExamples({ data }: { data: Array<{ sourceKey: string }> }) {
  return data.map(({ sourceKey }) => ({ id: sourceKey.replace("vid", "ex"), sourceKey }));
}

beforeEach(async () => {
  vi.resetAllMocks();
  const actual = await vi.importActual<typeof import("./shorts-harvester")>("./shorts-harvester");
  vi.mocked(harvestShorts).mockImplementation(actual.harvestShorts);
  vi.mocked(createYoutubeClient).mockReturnValue({ listVideos: vi.fn().mockResolvedValue([]), quotaUsed: 0 } as never);
  vi.unstubAllEnvs();
  db.viralExample.createManyAndReturn.mockImplementation(createExamples);
  db.viralExample.findMany.mockResolvedValue([]);
  db.viralExample.deleteMany.mockResolvedValue({ count: 0 });
  db.viralExampleSnapshot.findMany.mockResolvedValue([]);
});

describe("saveCandidates", () => {
  const baseline = { baselineStatus: "measured", channelMedianViews: 250, baselineSampleSize: 12, baselineComputedAt: "2026-10-21T00:00:00.000Z" };

  it("carries the stored baseline through a re-save (regression: merge used to drop it)", async () => {
    storeExample(JSON.stringify({ firstSeenAt: "old", ...baseline }));
    await saveCandidates("b1", [candidate], NOW);
    expect(exampleUpdates()[0].rawMetrics).toMatchObject(baseline);
  });

  it("rewrites outlierRatio and viralScore from the snapshot views", async () => {
    storeExample(JSON.stringify(baseline));
    await saveCandidates("b1", [candidate], NOW);
    expect(scoreUpdates()[0]).toMatchObject({ viralScore: 400, rawMetrics: { outlierRatio: 4 } });
  });

  it("writes viralScore 0 and outlierRatio null when there is no baseline", async () => {
    storeExample("not json");
    await saveCandidates("b1", [candidate], NOW);
    expect(scoreUpdates()[0]).toMatchObject({ viralScore: 0, rawMetrics: { outlierRatio: null } });
  });

  it("creates the example with firstSeenAt and one snapshot on first save", async () => {
    await saveCandidates("b1", [candidate], NOW);
    expect(db.viralExample.findMany).toHaveBeenCalledWith({
      where: { brandId: "b1", source: SHORTS_SOURCE, sourceKey: { in: ["vid1"] } },
      select: { id: true, sourceKey: true, rawMetrics: true },
    });
    const create = createdRow();
    expect(create).toMatchObject({
      brandId: "b1",
      source: "youtube_shorts",
      sourceKey: "vid1",
      authorUsername: "채널",
      permalink: "https://www.youtube.com/shorts/vid1",
      content: `제목\n${"d".repeat(300)}`,
      country: "KR",
      viralScore: 0,
      velocityScore: 0,
      discoveredAt: NOW,
      views: 1000,
      replies: 2,
    });
    expect(JSON.parse(create.rawMetrics as string)).toMatchObject({
      channelId: "ch1",
      firstSeenAt: NOW.toISOString(),
      searchKeyword: "ai",
      searchRank: 3,
      keywordHits: 2,
    });
    expect(db.viralExampleSnapshot.createMany).toHaveBeenCalledWith({
      data: [{ exampleId: "ex1", capturedAt: NOW, views: 1000, likes: 10, comments: 2 }],
      skipDuplicates: true,
    });
  });

  it("never splits an emoji when truncating the description to 300 characters", async () => {
    const description = `${"d".repeat(299)}🔮${"x".repeat(10)}`;
    await saveCandidates("b1", [{ ...candidate, description }], NOW);
    const content = createdRow().content as string;
    expect(content).toBe(`제목\n${"d".repeat(299)}🔮`);
    expect(content.isWellFormed()).toBe(true);
  });

  it("keeps firstSeenAt and discoveredAt on the second save", async () => {
    storeExample(JSON.stringify({ firstSeenAt: "old", timesSeen: 1 }));
    await saveCandidates("b1", [candidate], NOW);
    expect(db.viralExample.createManyAndReturn).not.toHaveBeenCalled();
    expect(exampleUpdates()).toEqual([
      {
        id: "ex1",
        content: `제목\n${"d".repeat(300)}`,
        country: "KR",
        views: 1000,
        likes: 10,
        replies: 2,
        rawMetrics: expect.objectContaining({ firstSeenAt: "old", timesSeen: 2 }),
      },
    ]);
  });

  // 2026-12-24: 74 videos at two sequential queries each took 292s of the 300s limit.
  it("saves a mixed batch of new and stored videos with one read, one update and one insert", async () => {
    storeExample("{}");
    const candidates = Array.from({ length: 50 }, (_, i) => ({ ...candidate, videoId: `vid${i + 1}` }));
    expect(await saveCandidates("b1", candidates, NOW)).toEqual({ saved: 50, errors: [] });
    expect(db.viralExample.findMany).toHaveBeenCalledTimes(1);
    expect(db.viralExample.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(exampleUpdates().map((u) => u.id)).toEqual(["ex1"]);
    expect(scoreUpdates().map((u) => u.id)).toEqual(candidates.map((_, i) => `ex${i + 1}`));
    expect(db.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it("skips snapshot already captured this hour", async () => {
    db.viralExampleSnapshot.findMany.mockResolvedValue([{ exampleId: "ex1", capturedAt: new Date("2026-10-22T10:00:00.000Z"), views: 900 }]);
    expect(await saveCandidates("b1", [candidate], NOW)).toEqual({ saved: 1, errors: [] });
    expect(db.viralExampleSnapshot.createMany).not.toHaveBeenCalled();
    expect(scoreUpdates()).toHaveLength(1);
  });

  it("writes velocityScore and rawMetrics.velocityWindowHours after snapshot", async () => {
    storeExample(JSON.stringify({ firstSeenAt: "x", llmAnalyzedAt: "y" }));
    db.viralExampleSnapshot.findMany.mockResolvedValue([{ exampleId: "ex1", capturedAt: new Date(NOW.getTime() - 2 * HOUR), views: 400 }]);
    await saveCandidates("b1", [candidate], NOW);
    expect(db.viralExampleSnapshot.findMany).toHaveBeenCalledWith({
      where: { exampleId: { in: ["ex1"] }, capturedAt: { gte: new Date(NOW.getTime() - 6 * HOUR) } },
      select: { exampleId: true, capturedAt: true, views: true },
    });
    expect(scoreUpdates()).toEqual([
      expect.objectContaining({
        id: "ex1",
        velocityScore: 300,
        rawMetrics: expect.objectContaining({ velocityWindowHours: 2, firstSeenAt: "x", llmAnalyzedAt: "y" }),
      }),
    ]);
  });
});

describe("discoverShorts", () => {
  it("returns the auth error without touching prisma when YOUTUBE_API_KEY is unset", async () => {
    vi.stubEnv("YOUTUBE_API_KEY", "");
    db.brand.findUnique.mockResolvedValue({ id: "b1", brandConfig: "{}" });
    const result = await discoverShorts("b1", NOW);
    expect(result).toMatchObject({ discovered: 0, saved: 0, quotaUsed: 0 });
    expect(result.errors[0]).toMatchObject({ adapter: "youtube_shorts", source: "auth" });
    expect(db.viralExample.createManyAndReturn).not.toHaveBeenCalled();
    expect(db.viralExampleSnapshot.createMany).not.toHaveBeenCalled();
  });

  it("runs the baseline pass with the same client and adds its quota", async () => {
    vi.stubEnv("YOUTUBE_API_KEY", "key");
    db.brand.findUnique.mockResolvedValue({ id: "b1", brandConfig: "{}" });
    db.viralExample.findMany.mockResolvedValue([{ id: "e1", views: 1, rawMetrics: JSON.stringify({ channelId: "c1" }) }]);
    const client = { listVideos: vi.fn(), recentUploads: vi.fn(), quotaUsed: 3, listChannels: vi.fn() };
    client.listChannels.mockImplementation(async () => {
      client.quotaUsed += 1;
      return [];
    });
    vi.mocked(createYoutubeClient).mockReturnValue(client as never);
    vi.mocked(harvestShorts).mockResolvedValue({ candidates: [], errors: [], quotaUsed: 3 });
    const result = await discoverShorts("b1", NOW);
    expect(vi.mocked(harvestShorts).mock.calls[0][0].client).toBe(client);
    expect(result.quotaUsed).toBe(4);
    expect(result.errors).toEqual([expect.objectContaining({ source: "baseline:c1" })]);
  });
});

function row(id: string, sourceKey: string, rawMetrics = "{}") {
  return { id, sourceKey, publishedAt: new Date(NOW.getTime() - HOUR), rawMetrics };
}

function video(id: string): YoutubeVideo {
  return { id, views: 10, likes: 1, comments: 0 } as YoutubeVideo;
}

function stubClient(listVideos: Fn) {
  vi.stubEnv("YOUTUBE_API_KEY", "key");
  vi.mocked(createYoutubeClient).mockReturnValue({ listVideos, quotaUsed: 5 } as never);
}

describe("snapshotShorts error isolation and grouping", () => {
  it("records a chunk error and still snapshots the next chunk", async () => {
    db.viralExample.findMany.mockResolvedValue(Array.from({ length: 51 }, (_, i) => row(`e${i}`, `v${i}`)));
    const listVideos = vi.fn().mockRejectedValueOnce(new Error("503")).mockResolvedValueOnce([video("v50")]);
    stubClient(listVideos);
    const result = await snapshotShorts(NOW);
    expect(result.errors).toEqual([{ adapter: "youtube_shorts", source: "snapshot", message: "503" }]);
    expect(result.snapshots).toBe(1);
    expect(db.viralExampleSnapshot.createMany).toHaveBeenCalledTimes(1);
    expect(scoreUpdates().map((u) => u.id)).toEqual(["e50"]);
  });

  it("records a database error and still snapshots the next chunk", async () => {
    db.viralExample.findMany.mockResolvedValue(Array.from({ length: 51 }, (_, i) => row(`e${i}`, `v${i}`)));
    db.viralExampleSnapshot.createMany.mockRejectedValueOnce(new Error("db down"));
    stubClient(vi.fn(async (ids: string[]) => ids.map(video)));
    const result = await snapshotShorts(NOW);
    expect(result.snapshots).toBe(1);
    expect(result.errors).toEqual([{ adapter: "youtube_shorts", source: "snapshot", message: "db down" }]);
  });

  // 2026-12-24: 71 videos at five sequential queries each ran past the 300s limit on every hourly run.
  it("uses three queries for a whole chunk instead of several per video", async () => {
    db.viralExample.findMany.mockResolvedValue(Array.from({ length: 50 }, (_, i) => row(`e${i}`, `v${i}`)));
    stubClient(vi.fn(async (ids: string[]) => ids.map(video)));
    expect((await snapshotShorts(NOW)).snapshots).toBe(50);
    expect(db.viralExampleSnapshot.findMany).toHaveBeenCalledTimes(1);
    expect(db.viralExampleSnapshot.createMany).toHaveBeenCalledTimes(1);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(scoreUpdates()).toHaveLength(50);
  });

  it("snapshots every row sharing a sourceKey and requests the id once", async () => {
    db.viralExample.findMany.mockResolvedValue([row("e1", "same"), row("e2", "same")]);
    const listVideos = vi.fn().mockResolvedValue([video("same")]);
    stubClient(listVideos);
    const result = await snapshotShorts(NOW);
    expect(listVideos).toHaveBeenCalledWith(["same"]);
    expect(scoreUpdates().map((u) => u.id)).toEqual(["e1", "e2"]);
    expect(result.snapshots).toBe(2);
  });

  it("chunks 51 rows into two listVideos calls (50 + 1)", async () => {
    db.viralExample.findMany.mockResolvedValue(Array.from({ length: 51 }, (_, i) => row(`e${i}`, `v${i}`)));
    const listVideos = vi.fn().mockResolvedValue([]);
    stubClient(listVideos);
    await snapshotShorts(NOW);
    expect(listVideos).toHaveBeenCalledTimes(2);
    expect(listVideos.mock.calls[0][0]).toHaveLength(50);
    expect(listVideos.mock.calls[1][0]).toHaveLength(1);
  });

  it("silently skips videos missing from the response", async () => {
    db.viralExample.findMany.mockResolvedValue([row("e1", "gone")]);
    stubClient(vi.fn().mockResolvedValue([]));
    const result = await snapshotShorts(NOW);
    expect(result).toMatchObject({ snapshots: 0, errors: [] });
  });
});

describe("discoverShorts save isolation", () => {
  it("keeps saving after one candidate fails and reports it", async () => {
    db.brand.findUnique.mockResolvedValue({ id: "b1", brandConfig: "{}" });
    vi.mocked(harvestShorts).mockResolvedValue({
      candidates: [candidate, { ...candidate, videoId: "vid2" }],
      errors: [],
      quotaUsed: 100,
    });
    db.viralExample.createManyAndReturn.mockImplementation(async (args: { data: Array<{ sourceKey: string }> }) => {
      if (args.data.some((d) => d.sourceKey === "vid1")) throw new Error("save failed");
      return createExamples(args);
    });
    const result = await discoverShorts("b1", NOW);
    expect(result).toMatchObject({ discovered: 2, saved: 1, quotaUsed: 100 });
    expect(result.errors).toEqual([{ adapter: "youtube_shorts", source: "save:vid1", message: "save failed" }]);
  });
});

describe("snapshotShorts", () => {
  it("refreshes the ratio on hourly snapshots without extra API calls", async () => {
    const baseline = { baselineStatus: "measured", channelMedianViews: 5, baselineSampleSize: 6, baselineComputedAt: "x" };
    db.viralExample.findMany.mockResolvedValue([row("e1", "v1", JSON.stringify(baseline))]);
    const listVideos = vi.fn().mockResolvedValue([video("v1")]);
    stubClient(listVideos);
    await snapshotShorts(NOW);
    expect(listVideos).toHaveBeenCalledTimes(1);
    expect(scoreUpdates()[0].viralScore).toBe(200);
  });

  it("only reads youtube_shorts examples published within 72h", async () => {
    vi.stubEnv("YOUTUBE_API_KEY", "key");
    await snapshotShorts(NOW);
    expect(db.viralExample.findMany).toHaveBeenCalledWith({
      where: { source: "youtube_shorts", publishedAt: { gte: new Date(NOW.getTime() - 72 * HOUR) } },
      select: { id: true, sourceKey: true, publishedAt: true, rawMetrics: true },
    });
  });

  it("returns the auth error when YOUTUBE_API_KEY is unset", async () => {
    vi.stubEnv("YOUTUBE_API_KEY", "");
    const result = await snapshotShorts(NOW);
    expect(result).toMatchObject({ snapshots: 0, quotaUsed: 0 });
    expect(result.errors[0].source).toBe("auth");
    expect(db.viralExample.findMany).not.toHaveBeenCalled();
  });
});

describe("cleanupShorts", () => {
  it("deletes youtube_shorts examples older than 7 days only", async () => {
    db.viralExample.deleteMany.mockResolvedValue({ count: 4 });
    const result = await cleanupShorts(NOW);
    expect(db.viralExample.deleteMany).toHaveBeenCalledWith({
      where: { source: "youtube_shorts", publishedAt: { lt: new Date(NOW.getTime() - 7 * 24 * HOUR) } },
    });
    expect(result).toEqual({ deleted: 4 });
  });
});

function stored(id: string, channelId: string, extra: Record<string, unknown> = {}) {
  const meta = { channelId, velocityWindowHours: 2, llmAnalyzedAt: "y", firstSeenAt: "f", ...extra };
  return { id, views: 1000, rawMetrics: JSON.stringify(meta) };
}

function upload(id: string, daysAgo: number, views: number): YoutubeVideo {
  return { id, views, durationSec: 30, publishedAt: new Date(NOW.getTime() - daysAgo * 24 * HOUR) } as YoutubeVideo;
}

function clientWith(opts: { uploads?: string[]; videos?: YoutubeVideo[]; missing?: string[] }) {
  return {
    listChannels: vi.fn(async (ids: string[]) =>
      ids.filter((id) => !opts.missing?.includes(id)).map((id) => ({ id, title: "", country: "KR", uploadsPlaylistId: `UU${id}` })),
    ),
    recentUploads: vi.fn().mockResolvedValue(opts.uploads ?? []),
    listVideos: vi.fn().mockResolvedValue(opts.videos ?? []),
    quotaUsed: 0,
  };
}

function eligible(count: number) {
  const ids = Array.from({ length: count }, (_, i) => `u${i + 1}`);
  return { uploads: ids, videos: ids.map((id, i) => upload(id, i + 4, 250)) };
}

function updatedMetrics(index: number): Record<string, unknown> {
  return baselineUpdates()[index].rawMetrics;
}

describe("updateChannelBaselines", () => {
  const run = (client: ReturnType<typeof clientWith>) =>
    updateChannelBaselines({ brandId: "b1", client: client as never, now: NOW, maxDurationSec: 180 });

  it("measures each channel once and writes the baseline, ratio and score to every row", async () => {
    db.viralExample.findMany.mockResolvedValue([stored("e1", "c1"), stored("e2", "c1")]);
    const client = clientWith(eligible(5));
    const result = await run(client);
    expect(result.errors).toEqual([]);
    expect(client.recentUploads).toHaveBeenCalledTimes(1);
    expect(client.recentUploads).toHaveBeenCalledWith("UUc1", 50);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(baselineUpdates().map((u) => u.id)).toEqual(["e1", "e2"]);
    expect(baselineUpdates()[0].viralScore).toBe(400);
    expect(updatedMetrics(0)).toMatchObject({
      baselineStatus: "measured",
      channelMedianViews: 250,
      baselineSampleSize: 5,
      baselineComputedAt: NOW.toISOString(),
      outlierRatio: 4,
      velocityWindowHours: 2,
      llmAnalyzedAt: "y",
      firstSeenAt: "f",
    });
  });

  it("reads only this brand's shorts rows inside the 48h feed window", async () => {
    db.viralExample.findMany.mockResolvedValue([]);
    await run(clientWith({}));
    expect(db.viralExample.findMany).toHaveBeenCalledWith({
      where: { brandId: "b1", source: "youtube_shorts", publishedAt: { gte: new Date(NOW.getTime() - 48 * HOUR) } },
      select: { id: true, rawMetrics: true, views: true },
    });
  });

  it("reuses a fresh baseline from a sibling row without calling the API", async () => {
    const fresh = {
      baselineStatus: "measured",
      channelMedianViews: 500,
      baselineSampleSize: 12,
      baselineComputedAt: new Date(NOW.getTime() - 6 * HOUR).toISOString(),
    };
    db.viralExample.findMany.mockResolvedValue([stored("e1", "c1", fresh), stored("e2", "c1")]);
    const client = clientWith({});
    await run(client);
    expect(client.listChannels).not.toHaveBeenCalled();
    expect(baselineUpdates()).toEqual([expect.objectContaining({ id: "e2", viralScore: 200 })]);
  });

  it("stores insufficient when fewer than 5 eligible uploads", async () => {
    db.viralExample.findMany.mockResolvedValue([stored("e1", "c1")]);
    const result = await run(clientWith(eligible(4)));
    expect(result.errors).toEqual([]);
    expect(updatedMetrics(0)).toMatchObject({
      baselineStatus: "insufficient",
      channelMedianViews: null,
      baselineSampleSize: 4,
      baselineComputedAt: NOW.toISOString(),
      outlierRatio: null,
    });
    expect(baselineUpdates()[0].viralScore).toBe(0);
  });

  it("ignores rows with broken rawMetrics or no channelId", async () => {
    db.viralExample.findMany.mockResolvedValue([
      { id: "bad", views: 1, rawMetrics: "{" },
      { id: "nochan", views: 1, rawMetrics: "{}" },
    ]);
    const result = await run(clientWith({}));
    expect(result.errors).toEqual([]);
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it("marks a channel without an uploads playlist as skipped and continues", async () => {
    db.viralExample.findMany.mockResolvedValue([stored("e1", "c1"), stored("e2", "c2")]);
    const result = await run(clientWith({ ...eligible(5), missing: ["c1"] }));
    expect(result.errors).toEqual([{ adapter: "youtube_shorts", source: "baseline:c1", message: "uploads playlist not found" }]);
    expect(updatedMetrics(0)).toMatchObject({ baselineStatus: "skipped", channelMedianViews: null, baselineSampleSize: 0, baselineComputedAt: null, outlierRatio: null });
    expect(baselineUpdates()[0].viralScore).toBe(0);
    expect(updatedMetrics(1)).toMatchObject({ baselineStatus: "measured", channelMedianViews: 250 });
  });

  it("on quota error marks the remaining channels skipped and reports once", async () => {
    db.viralExample.findMany.mockResolvedValue([stored("e1", "c1"), stored("e2", "c2")]);
    const client = clientWith({});
    client.recentUploads.mockRejectedValue(new YoutubeQuotaError());
    const result = await run(client);
    expect(result.errors).toEqual([{ adapter: "youtube_shorts", source: "baseline", message: "youtube quota exceeded" }]);
    expect(client.recentUploads).toHaveBeenCalledTimes(1);
    expect(updatedMetrics(0)).toMatchObject({ baselineStatus: "skipped" });
    expect(updatedMetrics(1)).toMatchObject({ baselineStatus: "skipped" });
  });

  it("never throws: a findMany failure becomes one baseline error", async () => {
    db.viralExample.findMany.mockRejectedValue(new Error("db down"));
    await expect(run(clientWith({}))).resolves.toEqual({
      errors: [{ adapter: "youtube_shorts", source: "baseline", message: "db down" }],
    });
  });

  it("skips the update when the row already holds the target baseline", async () => {
    const same = { baselineStatus: "skipped", channelMedianViews: null, baselineSampleSize: 0, baselineComputedAt: null };
    db.viralExample.findMany.mockResolvedValue([stored("e1", "c1", same)]);
    const client = clientWith({ missing: ["c1"] });
    await run(client);
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });
});
