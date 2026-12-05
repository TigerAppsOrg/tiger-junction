import type { McpServer } from "@modelcontextprotocol/server";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { eq, sql, desc, and } from "drizzle-orm";
import * as schema from "../../db/schema.js";
import { termCodeToName } from "../helpers.js";
import { buildResolutionError, resolveListingId } from "../resolvers.js";

// Case-insensitive match for comments that talk about workload. Deliberately
// narrow: missing a few comments is better than returning noise, so bare words
// like "hours" (office hours), "light" or "heavy" do not match on their own.
const WORKLOAD_PATTERN = new RegExp(
  [
    String.raw`\b\d+(?:\s*(?:-|to)\s*\d+)?\s*(?:hours?|hrs?)\b`, // "10 hours", "8-10 hrs"
    String.raw`\b(?:hours?|hrs?)\s*(?:per|a|each|every|/)\s*(?:week|wk)\b`, // "hours per week"
    String.raw`\bwork\s?load\b`, // "workload"
    String.raw`\btime[- ]consuming\b`,
    String.raw`\ba lot of (?:work|homework)\b`,
    String.raw`\b(?:heavy|light|manageable)\s+(?:work|homework|course\s?load)\b`,
    // problem sets or psets within the same sentence as a time word, either order
    String.raw`\b(?:problem sets?|p-?sets?)\b[^.!?]{0,40}\b(?:hours?|hrs?|long|time|days?)\b`,
    String.raw`\b(?:hours?|hrs?|long|time|days?)\b[^.!?]{0,40}\b(?:problem sets?|p-?sets?)\b`,
  ].join("|"),
  "i"
);

