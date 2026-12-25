import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const state = { inFlight: 0, maxInFlight: 0, calls: 0 };
  const query = (result: unknown) => async () => {
    state.calls += 1;
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    await Promise.resolve();
    state.inFlight -= 1;
    return result;
  };
  const brand = {
    id: "b1", name: "CosmicPath", slug: "cosmicpath", tokenExpiry: null, accessToken: null,
    instagramAccessToken: null, instagramTokenExpiry: null,
  };
  return {
    state,
    prisma: {
      brand: { findMany: query([brand]) },
      channelUpload: { findMany: query([]) },
      post: { findMany: query([]), groupBy: query([{ brandId: "b1", status: "NEEDS_REVIEW", _count: { _all: 2 } }]) },
      videoDraft: { findMany: query([]), groupBy: query([]), count: query(0) },
      channelAccount: { findMany: query([]) },
      clipAsset: { groupBy: query([]) },
    },
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: db.prisma }));

import { buildMorningReport } from "./morning-report";

describe("buildMorningReport", () => {
  beforeEach(() => {
    Object.assign(db.state, { inFlight: 0, maxInFlight: 0, calls: 0 });
  });

  // 2026-12-25: nine parallel queries on a one-connection pool hit the 10s pool timeout, so "/" failed after login.
  it("never runs two queries at once, because the production pool has a single connection", async () => {
    const report = await buildMorningReport("u1", new Date("2026-12-25T04:40:00.000Z"));
    expect(db.state.calls).toBe(10);
    expect(db.state.maxInFlight).toBe(1);
    expect(report.threadsBacklog).toEqual([{ brandName: "CosmicPath", brandSlug: "cosmicpath", pending: 0, review: 2 }]);
  });
});
