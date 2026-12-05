// Database-backed check of find_top_rated_courses filters.
// Needs the local Postgres from `bun run docker:up` plus `bun run db:migrate`.
// Skips when POSTGRES_URL is not set.

import { test, expect, beforeAll, afterAll } from "bun:test";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { drizzle } from "drizzle-orm/node-postgres";
import { inArray } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { registerEvaluationTools } from "../mcp/tools/evaluations.js";

const url = process.env.POSTGRES_URL;
const dbTest = url ? test : test.skip;
const db = url ? drizzle(url) : null;

// Fixture listings use a fake term so they never collide with imported data.
const TERM = 9994;
const OTHER_TERM = 9992;
const IDS = ["ZZT001", "ZZT002", "ZZT003", "ZZT004"];

type TopRatedRow = { listingId: string; code: string; totalComments: number };

function course(listingId: string, term: number, code: string, dists = ["EM"]) {
  return {
    id: `${listingId}-${term}`,
    listingId,
    term,
    code,
    title: `${code} fixture`,
    description: "fixture",
    dists,
    gradingBasis: "FUL",
    hasFinal: false,
  };
}

beforeAll(async () => {
  if (!db) return;
  await db.delete(schema.evaluations).where(inArray(schema.evaluations.listingId, IDS));
  await db.delete(schema.courses).where(inArray(schema.courses.listingId, IDS));
  await db.insert(schema.courses).values([
    course("ZZT001", TERM, "ZZT 101"),
    course("ZZT002", TERM, "ZZT 102"),
    course("ZZT003", OTHER_TERM, "ZZT 103"),
    // EM in an earlier term but HA in TERM.
    course("ZZT004", OTHER_TERM, "ZZT 104"),
    course("ZZT004", TERM, "ZZT 104", ["HA"]),
  ]);
  await db.insert(schema.evaluations).values([
    // Well sampled and offered in TERM.
    { listingId: "ZZT001", evalTerm: "9984", rating: 4.8, numComments: 20 },
    { listingId: "ZZT001", evalTerm: "9974", rating: 4.6, numComments: 15 },
    // Higher rated but only 3 comments.
    { listingId: "ZZT002", evalTerm: "9984", rating: 5.0, numComments: 3 },
    // Well sampled but not offered in TERM.
    { listingId: "ZZT003", evalTerm: "9984", rating: 4.9, numComments: 40 },
    // Well sampled, offered in TERM, but not EM in TERM.
    { listingId: "ZZT004", evalTerm: "9984", rating: 4.95, numComments: 50 },
  ]);
});

afterAll(async () => {
  if (!db) return;
  await db.delete(schema.evaluations).where(inArray(schema.evaluations.listingId, IDS));
  await db.delete(schema.courses).where(inArray(schema.courses.listingId, IDS));
  await db.$client.end();
});

async function callTopRated(args: Record<string, unknown>) {
  const server = new McpServer({ name: "top-rated-test", version: "1" });
  registerEvaluationTools(server, db!);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://test/mcp"), {
      fetch: (input, init) => transport.handleRequest(new Request(input, init)),
    })
  );
  try {
    const result = await client.callTool({ name: "find_top_rated_courses", arguments: args });
    const content = result.content as { type: string; text: string }[];
    const parsed = JSON.parse(content[0].text) as { courses: TopRatedRow[] };
    return parsed.courses.filter((c) => IDS.includes(c.listingId));
  } finally {
    await client.close();
    await server.close();
  }
}

dbTest("term keeps only courses offered that term", async () => {
  const rows = await callTopRated({ dist: "EM", term: TERM, limit: 500 });
  expect(rows.map((r) => r.listingId).sort()).toEqual(["ZZT001", "ZZT002"]);
});

dbTest("minComments drops thinly sampled courses and reports totals", async () => {
  const rows = await callTopRated({ dist: "EM", term: TERM, minComments: 10, limit: 500 });
  expect(rows.map((r) => r.listingId)).toEqual(["ZZT001"]);
  expect(rows[0].totalComments).toBe(35);
  expect(rows[0].code).toBe("ZZT 101");
});

dbTest("distribution must hold in the requested term itself", async () => {
  const em = await callTopRated({ dist: "EM", term: TERM, limit: 500 });
  expect(em.map((r) => r.listingId)).not.toContain("ZZT004");
  const ha = await callTopRated({ dist: "HA", term: TERM, limit: 500 });
  expect(ha.map((r) => r.listingId)).toEqual(["ZZT004"]);
});

dbTest("without the new filters every fixture still ranks", async () => {
  const rows = await callTopRated({ dist: "EM", limit: 500 });
  expect(rows.map((r) => r.listingId)).toEqual(["ZZT002", "ZZT004", "ZZT003", "ZZT001"]);
});
