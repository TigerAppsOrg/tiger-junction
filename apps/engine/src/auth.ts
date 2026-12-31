// src/auth.ts
// Who may call the engine, and for which routes.
//
// The engine is a private backend: every caller is another TigerApps service
// holding a token. There are two levels.
//
//   catalog  Courses, sections, instructors, evaluations. ENGINE_API_TOKEN.
//   student  Anything belonging to a student, plus MCP. MCP_ACCESS_TOKEN. The
//            caller says which student it acts for in `x-user-netid`, so this
//            token goes only to services that verify a Princeton sign-in first.
//
// A student token also opens catalog routes; a catalog token opens nothing else.
// Either variable may hold several tokens separated by commas, to give clients
// their own or to rotate one without downtime.

import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import * as schema from "./db/schema.js";

export type Access = "catalog" | "student";

const TOKEN_VARS: Record<Access, string[]> = {
  catalog: ["ENGINE_API_TOKEN", "MCP_ACCESS_TOKEN"],
  student: ["MCP_ACCESS_TOKEN"],
};

function acceptedTokens(access: Access): string[] {
  return TOKEN_VARS[access]
    .flatMap((name) => (process.env[name] ?? "").split(","))
    .map((token) => token.trim())
    .filter(Boolean);
}

function bearerToken(request: FastifyRequest): string | null {
  const [scheme, token] = (request.headers.authorization ?? "").trim().split(/\s+/, 2);
  return token && scheme.toLowerCase() === "bearer" ? token : null;
}

/** Compares digests, so timing reveals neither a token's length nor its contents. */
function tokensMatch(supplied: string, accepted: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(supplied), digest(accepted));
}

/**
 * Why this request may not proceed, or null when it may. With no token
 * configured nobody is trusted: the answer is 503, never open access.
 */
export function accessError(
  request: FastifyRequest,
  access: Access
): { status: 401 | 503; message: string } | null {
  const accepted = acceptedTokens(access);
  if (accepted.length === 0) {
    request.log.error(`${TOKEN_VARS[access].join(" / ")} not set; refusing ${access} request`);
    return { status: 503, message: "Access is not configured on this server." };
  }
  const supplied = bearerToken(request);
  if (!supplied || !accepted.some((token) => tokensMatch(supplied, token))) {
    request.log.warn({ access, method: request.method }, "Rejected unauthorized request");
    return { status: 401, message: "Unauthorized: missing or invalid bearer token." };
  }
  return null;
}

/** onRequest hook: runs before the body is read or validated. */
export function requireToken(access: Access) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const denied = accessError(request, access);
    if (!denied) return;
    if (denied.status === 401) reply.header("www-authenticate", "Bearer");
    return reply.code(denied.status).send({ success: false, error: denied.message });
  };
}

type OwnedIds = {
  userId?: number;
  scheduleId?: number;
  eventId?: number;
};

/**
 * preHandler hook for student routes: every student, schedule and event named
 * in the path or body must belong to the student in `x-user-netid`. Someone
 * else's schedule or event answers 404, the same as one that doesn't exist.
 */
export async function requireOwner(request: FastifyRequest, reply: FastifyReply) {
  const deny = (status: 403 | 404, error: string) =>
    reply.code(status).send({ success: false, error });

  const header = request.headers["x-user-netid"];
  const netid = typeof header === "string" ? header.trim().toLowerCase() : "";
  if (!netid) return deny(403, "An x-user-netid header is required.");

  // TigerSnatch routes name the student in the path and nothing else, and that
  // student may have no engine account. Only the path counts: a netid in a body
  // is caller-supplied text, and must never stand in for the checks below.
  const { netid: pathNetid } = request.params as { netid?: string };
  if (pathNetid !== undefined) {
    if (pathNetid.toLowerCase() === netid) return;
    return deny(403, "That data belongs to another student.");
  }

  const named = [request.params, request.body].filter(
    (source): source is OwnedIds => typeof source === "object" && source !== null
  );

  const db = request.server.db.db;
  const accounts = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.netid, netid));
  const isOwn = (userId: number) => accounts.some((account) => account.id === userId);
  if (accounts.length === 0) return deny(403, "This student has no engine account.");

  for (const { userId, scheduleId, eventId } of named) {
    if (userId !== undefined && !isOwn(userId)) {
      return deny(403, "That data belongs to another student.");
    }
    if (scheduleId !== undefined) {
      const [schedule] = await db
        .select({ userId: schema.schedules.userId })
        .from(schema.schedules)
        .where(eq(schema.schedules.id, scheduleId));
      if (!schedule || !isOwn(schedule.userId)) return deny(404, "Schedule not found");
    }
    if (eventId !== undefined) {
      const [event] = await db
        .select({ userId: schema.customEvents.userId })
        .from(schema.customEvents)
        .where(eq(schema.customEvents.id, eventId));
      if (!event || !isOwn(event.userId)) return deny(404, "Event not found");
    }
  }
}
