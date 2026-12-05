// Database-backed check of the ratings fields on the public course feed.
// Needs the local Postgres from `bun run docker:up` plus `bun run db:migrate`.
// Skips when POSTGRES_URL is not set. Run without REDIS_URL so the routes hit Postgres directly.

import { test, expect, beforeAll, afterAll } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { inArray } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { getApp, closeApp } from "./setup";

const url = process.env.POSTGRES_URL;
const dbTest = url ? test : test.skip;
const db = url ? drizzle(url) : null;

// Fixture listings use a fake term so they never collide with imported data.
const TERM = 9993;
const IDS = ["ZZR001", "ZZR002"];

function course(listingId: string, code: string) {
  return {
    id: `${listingId}-${TERM}`,
    listingId,
    term: TERM,
    code,
    title: `${code} fixture`,
    description: "fixture",
    dists: ["EM"],
    gradingBasis: "FUL",
    hasFinal: false,
  };
}

beforeAll(async () => {
  if (!db) return;
  await db.delete(schema.evaluations).where(inArray(schema.evaluations.listingId, IDS));
  await db.delete(schema.courses).where(inArray(schema.courses.listingId, IDS));
  await db
    .insert(schema.courses)
    .values([course("ZZR001", "ZZR 101"), course("ZZR002", "ZZR 102")]);
  await db.insert(schema.evaluations).values([
    // Two evaluated terms. The newer one has the lower rating on purpose.
    { listingId: "ZZR001", evalTerm: "9974", rating: 4.9, numComments: 15 },
    { listingId: "ZZR001", evalTerm: "9984", rating: 4.2, numComments: 20 },
    // ZZR002 has no evaluations.
  ]);
});

afterAll(async () => {
  if (db) {
    await db.delete(schema.evaluations).where(inArray(schema.evaluations.listingId, IDS));
    await db.delete(schema.courses).where(inArray(schema.courses.listingId, IDS));
    await db.$client.end();
  }
  await closeApp();
});

type Row = {
  listingId: string;
  rating: number | null;
  ratingTerm: string | null;
  numComments: number;
};

async function fetchRows(path: string): Promise<Row[]> {
  const app = await getApp();
  // Drop any payload cached before the fixtures existed.
  await app.redis?.del("courses:v2:all");
  await app.redis?.del(`courses:v2:term:${TERM}`);
  const res = await app.inject({ method: "GET", url: path });
  expect(res.statusCode).toBe(200);
  return (res.json().data as Row[]).filter((c) => IDS.includes(c.listingId));
}

function check(rows: Row[]) {
  const rated = rows.find((r) => r.listingId === "ZZR001");
  const unrated = rows.find((r) => r.listingId === "ZZR002");
  expect(rated?.rating).toBeCloseTo(4.2, 5);
  expect(rated?.ratingTerm).toBe("9984");
  expect(rated?.numComments).toBe(35);
  expect(unrated?.rating).toBeNull();
  expect(unrated?.ratingTerm).toBeNull();
  expect(unrated?.numComments).toBe(0);
}

dbTest("GET /api/courses/:term returns latest rating, its term and total comments", async () => {
  check(await fetchRows(`/api/courses/${TERM}`));
});

dbTest("GET /api/courses/all returns latest rating, its term and total comments", async () => {
  check(await fetchRows("/api/courses/all"));
});
