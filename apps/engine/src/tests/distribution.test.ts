// Unit tests for the A.B. distribution assignment, plus a database-backed check of the
// check_distribution_requirements tool. The database part needs the local Postgres from
// `bun run docker:up` plus `bun run db:migrate` and skips when POSTGRES_URL is not set.

import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { drizzle } from "drizzle-orm/node-postgres";
import { inArray } from "drizzle-orm";
import * as schema from "../db/schema.js";
import {
  checkAbDistribution,
  registerDistributionTools,
  type AreaStatus,
} from "../mcp/tools/distribution.js";

function area(areas: AreaStatus[], name: string) {
  const found = areas.find((a) => a.area === name);
  if (!found) throw new Error(`missing area ${name}`);
  return found;
}

describe("checkAbDistribution", () => {
  test("empty list leaves everything remaining", () => {
    const r = checkAbDistribution([]);
    expect(r.complete).toBe(false);
    expect(r.areas.map((a) => [a.area, a.remaining])).toEqual([
      ["CD", 1],
      ["EC", 1],
      ["EM", 1],
      ["HA", 1],
      ["LA", 2],
      ["QCR", 1],
      ["SA", 2],
      ["SEL_OR_SEN", 2],
    ]);
    expect(area(r.areas, "SEL_OR_SEN").remainingSel).toBe(1);
    expect(r.notChecked.length).toBe(2);
  });

  test("CD counts together with one other area", () => {
    const r = checkAbDistribution([{ code: "AAA 100", dists: ["CD", "HA"] }]);
    expect(area(r.areas, "CD").counted).toEqual(["AAA 100"]);
    expect(area(r.areas, "HA").counted).toEqual(["AAA 100"]);
  });

  test("a course with two non-CD areas fills only one", () => {
    const r = checkAbDistribution([{ code: "PSY 210", dists: ["EC", "HA"] }]);
    const filled = [area(r.areas, "EC"), area(r.areas, "HA")].filter((a) => a.remaining === 0);
    expect(filled.length).toBe(1);
  });

  test("dual-area courses go where the most slots fill", () => {
    // PSY alone could fill either. EC only has PSY, so the HA course must keep HA.
    const r = checkAbDistribution([
      { code: "PSY 210", dists: ["EC", "HA"] },
      { code: "HIS 100", dists: ["HA"] },
    ]);
    expect(area(r.areas, "EC").counted).toEqual(["PSY 210"]);
    expect(area(r.areas, "HA").counted).toEqual(["HIS 100"]);
    // Order should not matter.
    const flipped = checkAbDistribution([
      { code: "HIS 100", dists: ["HA"] },
      { code: "PSY 210", dists: ["EC", "HA"] },
    ]);
    expect(area(flipped.areas, "EC").counted).toEqual(["PSY 210"]);
    expect(area(flipped.areas, "HA").counted).toEqual(["HIS 100"]);
  });

  test("two SEN courses do not satisfy the SEL minimum", () => {
    const r = checkAbDistribution([
      { code: "AAA 101", dists: ["SEN"] },
      { code: "AAA 102", dists: ["SEN"] },
    ]);
    const sci = area(r.areas, "SEL_OR_SEN");
    expect(sci.counted).toEqual(["AAA 101 (SEN)"]);
    expect(sci.remaining).toBe(1);
    expect(sci.remainingSel).toBe(1);
  });

  test("one SEL plus one SEN completes science", () => {
    const r = checkAbDistribution([
      { code: "AAA 101", dists: ["SEN"] },
      { code: "AAA 102", dists: ["SEL"] },
    ]);
    const sci = area(r.areas, "SEL_OR_SEN");
    expect(sci.remaining).toBe(0);
    expect(sci.remainingSel).toBe(0);
  });

  test("extra courses beyond a requirement are not counted", () => {
    const r = checkAbDistribution([
      { code: "COS 126", dists: ["QCR"] },
      { code: "MAT 201", dists: ["QCR"] },
    ]);
    expect(area(r.areas, "QCR").counted).toEqual(["COS 126"]);
  });
});

const url = process.env.POSTGRES_URL;
const dbTest = url ? test : test.skip;
const db = url ? drizzle(url) : null;

