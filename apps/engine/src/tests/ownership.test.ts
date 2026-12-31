// A service acting for one student cannot reach another's data. Needs Postgres
// and Redis; creates its own students, so it does not depend on the seed data.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import * as schema from "../db/schema";
import { closeApp, getApp, STUDENT_TOKEN } from "./setup";

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type Student = { netid: string; userId: number; scheduleId: number; eventId: number };
let app: FastifyInstance;
let ann: Student;
let ben: Student;

async function createStudent(netid: string): Promise<Student> {
  const db = app.db.db;
  const [user] = await db
    .insert(schema.users)
    .values({ email: `${netid}@princeton.edu`, netid, year: 2027 })
    .returning();
  const [schedule] = await db
    .insert(schema.schedules)
    .values({ userId: user.id, term: 1264, title: netid, relativeId: 0 })
    .returning();
  const [event] = await db
    .insert(schema.customEvents)
    .values({ userId: user.id, title: netid, times: {} })
    .returning();
  return { netid, userId: user.id, scheduleId: schedule.id, eventId: event.id };
}

beforeAll(async () => {
  app = await getApp();
  ann = await createStudent("ownertestann");
  ben = await createStudent("ownertestben");
});

afterAll(async () => {
  const db = app.db.db;
  const ids = [ann.userId, ben.userId];
  await db
    .delete(schema.scheduleEventMap)
    .where(inArray(schema.scheduleEventMap.scheduleId, [ann.scheduleId, ben.scheduleId]));
  await db.delete(schema.feedback).where(inArray(schema.feedback.userId, ids));
  await db.delete(schema.customEvents).where(inArray(schema.customEvents.userId, ids));
  await db.delete(schema.schedules).where(inArray(schema.schedules.userId, ids));
  await db.delete(schema.users).where(inArray(schema.users.id, ids));
  await closeApp();
});

function as(netid: string | null, method: Method, url: string, payload?: object) {
  return app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${STUDENT_TOKEN}`,
      ...(netid === null ? {} : { "x-user-netid": netid }),
    },
    ...(payload ? { payload } : {}),
  });
}

/** Every student route, aimed at the given student's data. */
function requests(s: Student): [Method, string, object?][] {
  const schedule = `/api/schedules/${s.scheduleId}`;
  const course = { courseId: "000000-1264" };
  return [
    ["GET", `/api/users/${s.userId}/schedules`],
    ["GET", `/api/users/${s.userId}/events`],
    ["POST", "/api/schedules/", { userId: s.userId, term: 1264, title: "x", relativeId: 1 }],
    ["POST", "/api/events/", { userId: s.userId, title: "x", times: {} }],
    ["POST", "/api/feedback/", { userId: s.userId, feedback: "x" }],
    ["GET", schedule],
    ["PATCH", schedule, { title: "x" }],
    ["GET", `${schedule}/courses`],
    ["POST", `${schedule}/courses`, course],
    ["POST", `${schedule}/courses/bulk`, { courses: [course] }],
    ["PATCH", `${schedule}/courses/${course.courseId}`, { color: 1 }],
    ["DELETE", `${schedule}/courses/${course.courseId}`],
    ["DELETE", `${schedule}/courses`],
    ["GET", `${schedule}/events`],
    ["POST", `${schedule}/events`, { eventId: s.eventId }],
    ["DELETE", `${schedule}/events/${s.eventId}`],
    ["DELETE", `${schedule}/events`],
    ["GET", `/api/events/${s.eventId}/schedules`],
    ["PATCH", `/api/events/${s.eventId}`, { title: "x" }],
    ["DELETE", `/api/events/${s.eventId}`],
    ["DELETE", schedule],
  ];
}

describe("student data", () => {
  test("cannot be reached for another student, or without naming one", async () => {
    for (const [method, url, payload] of requests(ben)) {
      const label = `${method} ${url}`;
      const byAnother = await as(ann.netid, method, url, payload);
      const byNobody = await as(null, method, url, payload);
      const byStranger = await as("nosuchstudent", method, url, payload);
      expect({ label, status: byAnother.statusCode }).toEqual({
        label,
        status: /schedules\/\d|events\/\d/.test(url) ? 404 : 403,
      });
      expect({ label, status: byNobody.statusCode }).toEqual({ label, status: 403 });
      expect({ label, status: byStranger.statusCode }).toEqual({ label, status: 403 });
    }
    const db = app.db.db;
    const schedules = await db
      .select()
      .from(schema.schedules)
      .where(eq(schema.schedules.userId, ben.userId));
    const events = await db
      .select()
      .from(schema.customEvents)
      .where(eq(schema.customEvents.userId, ben.userId));
    expect(schedules.map((s) => s.title)).toEqual([ben.netid]);
    expect(events.map((e) => e.title)).toEqual([ben.netid]);
  });

  test("a netid in the body does not stand in for the ownership check", async () => {
    for (const [method, url, payload] of requests(ben)) {
      if (method === "GET") continue;
      const res = await as(ann.netid, method, url, { ...payload, netid: ann.netid });
      expect({ label: `${method} ${url}`, refused: [403, 404].includes(res.statusCode) }).toEqual({
        label: `${method} ${url}`,
        refused: true,
      });
    }
    const [schedule] = await app.db.db
      .select()
      .from(schema.schedules)
      .where(eq(schema.schedules.id, ben.scheduleId));
    expect(schedule?.title).toBe(ben.netid);
  });

  test("another student's schedule looks the same as a missing one", async () => {
    const theirs = await as(ann.netid, "GET", `/api/schedules/${ben.scheduleId}`);
    const missing = await as(ann.netid, "GET", "/api/schedules/99999999");
    expect(theirs.statusCode).toBe(404);
    expect(theirs.body).toBe(missing.body);
  });

  test("a student cannot attach another's event to their own schedule", async () => {
    const res = await as(ann.netid, "POST", `/api/schedules/${ann.scheduleId}/events`, {
      eventId: ben.eventId,
    });
    expect(res.statusCode).toBe(404);
  });

  test("an update cannot hand an event to another student", async () => {
    await as(ann.netid, "PATCH", `/api/events/${ann.eventId}`, {
      title: "mine",
      userId: ben.userId,
    });
    const [event] = await app.db.db
      .select()
      .from(schema.customEvents)
      .where(eq(schema.customEvents.id, ann.eventId));
    expect(event.userId).toBe(ann.userId);
  });

  test("is available to its owner, whatever the netid's case", async () => {
    expect((await as(ann.netid, "GET", `/api/schedules/${ann.scheduleId}`)).statusCode).toBe(200);
    expect((await as("OwnerTestAnn", "GET", `/api/users/${ann.userId}/events`)).statusCode).toBe(
      200
    );
    expect(
      (
        await as(ann.netid, "POST", `/api/schedules/${ann.scheduleId}/events`, {
          eventId: ann.eventId,
        })
      ).statusCode
    ).toBe(201);
  });
});
