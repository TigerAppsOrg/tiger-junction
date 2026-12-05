import type { McpServer } from "@modelcontextprotocol/server";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { eq, sql, desc, and } from "drizzle-orm";
import * as schema from "../../db/schema.js";
import { termCodeToName } from "../helpers.js";
import { buildResolutionError, resolveListingId } from "../resolvers.js";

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
        "Find the highest-rated courses by recency-weighted average evaluation score. The 2 most recent terms get full weight; older terms are downweighted to 0.5. Optionally filter by department, distribution area, the term a course is offered, and a minimum number of evaluation comments so one small seminar cannot top the list.",
      inputSchema: z.object({
        department: z.string().optional().describe("Department code (e.g., COS)"),
        dist: z.string().optional().describe("Distribution area (e.g., LA, QCR)"),
        term: z
          .number()
          .optional()
          .describe("Only courses offered in this term (e.g., 1274 for Spring 2027)"),
        minComments: z
          .number()
          .optional()
          .describe("Minimum total evaluation comments across all evaluated terms"),
        minRating: z
          .number()
          .optional()
          .describe("Minimum weighted rating threshold (default 4.0)"),
        limit: z.number().optional().describe("Max results (default 20)"),
      }),
    },
    async ({ department, dist, term, minComments, minRating, limit: maxResults }) => {
      const threshold = minRating ?? 4.0;
      const resultLimit = maxResults ?? 20;

      const filterClauses: ReturnType<typeof sql>[] = [];
      if (term !== undefined) {
        // Code and dists are stored per term, so department and distribution
        // must hold for the offering in the requested term itself.
        const offering = [sql`term = ${term}`];
        if (department) offering.push(sql`code ILIKE ${department + "%"}`);
        if (dist) offering.push(sql`${dist} = ANY(dists)`);
        filterClauses.push(
          sql`listing_id IN (SELECT DISTINCT listing_id FROM courses WHERE ${sql.join(offering, sql` AND `)})`
        );
      } else {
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
      }

      const whereClause =
        filterClauses.length > 0
          ? sql`WHERE rating IS NOT NULL AND ${sql.join(filterClauses, sql` AND `)}`
          : sql`WHERE rating IS NOT NULL`;

      const commentClause =
        minComments !== undefined
          ? sql`AND COALESCE(SUM(num_comments), 0) >= ${minComments}`
          : sql``;

      const topEvals = await db.execute<{
        listing_id: string;
        weighted_avg: number;
        term_count: number;
        total_comments: number;
      }>(sql`
        SELECT listing_id,
          SUM(rating * weight) / SUM(weight) AS weighted_avg,
          COUNT(*) AS term_count,
          COALESCE(SUM(num_comments), 0) AS total_comments
        FROM (
          SELECT listing_id, rating, eval_term, num_comments,
            CASE WHEN ROW_NUMBER() OVER (
              PARTITION BY listing_id ORDER BY eval_term DESC
            ) <= 2 THEN 1.0 ELSE 0.5 END AS weight
          FROM evaluations
          ${whereClause}
        ) ranked
        GROUP BY listing_id
        HAVING SUM(rating * weight) / SUM(weight) >= ${threshold}
        ${commentClause}
        ORDER BY weighted_avg DESC
        LIMIT ${resultLimit}
      `);

      const rows = topEvals.rows ?? topEvals;

      const enriched = await Promise.all(
        (
          rows as {
            listing_id: string;
            weighted_avg: number;
            term_count: number;
            total_comments: number;
          }[]
        ).map(async (e) => {
          const listingMatch = eq(schema.courses.listingId, e.listing_id);
          const course = await db
            .select({ code: schema.courses.code, title: schema.courses.title })
            .from(schema.courses)
            .where(
              term !== undefined ? and(listingMatch, eq(schema.courses.term, term)) : listingMatch
            )
            .limit(1);
          return {
            listingId: e.listing_id,
            code: course[0]?.code ?? "Unknown",
            title: course[0]?.title ?? "Unknown",
            weightedAvgRating: Number(e.weighted_avg).toFixed(2),
            termCount: Number(e.term_count),
            totalComments: Number(e.total_comments),
          };
        })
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
        "Get the raw student comments and rating for a course so the AI can synthesize a summary. Returns all available comment text.",
      inputSchema: z.object({
        listingId: z.string().optional().describe("Listing ID"),
        code: z.string().optional().describe("Course code (e.g., 'COS 126')"),
        term: z
          .string()
          .optional()
          .describe(
            "Specific eval term. If omitted, returns all terms. Term codes: ending in 2=Fall, ending in 4=Spring. 1232=Fall 2022, 1234=Spring 2023, 1242=Fall 2023, 1244=Spring 2024, 1252=Fall 2024, 1254=Spring 2025, 1262=Fall 2025, 1264=Spring 2026 (current)."
          ),
      }),
    },
    async ({ listingId, code, term }) => {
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

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                listingId: resolvedListing.value,
                termRatings,
                totalComments: allComments.length,
                comments: allComments,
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
