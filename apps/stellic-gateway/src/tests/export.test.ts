import { describe, test, expect, afterEach } from "bun:test";
import { randomBytes } from "node:crypto";
import { CookieJar } from "tough-cookie";
import type DB from "../db/index.ts";
import type { Connection } from "../db/schema.ts";
import { seal } from "../crypto/seal.ts";
import {
  ConnectionService,
  ExportBusyError,
  NotFoundError,
} from "../service.ts";
import { CookieClient } from "../stellic/http.ts";
import { StellicPlanner } from "../stellic/planner.ts";
import {
  describeMeeting,
  exportScheduleToStellic,
  stellicTimeToMinutes,
  type JunctionCourse,
} from "../stellic/export.ts";
import { USER_AGENT } from "../stellic/constants.ts";
import fixtures from "./fixtures/stellic-sections.json";

// Real Stellic shapes, trimmed from a capture on Spring 2027 (2026-11-16):
// COS 435's sections, and ORF 245 in the plan with L01 (Mon/Wed 2:55-4:15 PM).
const { cos435Sections, orf245InTerm } = fixtures;
const L01 = 122216;
const P03 = 122708;
const SPRING_2027 = 1274;
const XSSI = ")]}',\n";

interface FakeOptions {
  /** Courses already in Spring 2027, as getsemestersections returns them. */
  term?: (typeof orf245InTerm)[];
  /** add-course refusals by course code. */
  refuse?: Record<string, { code: number; text: string }>;
  /** Answer with a redirect to CAS from this call onward (by call count). */
  lapseAfterCalls?: number;
}

interface Call {
  method: string;
  path: string;
  form: Record<string, string>;
  json: Record<string, unknown> | null;
  headers: Record<string, string>;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A fake stellic.princeton.edu (and CAS) behind fetch. Returns the call log. */
function fakeStellic(opts: FakeOptions = {}): Call[] {
  const calls: Call[] = [];
  const term = opts.term ?? [orf245InTerm];
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const raw = typeof init.body === "string" ? init.body : "";
    const isJson = raw.startsWith("{");
    const call: Call = {
      method: init.method ?? "GET",
      path: url.pathname,
      form: isJson ? {} : Object.fromEntries(new URLSearchParams(raw)),
      json: isJson ? JSON.parse(raw) : null,
      headers: init.headers as Record<string, string>,
    };
    const reply = (body: unknown) =>
      new Response(XSSI + JSON.stringify(body), { status: 200 });

    if (url.hostname === "fed.princeton.edu") {
      return new Response("<html>CAS login</html>", { status: 200 });
    }
    calls.push(call);
    if (
      opts.lapseAfterCalls !== undefined &&
      calls.length > opts.lapseAfterCalls
    ) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://fed.princeton.edu/cas/login" },
      });
    }
    switch (url.pathname) {
      case "/planner/getstudentplan/":
        return reply({
          success: true,
          student_plan: {
            plan_id: "plan-1",
            academic_years: { "2": [2026, 2027] },
            sem_content: [
              {
                id: 2,
                content: {
                  "2": {
                    courses: term.map((c) => ({
                      code: c.course.code,
                      plancourse_id: c.course.id,
                    })),
                  },
                },
              },
            ],
          },
        });
      case "/scheduler/getsemestersections/":
        return reply({ success: true, data_list: term });
      case "/planner/add-course/": {
        const refusal = opts.refuse?.[call.form.course_code];
        if (refusal && !(refusal.code === 494 && call.form.force === "true")) {
          return reply({ success: false, message: refusal });
        }
        return reply({ success: true, courses_affected: [{ id: 900 }] });
      }
      case "/planner/remove-course/":
        return reply({ success: true });
      case "/planner/getsections/":
        return reply({ success: true, data_list: cos435Sections });
      case "/planner/changecoursesection/": {
        // Real Stellic: choosing a precept also sets its lecture; choosing
        // the lecture (alone or with a precept) resets the precept to P01.
        const ids = (call.json?.section_ids as number[]) ?? [];
        const precept = ids.includes(L01) ? 122706 : ids.find((i) => i !== L01);
        const all = cos435Sections.flatMap((g) => g.sections);
        return reply({
          success: true,
          sections: all.filter((s) => s.id === L01 || s.id === precept),
        });
      }
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof fetch;
  return calls;
}

async function planner(): Promise<StellicPlanner> {
  const jar = new CookieJar();
  await jar.setCookie(
    "csrftoken=csrf-1; Path=/",
    "https://stellic.princeton.edu/",
  );
  await jar.setCookie(
    "sessionid=s-1; Path=/",
    "https://stellic.princeton.edu/",
  );
  return new StellicPlanner(
    new CookieClient({ jar, userAgent: USER_AGENT, timeoutMs: 1000 }),
  );
}

