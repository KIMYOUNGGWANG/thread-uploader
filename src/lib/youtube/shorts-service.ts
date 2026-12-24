import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { parseBrandConfig } from "@/types/brand";
import type { ViralSourceError } from "@/types/viral";
import { mergeStoredRawMetrics } from "@/lib/viral-analysis";
import { harvestShorts, type ShortsCandidate } from "./shorts-harvester";
import {
  BASELINE_KEYS,
  BASELINE_UPLOADS,
  computeChannelBaseline,
  computeOutlier,
  planBaselineWork,
  readStoredBaseline,
  type StoredBaseline,
} from "./shorts-baseline";
import { calculateShortsVelocity } from "./shorts-velocity";
import { createYoutubeClient, YoutubeQuotaError, type YoutubeClient } from "./youtube-api";

export const SHORTS_SOURCE = "youtube_shorts";

const HOUR_MS = 60 * 60 * 1000;
const VELOCITY_WINDOW_MS = 6 * HOUR_MS;
const SNAPSHOT_WINDOW_MS = 72 * HOUR_MS;
const CLEANUP_AGE_MS = 7 * 24 * HOUR_MS;
const ID_CHUNK = 50;
const FEED_WINDOW_MS = 48 * HOUR_MS;
const AUTH_ERROR: ViralSourceError = { adapter: SHORTS_SOURCE, source: "auth", message: "YOUTUBE_API_KEY is not set" };

type Stats = { views: number; likes: number | null; comments: number | null };

function getClient(): YoutubeClient | null {
  const key = process.env.YOUTUBE_API_KEY;
  return key ? createYoutubeClient(key) : null;
}

