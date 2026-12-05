import type { McpServer } from "@modelcontextprotocol/server";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { desc, or, sql } from "drizzle-orm";
import * as schema from "../../db/schema.js";

// A.B. general education distribution areas, from the Undergraduate Announcement:
// https://ua.princeton.edu/policies-resources/general-education-requirements
type Area = "EC" | "EM" | "HA" | "LA" | "QCR" | "SA" | "SEL" | "SEN";
const AREAS: Area[] = ["EC", "EM", "HA", "LA", "QCR", "SA", "SEL", "SEN"];
const SINGLE_AREAS = ["EC", "EM", "HA", "LA", "QCR", "SA"] as const;
const REQUIRED: Record<(typeof SINGLE_AREAS)[number], number> = {
  EC: 1,
  EM: 1,
  HA: 1,
  LA: 2,
  QCR: 1,
  SA: 2,
};
const SCIENCE_REQUIRED = 2;

export const NOT_CHECKED = [
  "Writing Seminar: cannot be checked from course areas.",
  "Language requirement: cannot be checked from course areas.",
];

export type DistributionCourse = { code: string; dists: string[] };

export type AreaStatus = {
  area: string;
  required: number;
  counted: string[];
  remaining: number;
  // Only on SEL_OR_SEN: how many of the remaining courses must be SEL.
  remainingSel?: number;
};

export type DistributionResult = {
  degree: "AB";
  areas: AreaStatus[];
  complete: boolean;
  notChecked: string[];
};

type Counts = Record<Area, number>;

function emptyCounts(): Counts {
  return { EC: 0, EM: 0, HA: 0, LA: 0, QCR: 0, SA: 0, SEL: 0, SEN: 0 };
}

function capacity(area: Area): number {
  return area === "SEL" || area === "SEN" ? SCIENCE_REQUIRED : REQUIRED[area];
}

// Slots filled by a set of counts. With no SEL course yet, SEN fills at most one
// of the two science slots because one must be SEL.
function score(c: Counts): number {
  let total = 0;
  for (const a of SINGLE_AREAS) total += Math.min(c[a], REQUIRED[a]);
  total += c.SEL === 0 ? Math.min(c.SEN, 1) : Math.min(c.SEL + c.SEN, SCIENCE_REQUIRED);
  return total;
}

/**
 * Pure A.B. distribution check. A course fills at most one area, except that CD
 * can be satisfied at the same time as one other area. Each course with several
 * areas is assigned to the one that fills the most slots overall. Counts are
 * capped at each area's requirement, so the search over assignments stays small.
 */
export function checkAbDistribution(courses: DistributionCourse[]): DistributionResult {
  let states = new Map<string, { counts: Counts; picks: (Area | null)[] }>();
  states.set("", { counts: emptyCounts(), picks: [] });

  for (const course of courses) {
    const options = AREAS.filter((a) => course.dists.includes(a));
    const next = new Map<string, { counts: Counts; picks: (Area | null)[] }>();
    for (const state of states.values()) {
      for (const pick of options.length > 0 ? options : [null]) {
        const counts = { ...state.counts };
        if (pick) counts[pick] = Math.min(counts[pick] + 1, capacity(pick));
        const key = AREAS.map((a) => counts[a]).join(",");
        if (!next.has(key)) next.set(key, { counts, picks: [...state.picks, pick] });
      }
    }
    states = next;
  }

  let best = { counts: emptyCounts(), picks: [] as (Area | null)[] };
  let bestScore = -1;
  for (const state of states.values()) {
    const s = score(state.counts);
    if (s > bestScore) {
      best = state;
      bestScore = s;
    }
  }

  const counted: Record<string, string[]> = { CD: [] };
  for (const a of SINGLE_AREAS) counted[a] = [];
  const sel: string[] = [];
  const sen: string[] = [];
  courses.forEach((course, i) => {
    if (course.dists.includes("CD") && counted.CD.length < 1) counted.CD.push(course.code);
    const pick = best.picks[i];
    if (!pick) return;
    if (pick === "SEL") sel.push(course.code);
    else if (pick === "SEN") sen.push(course.code);
    else if (counted[pick].length < REQUIRED[pick]) counted[pick].push(course.code);
  });
  const science = [
    ...sel.slice(0, SCIENCE_REQUIRED).map((c) => `${c} (SEL)`),
    ...sen
      .slice(0, sel.length === 0 ? 1 : SCIENCE_REQUIRED - Math.min(sel.length, SCIENCE_REQUIRED))
      .map((c) => `${c} (SEN)`),
  ];

  const areas: AreaStatus[] = [
    { area: "CD", required: 1, counted: counted.CD, remaining: 1 - counted.CD.length },
    ...SINGLE_AREAS.map((a) => ({
      area: a,
      required: REQUIRED[a],
      counted: counted[a],
      remaining: REQUIRED[a] - counted[a].length,
    })),
    {
      area: "SEL_OR_SEN",
      required: SCIENCE_REQUIRED,
      counted: science,
      remaining: SCIENCE_REQUIRED - science.length,
      remainingSel: sel.length > 0 ? 0 : 1,
    },
  ];

  return {
    degree: "AB",
    areas,
    complete: areas.every((a) => a.remaining === 0 && !a.remainingSel),
    notChecked: NOT_CHECKED,
  };
}

