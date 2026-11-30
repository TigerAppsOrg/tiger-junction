// Actions the backend can run against a stored session: read the student's
// current courses, and export a TigerJunction schedule into their plan.

import { type FastifyPluginAsync, type FastifyReply } from "fastify";
import { z } from "zod";
import { handleStellicError } from "./errors.ts";
import type { ExportOutcome } from "../stellic/export.ts";

const weekday = z.enum([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);
const minutes = z
  .number()
  .int()
  .min(0)
  .max(24 * 60);

const exportBody = z.object({
  /** Princeton term code, e.g. 1274 = Spring 2027. */
  term: z.number().int(),
  courses: z
    .array(
      z.object({
        code: z.string().min(1).max(40),
        sections: z
          .array(
            z.object({
              name: z.string().min(1).max(8),
              meetings: z
                .array(
                  z.object({
                    days: z.array(weekday).max(7),
                    start: minutes,
                    end: minutes,
                  }),
                )
                .max(10)
                .default([]),
            }),
          )
          .max(10)
          .default([]),
      }),
    )
    .min(1)
    .max(20),
  decisions: z
    .record(z.string().max(100), z.enum(["replace", "skip"]))
    .optional(),
  prereqDecisions: z
    .record(z.string().max(40), z.enum(["add", "skip"]))
    .optional(),
  only: z.array(z.string().max(40)).max(20).optional(),
});

/** 200 with the outcome when done; 202 { status: "pending", jobId } to poll. */
function sendOutcome(
  reply: FastifyReply,
  jobId: string,
  outcome: ExportOutcome | null,
) {
  if (outcome === null)
    return reply.code(202).send({ status: "pending", jobId });
  return outcome;
}

const actionRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/:netid/courses",
    {
      schema: {
        tags: ["Actions"],
        summary: "Current-semester courses for a student",
      },
    },
    async (req, reply) => {
      const { netid } = req.params as { netid: string };
      try {
        const courses = await app.service.currentCourses(netid);
        return { netid, courses };
      } catch (err) {
        return handleStellicError(err, reply);
      }
    },
  );

  app.post(
    "/:netid/export",
    {
      schema: {
        tags: ["Actions"],
        summary:
          "Export a TigerJunction schedule into the student's Stellic plan (202 while running)",
      },
    },
    async (req, reply) => {
      const { netid } = req.params as { netid: string };
      const parsed = exportBody.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid export request" });
      }
      try {
        const { jobId, outcome } = await app.service.startExport(
          netid,
          parsed.data,
        );
        return sendOutcome(reply, jobId, outcome);
      } catch (err) {
        return handleStellicError(err, reply);
      }
    },
  );

  app.get(
    "/:netid/export/:jobId",
    {
      schema: {
        tags: ["Actions"],
        summary: "Outcome of an export (202 while still running)",
      },
    },
    async (req, reply) => {
      const { netid, jobId } = req.params as { netid: string; jobId: string };
      try {
        const outcome = await app.service.exportStatus(netid, jobId);
        return sendOutcome(reply, jobId, outcome);
      } catch (err) {
        return handleStellicError(err, reply);
      }
    },
  );
};

export default actionRoutes;
