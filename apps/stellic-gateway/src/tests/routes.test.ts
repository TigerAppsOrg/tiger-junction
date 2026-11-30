import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import type { FastifyInstance } from "fastify";
import { build } from "../app.ts";
import type { ConnectionService } from "../service.ts";
import { ExportBusyError, NotFoundError } from "../service.ts";
import {
  NeedsReconnectError,
  PushNotApprovedError,
  PushPendingError,
  StellicLoginError,
} from "../stellic/errors.ts";

// Routes against a stub service, to check how service outcomes map to HTTP.
let app: FastifyInstance;
const KEY = "test-service-key";
const auth = { authorization: `Bearer ${KEY}` };

const stub = {
  async startConnect(netid: string, password: string) {
    if (password === "wrong") {
      throw new StellicLoginError("CAS login failed: bad credentials");
    }
    return {
      connectionToken: "tok",
      challenge: {
        device: "iPhone",
        verificationCode: "123",
        pushNeeded: true,
      },
    };
  },
  async finishConnect(token: string, netid: string) {
    if (token === "pending") throw new PushPendingError();
    if (token === "expired") throw new PushNotApprovedError();
    if (netid !== "a") throw new NotFoundError("Unknown token");
    return { netid };
  },
  // Exports: netid "a" is connected, "busy" already has one running,
  // "lapsed" must reconnect; any other netid never connected.
  async startExport(netid: string, request: { courses: { code: string }[] }) {
    if (netid === "busy") throw new ExportBusyError();
    if (netid === "lapsed") throw new NeedsReconnectError();
    if (netid !== "a") throw new NotFoundError("No active connection");
    if (request.courses[0].code === "SLOW") {
      return { jobId: "job-1", outcome: null };
    }
    return {
      jobId: "job-0",
      outcome: { needsDecision: true, conflicts: [] },
    };
  },
  async exportStatus(netid: string, jobId: string) {
    if (netid !== "a" || !jobId.startsWith("job-")) {
      throw new NotFoundError("Unknown or expired export");
    }
    return jobId === "job-1" ? null : { needsDecision: false, added: [] };
  },
};

beforeAll(async () => {
  process.env.SERVICE_API_KEY = KEY;
  app = await build({ logger: false, withDataPlugins: false });
  app.decorate("service", stub as unknown as ConnectionService);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe("connect routes", () => {
  test("start returns the push challenge", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/connect/start",
      headers: auth,
      payload: { netid: "a", password: "pw" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      connectionToken: "tok",
      device: "iPhone",
      verificationCode: "123",
      pushNeeded: true,
    });
  });

  test("a CAS failure is a 502 with the reason", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/connect/start",
      headers: auth,
      payload: { netid: "a", password: "wrong" },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().detail).toMatch(/bad credentials/);
  });

  test("finish requires the netid", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/connect/finish",
      headers: auth,
      payload: { connectionToken: "tok" },
    });
    expect(res.statusCode).toBe(400);
  });

  test("finish reports an unapproved push as 202 pending", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/connect/finish",
      headers: auth,
      payload: { connectionToken: "pending", netid: "a" },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: "pending" });
  });

  test("finish reports an expired push as 410 with a message for the student", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/connect/finish",
      headers: auth,
      payload: { connectionToken: "expired", netid: "a" },
    });
    expect(res.statusCode).toBe(410);
    expect(res.json()).toEqual({
      error: "push_not_approved",
      detail: "Your Duo push expired or was declined. Please try again.",
    });
  });

  test("finish succeeds for the matching netid", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/connect/finish",
      headers: auth,
      payload: { connectionToken: "tok", netid: "a" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ netid: "a", status: "active" });
  });

  test("an unknown or mismatched token is a 404", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/connect/finish",
      headers: auth,
      payload: { connectionToken: "tok", netid: "b" },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe("export routes", () => {
  const exportBody = {
    term: 1274,
    courses: [
      {
        code: "COS435",
        sections: [
          {
            name: "L01",
            meetings: [{ days: ["monday", "wednesday"], start: 895, end: 975 }],
          },
        ],
      },
    ],
    decisions: { "COS 435|ORF 245": "replace" },
  };
  const post = (netid: string, payload: unknown, headers = auth) =>
    app.inject({
      method: "POST",
      url: `/actions/${netid}/export`,
      headers,
      payload: payload as object,
    });

  test("need the service key", async () => {
    const res = await post("a", exportBody, {} as typeof auth);
    expect(res.statusCode).toBe(401);
  });

  test("answer with the outcome when it is ready", async () => {
    const res = await post("a", exportBody);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ needsDecision: true, conflicts: [] });
  });

  test("answer 202 with a job id while the export runs, then the outcome", async () => {
    const res = await post("a", { ...exportBody, courses: [{ code: "SLOW" }] });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: "pending", jobId: "job-1" });

    const pending = await app.inject({
      method: "GET",
      url: "/actions/a/export/job-1",
      headers: auth,
    });
    expect(pending.statusCode).toBe(202);
    const done = await app.inject({
      method: "GET",
      url: "/actions/a/export/job-2",
      headers: auth,
    });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toEqual({ needsDecision: false, added: [] });
  });

  test("reject malformed requests", async () => {
    expect((await post("a", { term: 1274, courses: [] })).statusCode).toBe(400);
    expect(
      (
        await post("a", {
          ...exportBody,
          decisions: { "COS 435|ORF 245": "delete-everything" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await post("a", {
          term: 1274,
          courses: [
            {
              code: "COS435",
              sections: [
                {
                  name: "L01",
                  meetings: [{ days: ["someday"], start: 1, end: 2 }],
                },
              ],
            },
          ],
        })
      ).statusCode,
    ).toBe(400);
  });

  test("map connection problems: not connected 404, lapsed 409, busy 409", async () => {
    expect((await post("zz9", exportBody)).statusCode).toBe(404);
    const lapsed = await post("lapsed", exportBody);
    expect(lapsed.statusCode).toBe(409);
    expect(lapsed.json().error).toBe("needs_reconnect");
    const busy = await post("busy", exportBody);
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toBe("export_in_progress");
  });

  test("a job id only answers its own student", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/actions/someone-else/export/job-0",
      headers: auth,
    });
    expect(res.statusCode).toBe(404);
  });
});
