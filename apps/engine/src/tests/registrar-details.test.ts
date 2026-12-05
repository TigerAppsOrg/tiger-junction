// Database-backed check of the live registrar details on get_course_details and
// get_course_sections. The details source is faked, so no network or OIT secrets.
// Needs the local Postgres from `bun run docker:up` plus `bun run db:migrate`.
// Skips when POSTGRES_URL is not set.

import { test, expect, beforeAll, afterAll } from "bun:test";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { drizzle } from "drizzle-orm/node-postgres";
import { inArray } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { registerCourseTools, type CourseDetailsSource } from "../mcp/tools/courses.js";
import type { OIT_CourseDetails } from "../oit/types.js";

const url = process.env.POSTGRES_URL;
const dbTest = url ? test : test.skip;
const db = url ? drizzle(url) : null;

// Fixture listings use a fake term so they never collide with imported data.
const TERM = 9990;
const IDS = ["990001", "990002"];
const ID_A = `990001-${TERM}`;
const ID_B = `990002-${TERM}`;

function details(extra: Partial<OIT_CourseDetails>): OIT_CourseDetails {
  return {
    other_information: null,
    other_restrictions: null,
    other_requirements: null,
    ...extra,
  } as OIT_CourseDetails;
}

beforeAll(async () => {
  if (!db) return;
  await db.delete(schema.sections).where(inArray(schema.sections.courseId, [ID_A, ID_B]));
  await db.delete(schema.courses).where(inArray(schema.courses.listingId, IDS));
  await db.insert(schema.courses).values(
    IDS.map((listingId) => ({
      id: `${listingId}-${TERM}`,
      listingId,
      term: TERM,
      code: `ZZR ${listingId.slice(-3)}`,
      title: "fixture",
      description: "fixture",
      dists: [],
      gradingBasis: "FUL",
      hasFinal: false,
    }))
  );
  await db.insert(schema.sections).values({
    courseId: ID_A,
    title: "L01",
    num: "90001",
    tot: 10,
    cap: 29,
    days: 5,
    startTime: 600,
    endTime: 680,
  });
});

afterAll(async () => {
  if (!db) return;
  await db.delete(schema.sections).where(inArray(schema.sections.courseId, [ID_A, ID_B]));
  await db.delete(schema.courses).where(inArray(schema.courses.listingId, IDS));
  await db.$client.end();
});

async function call(
  name: string,
  args: Record<string, unknown>,
  detailsSource: CourseDetailsSource,
  detailsTimeoutMs?: number
) {
  const server = new McpServer({ name: "registrar-details-test", version: "1" });
  registerCourseTools(server, db!, undefined, { detailsSource, detailsTimeoutMs });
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
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    return JSON.parse(content[0].text) as Record<string, unknown>;
  } finally {
    await client.close();
    await server.close();
  }
}

dbTest(
  "get_course_details returns prerequisites and requirements, mapping listingId and term",
  async () => {
    const seen: [string, string][] = [];
    const out = await call("get_course_details", { courseId: ID_A }, async (term, courseId) => {
      seen.push([term, courseId]);
      return details({
        other_restrictions: "COS 126 required",
        other_requirements: "Junior standing",
      });
    });
    expect(seen).toEqual([[String(TERM), "990001"]]);
    expect(out.prerequisites).toBe("COS 126 required");
    expect(out.otherRequirements).toBe("Junior standing");
    expect(out.registrarDetailsUnavailable).toBe(false);
  }
);

dbTest("get_course_sections returns seat reservations", async () => {
  const out = await call("get_course_sections", { courseId: ID_A }, async () =>
    details({
      seat_reservations: {
        seat_reservation: [
          { class_section: "L01", description: "Reserved for seniors", enrl_cap: "15" },
          { class_section: "L01", description: "Reserved for COS majors", enrl_cap: "x" },
        ],
      },
    })
  );
  expect(out.registrarDetailsUnavailable).toBe(false);
  expect(out.seatReservations).toEqual([
    { section: "L01", description: "Reserved for seniors", cap: 15 },
    { section: "L01", description: "Reserved for COS majors", cap: null },
  ]);
  expect(out.count).toBe(1);
});

dbTest("a course with no reservations returns an empty list", async () => {
  const out = await call("get_course_sections", { courseId: ID_B }, async () => details({}));
  expect(out.seatReservations).toEqual([]);
  expect(out.registrarDetailsUnavailable).toBe(false);
});

dbTest("a failing source degrades without leaking error text", async () => {
  const failing: CourseDetailsSource = async () => {
    throw new Error("Bearer SECRET-TOKEN-123 rejected");
  };
  for (const name of ["get_course_details", "get_course_sections"]) {
    const out = await call(name, { courseId: ID_A }, failing);
    expect(out.registrarDetailsUnavailable).toBe(true);
    expect(out.courseId).toBe(ID_A);
    expect(out.prerequisites).toBeUndefined();
    expect(out.seatReservations).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain("SECRET-TOKEN");
  }
});

dbTest("a source that never answers times out and the tool still returns", async () => {
  const hanging: CourseDetailsSource = () => new Promise(() => {});
  const started = Date.now();
  const out = await call("get_course_details", { courseId: ID_A }, hanging, 100);
  expect(Date.now() - started).toBeLessThan(2000);
  expect(out.registrarDetailsUnavailable).toBe(true);
  expect(out.courseId).toBe(ID_A);
});