export function registerEvaluationTools(server: McpServer, db: NodePgDatabase) {
  server.registerTool(
    "get_course_evaluations",
    {
      description:
        "Get student evaluations (ratings and comments) for a course across all terms it was offered.",
      inputSchema: z.object({
        listingId: z.string().optional().describe("Listing ID (e.g., '002051')"),
        code: z.string().optional().describe("Course code (e.g., 'COS 226')"),
        term: z.number().optional().describe("Optional term to disambiguate code lookups."),
      }),
    },
    async ({ listingId, code, term }) => {
      const resolvedListing = await resolveListingId(db, { listingId, code, term });
      if (!resolvedListing.value) {
        return buildResolutionError(
          resolvedListing.error ?? "Course not found.",
          resolvedListing.options
        );
      }

      const evals = await db
        .select()
        .from(schema.evaluations)
        .where(eq(schema.evaluations.listingId, resolvedListing.value));

      if (evals.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No evaluations found for listing ${resolvedListing.value}.`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                listingId: resolvedListing.value,
                termCount: evals.length,
                evaluations: evals.map((e) => ({
                  evalTerm: e.evalTerm,
                  termName: termCodeToName(e.evalTerm),
                  rating: e.rating,
                  ratingSource: e.ratingSource,
                  numComments: e.numComments,
                  summary: e.summary,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "find_top_rated_courses",
    {
      description:
        "Find the highest-rated courses by recency-weighted average evaluation score. The 2 most recent terms get full weight; older terms are downweighted to 0.5. Optionally filter by department or distribution area.",
      inputSchema: z.object({
        department: z.string().optional().describe("Department code (e.g., COS)"),
        dist: z.string().optional().describe("Distribution area (e.g., LA, QCR)"),
        minRating: z
          .number()
          .optional()
          .describe("Minimum weighted rating threshold (default 4.0)"),
        limit: z.number().optional().describe("Max results (default 20)"),
      }),
    },
    async ({ department, dist, minRating, limit: maxResults }) => {
      const threshold = minRating ?? 4.0;
      const resultLimit = maxResults ?? 20;

      const filterClauses: ReturnType<typeof sql>[] = [];
      if (department) {
        filterClauses.push(
          sql`listing_id IN (SELECT DISTINCT listing_id FROM courses WHERE code ILIKE ${department + "%"})`
        );
      }
      if (dist) {
        filterClauses.push(
          sql`listing_id IN (SELECT DISTINCT listing_id FROM courses WHERE ${dist} = ANY(dists))`
        );
      }

      const whereClause =
        filterClauses.length > 0
          ? sql`WHERE rating IS NOT NULL AND ${sql.join(filterClauses, sql` AND `)}`
          : sql`WHERE rating IS NOT NULL`;

      const topEvals = await db.execute<{
        listing_id: string;
        weighted_avg: number;
        term_count: number;
      }>(sql`
        SELECT listing_id, 
          SUM(rating * weight) / SUM(weight) AS weighted_avg,
          COUNT(*) AS term_count
        FROM (
          SELECT listing_id, rating, eval_term,
            CASE WHEN ROW_NUMBER() OVER (
              PARTITION BY listing_id ORDER BY eval_term DESC
            ) <= 2 THEN 1.0 ELSE 0.5 END AS weight
          FROM evaluations
          ${whereClause}
        ) ranked
        GROUP BY listing_id
        HAVING SUM(rating * weight) / SUM(weight) >= ${threshold}
        ORDER BY weighted_avg DESC
        LIMIT ${resultLimit}
      `);

      const rows = topEvals.rows ?? topEvals;

      const enriched = await Promise.all(
        (rows as { listing_id: string; weighted_avg: number; term_count: number }[]).map(
          async (e) => {
            const course = await db
              .select({ code: schema.courses.code, title: schema.courses.title })
              .from(schema.courses)
              .where(eq(schema.courses.listingId, e.listing_id))
              .limit(1);
            return {
              listingId: e.listing_id,
              code: course[0]?.code ?? "Unknown",
              title: course[0]?.title ?? "Unknown",
              weightedAvgRating: Number(e.weighted_avg).toFixed(2),
              termCount: Number(e.term_count),
            };
          }
        )
      );

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ count: enriched.length, courses: enriched }, null, 2),
          },
        ],
      };
    }
  );

  server.registerTool(
    "summarize_course_reviews",
    {
      description:
        "Get the raw student comments and rating for a course so the AI can synthesize a summary. Returns all available comment text. Set topic to 'workload' to return only comments that mention workload (hours per week, problem set time, heavy or light load) plus how many matched out of the total.",
      inputSchema: z.object({
        listingId: z.string().optional().describe("Listing ID"),
        code: z.string().optional().describe("Course code (e.g., 'COS 126')"),
        topic: z
          .enum(["workload"])
          .optional()
          .describe("If 'workload', return only comments that mention workload."),
        term: z
          .string()
          .optional()
          .describe(
            "Specific eval term. If omitted, returns all terms. Term codes: ending in 2=Fall, ending in 4=Spring. 1232=Fall 2022, 1234=Spring 2023, 1242=Fall 2023, 1244=Spring 2024, 1252=Fall 2024, 1254=Spring 2025, 1262=Fall 2025, 1264=Spring 2026 (current)."
          ),
      }),
    },
    async ({ listingId, code, term, topic }) => {
      const termForCodeLookup = term ? Number.parseInt(term, 10) : undefined;
      const resolvedListing = await resolveListingId(db, {
        listingId,
        code,
        term: termForCodeLookup,
      });
      if (!resolvedListing.value) {
        return buildResolutionError(
          resolvedListing.error ?? "Course not found.",
          resolvedListing.options
        );
      }

      const conditions = [eq(schema.evaluations.listingId, resolvedListing.value)];
      if (term) conditions.push(eq(schema.evaluations.evalTerm, term));

      const evals = await db
        .select()
        .from(schema.evaluations)
        .where(and(...conditions));

      if (evals.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No reviews found for listing ${resolvedListing.value}.`,
            },
          ],
        };
      }

      const allComments: string[] = [];
      const termRatings: {
        term: string;
        termName: string;
        rating: number | null;
        commentCount: number;
      }[] = [];

      for (const e of evals) {
        if (e.comments) allComments.push(...e.comments);
        termRatings.push({
          term: e.evalTerm,
          termName: termCodeToName(e.evalTerm),
          rating: e.rating,
          commentCount: e.comments?.length ?? 0,
        });
      }

      const matched =
        topic === "workload" ? allComments.filter((c) => WORKLOAD_PATTERN.test(c)) : undefined;

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                listingId: resolvedListing.value,
                termRatings,
                totalComments: allComments.length,
                ...(matched && { topic, matchedComments: matched.length }),
                comments: matched ?? allComments,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );
}