// Fixture listings use a fake term so they are the most recent offering of each code.
const TERM = 9993;
const FIXTURES: [string, string, string[]][] = [
  ["ZZD001", "COS 126", ["QCR"]],
  ["ZZD002", "ECO 100", ["SA"]],
  ["ZZD003", "MAT 201 / EGR 201", ["QCR"]],
  ["ZZD004", "SLA319", ["LA"]],
  ["ZZD005", "SLA 350", ["LA"]],
  ["ZZD006", "COS 226", ["QCR"]],
  ["ZZD007", "MAT 202", ["QCR"]],
  ["ZZD008", "PSY 210", ["EC", "HA"]],
  ["ZZD009", "WRI 197", []],
];
// A listing whose area changed: EM in an older offering, HA in the newest.
const CHANGED = "ZZD010";
const OLD_TERM = 9991;
const IDS = [...FIXTURES.map(([id]) => id), CHANGED];

beforeAll(async () => {
  if (!db) return;
  await db.delete(schema.courses).where(inArray(schema.courses.listingId, IDS));
  await db.insert(schema.courses).values(
    FIXTURES.map(([listingId, code, dists]) => ({
      id: `${listingId}-${TERM}`,
      listingId,
      term: TERM,
      code,
      title: `${code} fixture`,
      description: "fixture",
      dists,
      gradingBasis: "FUL",
      hasFinal: false,
    }))
  );
  await db.insert(schema.courses).values(
    [
      [OLD_TERM, ["EM"]],
      [TERM, ["HA"]],
    ].map(([term, dists]) => ({
      id: `${CHANGED}-${term}`,
      listingId: CHANGED,
      term: term as number,
      code: "ZZD 300",
      title: "ZZD 300 fixture",
      description: "fixture",
      dists: dists as string[],
      gradingBasis: "FUL",
      hasFinal: false,
    }))
  );
});

afterAll(async () => {
  if (!db) return;
  await db.delete(schema.courses).where(inArray(schema.courses.listingId, IDS));
  await db.$client.end();
});

async function callTool(args: Record<string, unknown>) {
  const server = new McpServer({ name: "distribution-test", version: "1" });
  registerDistributionTools(server, db!);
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
      name: "check_distribution_requirements",
      arguments: args,
    });
    const content = result.content as { type: string; text: string }[];
    return JSON.parse(content[0].text);
  } finally {
    await client.close();
    await server.close();
  }
}

dbTest("reports what is left for a realistic course list", async () => {
  const out = await callTool({
    courses: [
      "COS 126",
      "ECO100",
      "egr 201",
      "SLA 319",
      "SLA 350",
      "COS 226",
      "MAT 202",
      "PSY 210",
      "WRI 197",
      "ZZZ 999",
    ],
  });
  const areas = out.areas as AreaStatus[];
  expect(out.unknownCourses).toEqual(["ZZZ 999"]);
  expect(area(areas, "SA").remaining).toBe(1);
  expect(area(areas, "CD").remaining).toBe(1);
  expect(area(areas, "EM").remaining).toBe(1);
  expect(area(areas, "LA").remaining).toBe(0);
  expect(area(areas, "QCR").remaining).toBe(0);
  expect(area(areas, "EC").remaining + area(areas, "HA").remaining).toBe(1);
  expect(area(areas, "SEL_OR_SEN").remaining).toBe(2);
  expect(area(areas, "SEL_OR_SEN").remainingSel).toBe(1);
  expect(out.complete).toBe(false);
  expect(out.notChecked.length).toBe(2);
});

dbTest("areas come from the term taken, and a changed course is flagged without one", async () => {
  const latest = await callTool({ courses: ["ZZD 300"] });
  expect(latest.ambiguousCourses).toHaveLength(1);
  expect(latest.ambiguousCourses[0].course).toBe("ZZD 300");
  expect(area(latest.areas, "HA").remaining).toBe(0);

  const taken = await callTool({ courses: [{ code: "ZZD 300", term: OLD_TERM }] });
  expect(taken.ambiguousCourses).toEqual([]);
  expect(area(taken.areas, "EM").remaining).toBe(0);
  expect(area(taken.areas, "HA").remaining).toBe(1);

  const missing = await callTool({ courses: [{ code: "ZZD 300", term: 9000 }] });
  expect(missing.unknownCourses).toEqual(["ZZD 300 (9000)"]);
});

dbTest("other degrees are not supported yet", async () => {
  const out = await callTool({ courses: ["COS 126"], degree: "BSE" });
  expect(out.supported).toBe(false);
});