function parseRecord(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

type SnapshotInput = { exampleId: string; publishedAt: Date; rawMetrics: string; stats: Stats };
type SnapshotPoint = { capturedAt: Date; views: number };

async function loadRecentSnapshots(exampleIds: string[], now: Date): Promise<Map<string, SnapshotPoint[]>> {
  const rows = await prisma.viralExampleSnapshot.findMany({
    where: { exampleId: { in: exampleIds }, capturedAt: { gte: new Date(now.getTime() - VELOCITY_WINDOW_MS) } },
    select: { exampleId: true, capturedAt: true, views: true },
  });
  const byExample = new Map<string, SnapshotPoint[]>();
  for (const row of rows) byExample.set(row.exampleId, [...(byExample.get(row.exampleId) ?? []), row]);
  return byExample;
}

function scoreValues({ exampleId, publishedAt, rawMetrics, stats }: SnapshotInput, snapshots: SnapshotPoint[], now: Date) {
  const { velocity, windowHours } = calculateShortsVelocity({ snapshots, publishedAt, now });
  const record = parseRecord(rawMetrics);
  const median = readStoredBaseline(record)?.channelMedianViews ?? null;
  const { outlierRatio, viralScore } = computeOutlier(stats.views, median);
  const nextMetrics = JSON.stringify({ ...record, velocityWindowHours: windowHours, outlierRatio });
  return Prisma.sql`(${exampleId}::text, ${velocity}::integer, ${viralScore}::integer, ${nextMetrics}::text)`;
}

// Three queries per batch, not five per video: functions run in iad1 and the database is in Sydney with
// connection_limit=1, so ~70 videos took over 300s and nearly every hourly run timed out (2026-12-04..24).
async function recordSnapshots(inputs: SnapshotInput[], now: Date): Promise<void> {
  if (inputs.length === 0) return;
  const recent = await loadRecentSnapshots(inputs.map((input) => input.exampleId), now);
  const hourStart = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const due = inputs.filter(({ exampleId }) => !recent.get(exampleId)?.some((s) => s.capturedAt.getTime() >= hourStart));
  if (due.length > 0) {
    await prisma.viralExampleSnapshot.createMany({
      data: due.map(({ exampleId, stats: { views, likes, comments } }) => ({ exampleId, capturedAt: now, views, likes, comments })),
      skipDuplicates: true,
    });
    for (const { exampleId, stats } of due) {
      recent.set(exampleId, [...(recent.get(exampleId) ?? []), { capturedAt: now, views: stats.views }]);
    }
  }
  const values = inputs.map((input) => scoreValues(input, recent.get(input.exampleId) ?? [], now));
  await prisma.$executeRaw`
    UPDATE "ViralExample" AS e
    SET "velocityScore" = v.velocity, "viralScore" = v.viral, "rawMetrics" = v.metrics
    FROM (VALUES ${Prisma.join(values)}) AS v(id, velocity, viral, metrics)
    WHERE e.id = v.id
  `;
}

function buildRawMetrics(existingRaw: string | null, c: ShortsCandidate, now: Date): string {
  const previous = parseRecord(existingRaw);
  const firstSeenAt = previous.firstSeenAt ?? now.toISOString();
  // mergeStoredRawMetrics replaces keys with incoming values, so carry the stored baseline in explicitly.
  const baseline = Object.fromEntries(BASELINE_KEYS.filter((k) => k in previous).map((k) => [k, previous[k]]));
  const incoming = {
    ...baseline,
    channelId: c.channelId,
    durationSec: c.durationSec,
    thumbnailUrl: c.thumbnailUrl,
    firstSeenAt,
    searchKeyword: c.searchKeyword,
    searchRank: c.searchRank,
    keywordHits: c.keywordHits,
  };
  return JSON.stringify(mergeStoredRawMetrics(existingRaw, incoming).merged);
}

function createData(brandId: string, c: ShortsCandidate, now: Date) {
  return {
    brandId,
    source: SHORTS_SOURCE,
    sourceKey: c.videoId,
    authorUsername: c.channelTitle,
    permalink: `https://www.youtube.com/shorts/${c.videoId}`,
    publishedAt: c.publishedAt,
    viralScore: 0,
    velocityScore: 0,
    discoveredAt: now,
  };
}

function sharedData(c: ShortsCandidate, rawMetrics: string) {
  // Slice by code point: a UTF-16 slice can split an emoji, and a lone surrogate makes the write fail.
  const content = `${c.title}\n${Array.from(c.description).slice(0, 300).join("")}`;
  return { views: c.views, likes: c.likes, replies: c.comments, content, country: c.country, rawMetrics };
}

async function updateExamples(rows: Array<{ id: string; data: ReturnType<typeof sharedData> }>): Promise<void> {
  const values = rows.map(({ id, data: d }) =>
    Prisma.sql`(${id}::text, ${d.content}::text, ${d.country}::text, ${d.views}::integer, ${d.likes}::integer, ${d.replies}::integer, ${d.rawMetrics}::text)`,
  );
  await prisma.$executeRaw`
    UPDATE "ViralExample" AS e
    SET content = v.content, country = v.country, views = v.views, likes = v.likes, replies = v.replies, "rawMetrics" = v.metrics
    FROM (VALUES ${Prisma.join(values)}) AS v(id, content, country, views, likes, replies, metrics)
    WHERE e.id = v.id
  `;
}

// Batched like recordSnapshots: two queries per video left discover at 292s of its 300s limit (74 videos, 2026-12-24).
async function upsertCandidates(brandId: string, candidates: ShortsCandidate[], now: Date): Promise<SnapshotInput[]> {
  const existing = await prisma.viralExample.findMany({
    where: { brandId, source: SHORTS_SOURCE, sourceKey: { in: candidates.map((c) => c.videoId) } },
    select: { id: true, sourceKey: true, rawMetrics: true },
  });
  const stored = new Map(existing.map((row) => [row.sourceKey, row]));
  const ids = new Map(existing.map((row) => [row.sourceKey, row.id]));
  const rows = candidates.map((c) => ({ c, data: sharedData(c, buildRawMetrics(stored.get(c.videoId)?.rawMetrics ?? null, c, now)) }));

  const updates = rows.flatMap(({ c, data }) => {
    const id = ids.get(c.videoId);
    return id ? [{ id, data }] : [];
  });
  if (updates.length > 0) await updateExamples(updates);

  const creates = rows.filter(({ c }) => !ids.has(c.videoId));
  if (creates.length > 0) {
    const created = await prisma.viralExample.createManyAndReturn({
      data: creates.map(({ c, data }) => ({ ...data, ...createData(brandId, c, now) })),
      select: { id: true, sourceKey: true },
      skipDuplicates: true,
    });
    for (const { id, sourceKey } of created) ids.set(sourceKey, id);
  }

  return rows.flatMap(({ c, data: { rawMetrics } }) => {
    const exampleId = ids.get(c.videoId);
    const stats = { views: c.views, likes: c.likes, comments: c.comments };
    return exampleId ? [{ exampleId, publishedAt: c.publishedAt, rawMetrics, stats }] : [];
  });
}

export async function discoverShorts(brandId: string, now: Date = new Date()) {
  const brand = await prisma.brand.findUnique({ where: { id: brandId } });
  if (!brand) throw new Error(`brand not found: ${brandId}`);
  const config = parseBrandConfig(brand.brandConfig);
  const client = getClient();
  const harvest = await harvestShorts({
    client,
    config: config.viralDiscovery.youtube,
    fallbackKeywords: config.topics,
    now,
  });
  const { saved, errors: saveErrors } = await saveCandidates(brandId, harvest.candidates, now);
  const pass = await baselinePass({ brandId, client, now, maxDurationSec: config.viralDiscovery.youtube.maxDurationSec });
  return {
    discovered: harvest.candidates.length,
    saved,
    quotaUsed: harvest.quotaUsed + pass.quotaUsed,
    errors: [...harvest.errors, ...saveErrors, ...pass.errors],
  };
}

type BaselineInput = { brandId: string; client: YoutubeClient; now: Date; maxDurationSec: number };

async function baselinePass({ client, ...rest }: Omit<BaselineInput, "client"> & { client: YoutubeClient | null }) {
  if (!client) return { errors: [], quotaUsed: 0 };
  const before = client.quotaUsed;
  const { errors } = await updateChannelBaselines({ ...rest, client });
  return { errors, quotaUsed: client.quotaUsed - before };
}

export async function saveCandidates(brandId: string, candidates: ShortsCandidate[], now: Date) {
  const errors: ViralSourceError[] = [];
  const saved: SnapshotInput[] = [];
  for (let i = 0; i < candidates.length; i += ID_CHUNK) {
    const batch = candidates.slice(i, i + ID_CHUNK);
    try {
      saved.push(...(await upsertCandidates(brandId, batch, now)));
    } catch {
      // One bad row fails the whole statement: retry one by one so the others are saved and the bad one is reported.
      for (const candidate of batch) {
        try {
          saved.push(...(await upsertCandidates(brandId, [candidate], now)));
        } catch (error) {
          errors.push(toSourceError(`save:${candidate.videoId}`, error));
        }
      }
    }
  }
  try {
    await recordSnapshots(saved, now);
  } catch (error) {
    errors.push(toSourceError("snapshot", error));
  }
  return { saved: saved.length, errors };
}

type SnapshotExample = { id: string; sourceKey: string; publishedAt: Date; rawMetrics: string };

function toSourceError(source: string, error: unknown): ViralSourceError {
  return { adapter: SHORTS_SOURCE, source, message: error instanceof Error ? error.message : "unknown error" };
}

// The same video can exist once per brand, so one sourceKey maps to several rows.
function groupByKey(examples: SnapshotExample[]): Map<string, SnapshotExample[]> {
  const groups = new Map<string, SnapshotExample[]>();
  for (const example of examples) groups.set(example.sourceKey, [...(groups.get(example.sourceKey) ?? []), example]);
  return groups;
}

async function snapshotChunk(
  client: YoutubeClient,
  keys: string[],
  groups: Map<string, SnapshotExample[]>,
  now: Date,
  errors: ViralSourceError[]
): Promise<number> {
  try {
    const videos = await client.listVideos(keys);
    const inputs = videos.flatMap((video) =>
      (groups.get(video.id) ?? []).map(({ id, publishedAt, rawMetrics }) => ({ exampleId: id, publishedAt, rawMetrics, stats: video })),
    );
    await recordSnapshots(inputs, now);
    return inputs.length;
  } catch (error) {
    if (error instanceof YoutubeQuotaError) throw error;
    errors.push(toSourceError("snapshot", error));
    return 0;
  }
}

export async function snapshotShorts(now: Date = new Date()) {
  const client = getClient();
  if (!client) return { snapshots: 0, quotaUsed: 0, errors: [AUTH_ERROR] };
  const rows = await prisma.viralExample.findMany({
    where: { source: SHORTS_SOURCE, publishedAt: { gte: new Date(now.getTime() - SNAPSHOT_WINDOW_MS) } },
    select: { id: true, sourceKey: true, publishedAt: true, rawMetrics: true },
  });
  const examples = rows.flatMap((r) => (r.publishedAt ? [{ ...r, publishedAt: r.publishedAt }] : []));
  const errors: ViralSourceError[] = [];
  const groups = groupByKey(examples);
  const keys = [...groups.keys()];
  let snapshots = 0;
  try {
    for (let i = 0; i < keys.length; i += ID_CHUNK) {
      snapshots += await snapshotChunk(client, keys.slice(i, i + ID_CHUNK), groups, now, errors);
    }
  } catch (error) {
    if (!(error instanceof YoutubeQuotaError)) throw error;
    errors.push({ adapter: SHORTS_SOURCE, source: "quota", message: error.message });
  }
  return { snapshots, quotaUsed: client.quotaUsed, errors };
}

export async function cleanupShorts(now: Date = new Date()): Promise<{ deleted: number }> {
  const { count } = await prisma.viralExample.deleteMany({
    where: { source: SHORTS_SOURCE, publishedAt: { lt: new Date(now.getTime() - CLEANUP_AGE_MS) } },
  });
  return { deleted: count };
}

type BaselineRow = { id: string; views: number | null; record: Record<string, unknown> };
type Targets = { targets: Map<string, StoredBaseline>; errors: ViralSourceError[] };

const SKIPPED: StoredBaseline = { baselineStatus: "skipped", channelMedianViews: null, baselineSampleSize: 0, baselineComputedAt: null };

async function loadBaselineRows(brandId: string, now: Date): Promise<Map<string, BaselineRow[]>> {
  const rows = await prisma.viralExample.findMany({
    where: { brandId, source: SHORTS_SOURCE, publishedAt: { gte: new Date(now.getTime() - FEED_WINDOW_MS) } },
    select: { id: true, rawMetrics: true, views: true },
  });
  const byChannel = new Map<string, BaselineRow[]>();
  for (const { id, views, rawMetrics } of rows) {
    const record = parseRecord(rawMetrics);
    if (typeof record.channelId !== "string" || !record.channelId) continue;
    byChannel.set(record.channelId, [...(byChannel.get(record.channelId) ?? []), { id, views, record }]);
  }
  return byChannel;
}

async function fetchBaseline(client: YoutubeClient, playlistId: string, input: BaselineInput): Promise<StoredBaseline> {
  const ids = await client.recentUploads(playlistId, BASELINE_UPLOADS);
  const videos = ids.length > 0 ? await client.listVideos(ids) : [];
  const { medianViews, sampleSize } = computeChannelBaseline(videos, input);
  return {
    baselineStatus: medianViews === null ? "insufficient" : "measured",
    channelMedianViews: medianViews,
    baselineSampleSize: sampleSize,
    baselineComputedAt: input.now.toISOString(),
  };
}

// A quota error escapes on purpose: the caller stops the whole pass. Any other failure only skips this channel.
async function measureChannel(playlistId: string | undefined, channelId: string, input: BaselineInput, state: Targets) {
  try {
    if (!playlistId) throw new Error("uploads playlist not found");
    state.targets.set(channelId, await fetchBaseline(input.client, playlistId, input));
  } catch (error) {
    if (error instanceof YoutubeQuotaError) throw error;
    state.targets.set(channelId, SKIPPED);
    state.errors.push(toSourceError(`baseline:${channelId}`, error));
  }
}

async function measureGroup(ids: string[], input: BaselineInput, state: Targets): Promise<void> {
  let playlists: Map<string, string>;
  try {
    playlists = new Map((await input.client.listChannels(ids)).map((c) => [c.id, c.uploadsPlaylistId]));
  } catch (error) {
    if (error instanceof YoutubeQuotaError) throw error;
    for (const id of ids) {
      state.targets.set(id, SKIPPED);
      state.errors.push(toSourceError(`baseline:${id}`, error));
    }
    return;
  }
  for (const id of ids) await measureChannel(playlists.get(id), id, input, state);
}

async function measureChannels(ids: string[], input: BaselineInput, state: Targets): Promise<void> {
  try {
    for (let i = 0; i < ids.length; i += ID_CHUNK) await measureGroup(ids.slice(i, i + ID_CHUNK), input, state);
  } catch (error) {
    if (!(error instanceof YoutubeQuotaError)) throw error;
    state.errors.push(toSourceError("baseline", error));
  }
  for (const id of ids) if (!state.targets.has(id)) state.targets.set(id, SKIPPED);
}

async function resolveTargets(byChannel: Map<string, BaselineRow[]>, input: BaselineInput, errors: ViralSourceError[]) {
  const channels = [...byChannel].map(([channelId, rows]) => ({
    channelId,
    baselines: rows.map((r) => readStoredBaseline(r.record)),
  }));
  const plan = planBaselineWork(channels, input.now);
  const state: Targets = { targets: new Map(plan.reuse), errors };
  for (const id of plan.skip) state.targets.set(id, SKIPPED);
  if (plan.measure.length > 0) await measureChannels(plan.measure, input, state);
  return state.targets;
}

function baselineValues(row: BaselineRow, target: StoredBaseline): Prisma.Sql[] {
  if (BASELINE_KEYS.every((k) => row.record[k] === target[k])) return [];
  const { outlierRatio, viralScore } = computeOutlier(row.views ?? 0, target.channelMedianViews);
  const rawMetrics = JSON.stringify({ ...row.record, ...target, outlierRatio });
  return [Prisma.sql`(${row.id}::text, ${viralScore}::integer, ${rawMetrics}::text)`];
}

async function writeBaselines(byChannel: Map<string, BaselineRow[]>, targets: Map<string, StoredBaseline>, errors: ViralSourceError[]) {
  const values = [...byChannel].flatMap(([channelId, rows]) =>
    rows.flatMap((row) => baselineValues(row, targets.get(channelId) ?? SKIPPED)),
  );
  for (let i = 0; i < values.length; i += ID_CHUNK) {
    try {
      await prisma.$executeRaw`
        UPDATE "ViralExample" AS e
        SET "viralScore" = v.viral, "rawMetrics" = v.metrics
        FROM (VALUES ${Prisma.join(values.slice(i, i + ID_CHUNK))}) AS v(id, viral, metrics)
        WHERE e.id = v.id
      `;
    } catch (error) {
      errors.push(toSourceError("baseline", error));
    }
  }
}

export async function updateChannelBaselines(input: BaselineInput): Promise<{ errors: ViralSourceError[] }> {
  const errors: ViralSourceError[] = [];
  try {
    const byChannel = await loadBaselineRows(input.brandId, input.now);
    await writeBaselines(byChannel, await resolveTargets(byChannel, input, errors), errors);
  } catch (error) {
    errors.push(toSourceError("baseline", error));
  }
  return { errors };
}