// "COS 126", "cos126" and "COS  126" all become "COS126".
function normalizeCode(code: string): string {
  return code.replace(/\s+/g, "").toUpperCase();
}

export function registerDistributionTools(server: McpServer, db: NodePgDatabase) {
  server.registerTool(
    "check_distribution_requirements",
    {
      description:
        "Given the courses a student has taken, report which A.B. general education distribution areas (CD, EC, EM, HA, LA, QCR, SA, and 2 Science and Engineering with at least 1 SEL) are done and which remain. A course with two areas counts toward only one of them, except CD, which can overlap with one other area. Cross-listed codes work. The Writing Seminar and language requirement cannot be checked and are listed as not checked. This is not an official degree audit.",
      inputSchema: z.object({
        courses: z
          .array(z.union([z.string(), z.object({ code: z.string(), term: z.number() })]))
          .max(100)
          .describe(
            "Courses the student has taken. A code (e.g., 'COS 126') uses the most recent offering's areas and is flagged in ambiguousCourses if its areas changed between offerings. Areas are not retroactive, so pass { code, term } (e.g., { code: 'PSY 210', term: 1264 }) to use the semester the course was taken."
          ),
        degree: z.string().optional().describe("Degree type. Only 'AB' is supported (default)."),
      }),
    },
    async ({ courses, degree }) => {
      if ((degree ?? "AB").toUpperCase() !== "AB") {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                supported: false,
                message: `Degree '${degree}' is not supported yet. Only A.B. is supported.`,
              }),
            },
          ],
        };
      }

      const requested = courses.map((c) =>
        typeof c === "string"
          ? { raw: c, norm: normalizeCode(c), term: undefined as number | undefined }
          : { raw: `${c.code} (${c.term})`, norm: normalizeCode(c.code), term: c.term }
      );
      const valid = requested.filter((r) => /^[A-Z]{3}\d{3}[A-Z]?$/.test(r.norm));
      const norms = [...new Set(valid.map((r) => r.norm))];

      const rows =
        norms.length === 0
          ? []
          : await db
              .select({
                listingId: schema.courses.listingId,
                code: schema.courses.code,
                dists: schema.courses.dists,
                term: schema.courses.term,
              })
              .from(schema.courses)
              .where(
                or(
                  ...norms.map(
                    (n) =>
                      sql`upper(replace(${schema.courses.code}, ' ', '')) LIKE ${"%" + n + "%"}`
                  )
                )
              )
              .orderBy(desc(schema.courses.term));

      const found: DistributionCourse[] = [];
      const seenListings = new Set<string>();
      const unknown: string[] = [];
      const ambiguous: { course: string; offerings: { terms: number[]; dists: string[] }[] }[] =
        [];
      for (const { raw, norm, term } of requested) {
        // Rows are newest first, so without a term the first match is the most recent offering.
        const matches = rows.filter((r) =>
          r.code.split("/").some((part) => normalizeCode(part) === norm)
        );
        const row = term === undefined ? matches[0] : matches.find((r) => r.term === term);
        if (!row) {
          unknown.push(raw);
          continue;
        }
        if (seenListings.has(row.listingId)) continue;
        seenListings.add(row.listingId);
        found.push({ code: raw.trim(), dists: row.dists ?? [] });

        if (term === undefined) {
          // Areas are not retroactive, so flag a listing whose areas changed between offerings.
          const byDists = new Map<string, { terms: number[]; dists: string[] }>();
          for (const r of matches.filter((m) => m.listingId === row.listingId)) {
            const dists = [...(r.dists ?? [])].sort();
            const entry = byDists.get(dists.join(",")) ?? { terms: [], dists };
            entry.terms.push(r.term);
            byDists.set(dists.join(","), entry);
          }
          if (byDists.size > 1) {
            ambiguous.push({ course: raw.trim(), offerings: [...byDists.values()] });
          }
        }
      }

      const result = {
        ...checkAbDistribution(found),
        unknownCourses: unknown,
        ambiguousCourses: ambiguous,
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );
}