/** COS 435 with L01 (Mon/Wed 2:55-4:15 PM) and P03 (Fri 1:20-2:10 PM). */
const cos435: JunctionCourse = {
  code: "COS435/ECE433",
  sections: [
    {
      name: "L01",
      meetings: [{ days: ["monday", "wednesday"], start: 895, end: 975 }],
    },
    { name: "P03", meetings: [{ days: ["friday"], start: 800, end: 850 }] },
  ],
};
const writes = (calls: Call[]) =>
  calls.filter(
    (c) => c.method === "POST" && c.path !== "/planner/getstudentplan/",
  );

describe("export: schedule conflicts", () => {
  test("asks before writing anything, naming both courses and the time", async () => {
    const calls = fakeStellic();
    const out = await exportScheduleToStellic(await planner(), SPRING_2027, [
      cos435,
    ]);
    expect(out).toEqual({
      needsDecision: true,
      conflicts: [
        {
          id: "COS 435|ORF 245",
          junctionCode: "COS 435",
          existingCode: "ORF 245",
          when: "Mon/Wed 2:55–4:15 PM",
        },
      ],
    });
    expect(writes(calls)).toEqual([]);
  });

  test("Yes adds COS 435, sets P03 (its lecture follows), then removes ORF 245", async () => {
    const calls = fakeStellic();
    const out = await exportScheduleToStellic(
      await planner(),
      SPRING_2027,
      [cos435],
      {
        decisions: { "COS 435|ORF 245": "replace" },
      },
    );
    if (out.needsDecision) throw new Error("unexpected question");
    expect(out.added).toEqual(["COS 435"]);
    expect(out.replaced).toEqual([{ code: "ORF 245", by: "COS 435" }]);
    expect(out.sectionNotes).toEqual([]);
    expect(writes(calls).map((c) => c.path)).toEqual([
      "/planner/add-course/",
      "/planner/changecoursesection/",
      "/planner/remove-course/",
    ]);
    const change = calls.find(
      (c) => c.path === "/planner/changecoursesection/",
    )!;
    expect(change.json).toMatchObject({
      section_ids: [P03],
      id: 900,
      course_code: "COS 435",
    });
    // Django's CSRF check: the csrftoken cookie echoed back.
    expect(change.headers["X-CSRFToken"]).toBe("csrf-1");
    expect(change.headers["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
  });

  test("No leaves COS 435 out and writes nothing", async () => {
    const calls = fakeStellic();
    const out = await exportScheduleToStellic(
      await planner(),
      SPRING_2027,
      [cos435],
      {
        decisions: { "COS 435|ORF 245": "skip" },
      },
    );
    if (out.needsDecision) throw new Error("unexpected question");
    expect(out.keptExisting).toEqual([
      { code: "COS 435", conflictsWith: "ORF 245" },
    ]);
    expect(writes(calls)).toEqual([]);
  });

  test("a refused replacement never removes the original", async () => {
    const calls = fakeStellic({
      refuse: {
        "COS 435": { code: 400, text: "Not offered" },
        "ECE 433": { code: 400, text: "Not offered" },
      },
    });
    const out = await exportScheduleToStellic(
      await planner(),
      SPRING_2027,
      [cos435],
      {
        decisions: { "COS 435|ORF 245": "replace" },
      },
    );
    if (out.needsDecision) throw new Error("unexpected question");
    expect(out.replaced).toEqual([]);
    expect(out.failed).toEqual([{ code: "COS 435", reason: "Not offered" }]);
    expect(calls.some((c) => c.path === "/planner/remove-course/")).toBe(false);
  });
});

describe("export: prerequisites", () => {
  const egr153: JunctionCourse = { code: "EGR153", sections: [] };
  const prereq = {
    code: 494,
    text: "Pre-requisites not satisfied for course EGR 153: EGR 151 [UGRD]",
  };

  test("are never forced without an answer: the course comes back as a question", async () => {
    const calls = fakeStellic({ term: [], refuse: { "EGR 153": prereq } });
    const out = await exportScheduleToStellic(await planner(), SPRING_2027, [
      egr153,
    ]);
    if (out.needsDecision) throw new Error("unexpected question");
    expect(out.prereqQuestions).toEqual([
      { code: "EGR 153", missing: "EGR 151", message: prereq.text },
    ]);
    expect(out.added).toEqual([]);
    expect(calls.some((c) => c.form.force)).toBe(false);
  });

  test("'add anyway' forces only that course", async () => {
    const calls = fakeStellic({ term: [], refuse: { "EGR 153": prereq } });
    const out = await exportScheduleToStellic(
      await planner(),
      SPRING_2027,
      [egr153],
      {
        prereqDecisions: { "EGR 153": "add" },
        only: ["EGR 153"],
      },
    );
    if (out.needsDecision) throw new Error("unexpected question");
    expect(out.added).toEqual(["EGR 153"]);
    expect(out.prereqWarnings).toHaveLength(1);
    expect(calls.filter((c) => c.form.force === "true")).toHaveLength(1);
  });

  test("'no' leaves it out", async () => {
    fakeStellic({ term: [], refuse: { "EGR 153": prereq } });
    const out = await exportScheduleToStellic(
      await planner(),
      SPRING_2027,
      [egr153],
      {
        prereqDecisions: { "EGR 153": "skip" },
      },
    );
    if (out.needsDecision) throw new Error("unexpected question");
    expect(out.prereqDeclined).toEqual(["EGR 153"]);
    expect(out.added).toEqual([]);
  });
});

describe("export: lapsed sessions", () => {
  test("before any write, the lapse is thrown so the service can renew and retry", async () => {
    fakeStellic({ lapseAfterCalls: 0 });
    await expect(
      exportScheduleToStellic(await planner(), SPRING_2027, [cos435]),
    ).rejects.toThrow();
  });

  test("a lapse on the first write is reported, never retried", async () => {
    // plan and term reads succeed; the very first add finds Stellic signed out.
    const calls = fakeStellic({ term: [], lapseAfterCalls: 2 });
    const out = await exportScheduleToStellic(await planner(), SPRING_2027, [
      { code: "COS333", sections: [] },
    ]);
    if (out.needsDecision) throw new Error("unexpected question");
    expect(out.sessionExpired).toBe(true);
    expect(calls.filter((c) => c.path === "/planner/add-course/")).toHaveLength(
      1,
    );
  });

  test("after a write, what was done is returned with sessionExpired", async () => {
    // plan, term sections, first add succeed; the second add finds Stellic signed out.
    fakeStellic({ term: [], lapseAfterCalls: 3 });
    const out = await exportScheduleToStellic(await planner(), SPRING_2027, [
      { code: "COS333", sections: [] },
      { code: "COS340", sections: [] },
    ]);
    if (out.needsDecision) throw new Error("unexpected question");
    expect(out.sessionExpired).toBe(true);
    expect(out.added).toEqual(["COS 333"]);
  });
});

describe("export: times", () => {
  test("Stellic times and labels", () => {
    expect(stellicTimeToMinutes("02:55PM")).toBe(895);
    expect(stellicTimeToMinutes("12:10 PM")).toBe(730);
    expect(stellicTimeToMinutes("12:05AM")).toBe(5);
    expect(describeMeeting(["wednesday", "monday"], 895, 975)).toBe(
      "Mon/Wed 2:55–4:15 PM",
    );
    expect(describeMeeting(["friday"], 660, 770)).toBe("Fri 11:00 AM–12:50 PM");
  });
});

// ---------- the service: background export, polling, ownership ----------

const KEY = randomBytes(32);

async function connectedRow(netid: string): Promise<Connection> {
  const jar = new CookieJar();
  await jar.setCookie(
    "csrftoken=csrf-1; Path=/",
    "https://stellic.princeton.edu/",
  );
  const now = new Date();
  return {
    netid,
    status: "active",
    sealedSession: seal(KEY, { jar: jar.toJSON() }),
    casExpiresAt: new Date(now.getTime() + 3600_000),
    stellicExpiresAt: new Date(now.getTime() + 3600_000),
    lastRefreshedAt: now,
    refreshFailures: 0,
    nextRefreshAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function serviceWith(rows: Connection[], finishWaitMs = 2000) {
  const db = {
    async getConnection(netid: string) {
      return rows.find((r) => r.netid === netid);
    },
    async markNeedsReconnect() {},
  } as unknown as DB;
  return new ConnectionService(db, KEY, 1000, finishWaitMs);
}

describe("service: export jobs", () => {
  test("a quick export answers directly", async () => {
    fakeStellic();
    const service = serviceWith([await connectedRow("gs1")]);
    const { outcome } = await service.startExport("gs1", {
      term: SPRING_2027,
      courses: [cos435],
    });
    expect(outcome?.needsDecision).toBe(true);
  });

  test("a slow export returns a job id to poll, and only its student can read it", async () => {
    fakeStellic({ term: [] });
    const slow = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      await new Promise((r) => setTimeout(r, 30));
      return slow(...args);
    }) as typeof fetch;
    const service = serviceWith(
      [await connectedRow("gs1"), await connectedRow("ab2")],
      10,
    );

    const { jobId, outcome } = await service.startExport("gs1", {
      term: SPRING_2027,
      courses: [{ code: "COS333", sections: [] }],
    });
    expect(outcome).toBeNull();
    await expect(service.exportStatus("ab2", jobId)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(
      service.startExport("gs1", { term: SPRING_2027, courses: [cos435] }),
    ).rejects.toBeInstanceOf(ExportBusyError);

    let done = null;
    for (let i = 0; i < 100 && !done; i++)
      done = await service.exportStatus("gs1", jobId);
    expect(done).toMatchObject({ needsDecision: false, added: ["COS 333"] });
    // Collected once; the id is then gone.
    await expect(service.exportStatus("gs1", jobId)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  test("a student who never connected gets NotFound, before any job starts", async () => {
    const service = serviceWith([]);
    await expect(
      service.startExport("zz9", { term: SPRING_2027, courses: [cos435] }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
