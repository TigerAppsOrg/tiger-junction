// Database-backed check of summarize_course_reviews topic="workload".
// Needs the local Postgres from `bun run docker:up` plus `bun run db:migrate`.
// Skips when POSTGRES_URL is not set.

import { test, expect, beforeAll, afterAll } from "bun:test";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { registerEvaluationTools } from "../mcp/tools/evaluations.js";

const url = process.env.POSTGRES_URL;
const dbTest = url ? test : test.skip;
const db = url ? drizzle(url) : null;

// The tool requires a numeric listing id. This one and the fake term below
// never collide with imported data.
const LISTING = "999001";

const WORKLOAD_COMMENTS = [
  "Expect about 10 hours per week.",
  "Psets took 8-10 hrs each.",
  "The workload is brutal.",
  "Very time-consuming but worth it.",
  "A lot of work, honestly.",
  "Heavy workload around midterms.",
  "The problem sets take a long time.",
  "It took a long time to finish each problem set.",
  "I spent days completing the psets.",
];
const OTHER_COMMENTS = [
  "Great office hours and a fun lecture.",
  "The professor has a heavy accent but explains well.",
  "I loved the pset on graphs.",
  "Light-hearted lectures.",
  "Would take again.",
];

type Reviews = {
  totalComments: number;
  matchedComments?: number;
  comments: string[];
  termRatings: { commentCount: number; rating: number | null }[];
};

beforeAll(async () => {
  if (!db) return;
  await db.delete(schema.evaluations).where(eq(schema.evaluations.listingId, LISTING));
  await db.delete(schema.courses).where(eq(schema.courses.listingId, LISTING));
  await db.insert(schema.courses).values({
    id: `${LISTING}-9994`,
    listingId: LISTING,
    term: 9994,
    code: "ZZW 101",
    title: "ZZW 101 fixture",
    description: "fixture",
    dists: ["EM"],
    gradingBasis: "FUL",
    hasFinal: false,
  });
  await db.insert(schema.evaluations).values({
    listingId: LISTING,
    evalTerm: "9984",
    rating: 4.2,
    numComments: 12,
    comments: [...WORKLOAD_COMMENTS, ...OTHER_COMMENTS],
  });
});

afterAll(async () => {
  if (!db) return;
  await db.delete(schema.evaluations).where(eq(schema.evaluations.listingId, LISTING));
  await db.delete(schema.courses).where(eq(schema.courses.listingId, LISTING));
  await db.$client.end();
});

async function callReviews(args: Record<string, unknown>) {
  const server = new McpServer({ name: "workload-test", version: "1" });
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
    const result = await client.callTool({
      name: "summarize_course_reviews",
      arguments: { listingId: LISTING, ...args },
    });
    const content = result.content as { type: string; text: string }[];
    return JSON.parse(content[0].text) as Reviews;
  } finally {
    await client.close();
    await server.close();
  }
}

dbTest("topic workload returns only workload comments and the match count", async () => {
  const out = await callReviews({ topic: "workload" });
  expect(out.comments.sort()).toEqual([...WORKLOAD_COMMENTS].sort());
  expect(out.matchedComments).toBe(WORKLOAD_COMMENTS.length);
  expect(out.totalComments).toBe(WORKLOAD_COMMENTS.length + OTHER_COMMENTS.length);
  // Per-term ratings are unchanged.
  expect(out.termRatings[0].rating).toBe(4.2);
  expect(out.termRatings[0].commentCount).toBe(WORKLOAD_COMMENTS.length + OTHER_COMMENTS.length);
});

dbTest("without topic every comment comes back as before", async () => {
  const out = await callReviews({});
  expect(out.comments).toHaveLength(WORKLOAD_COMMENTS.length + OTHER_COMMENTS.length);
  expect(out.totalComments).toBe(WORKLOAD_COMMENTS.length + OTHER_COMMENTS.length);
  expect(out.matchedComments).toBeUndefined();
});
