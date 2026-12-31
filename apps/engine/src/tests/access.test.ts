// Who may call which route. Registers the real routes on a bare Fastify app with
// stub data sources, so it needs no database.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import Fastify, { type FastifyInstance } from "fastify";
import { registerRoutes } from "../app";

const STUDENT_TOKEN = "test-student-token";
const CATALOG_TOKEN = "test-catalog-token";
const PUBLIC = ["/health", "/health/"];
const CATALOG = /^\/(health\/detailed|api\/(courses|sections|instructors|evaluations))/;
const VARS = ["MCP_ACCESS_TOKEN", "ENGINE_API_TOKEN"] as const;
const original = Object.fromEntries(VARS.map((name) => [name, process.env[name]]));

type Method = "GET" | "POST" | "PATCH" | "DELETE" | "HEAD";
const routes: { method: Method; url: string }[] = [];
let app: FastifyInstance;

function restoreEnv() {
  for (const name of VARS) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
}

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.decorate("db", { db: {} } as never);
  app.decorate("redis", null as never);
  app.decorate("supabase", {} as never);
  app.decorate("snatchDb", null as never);
  app.decorate("tigerpathPool", null as never);
  app.addHook("onRoute", ({ method, url }) => {
    for (const m of [method].flat()) routes.push({ method: m as Method, url });
  });
  registerRoutes(app);
  await app.ready();
});

afterAll(() => app.close());

beforeEach(() => {
  process.env.MCP_ACCESS_TOKEN = STUDENT_TOKEN;
  process.env.ENGINE_API_TOKEN = CATALOG_TOKEN;
});

afterEach(restoreEnv);

async function statuses(
  list: { method: Method; url: string }[],
  authorization?: string
): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const { method, url } of list) {
    const res = await app.inject({
      method,
      url: url.replace(/:\w+/g, "1"),
      headers: { "x-user-netid": "testnetid", ...(authorization ? { authorization } : {}) },
    });
    result[`${method} ${url}`] = res.statusCode;
  }
  return result;
}

const all = (list: { method: Method; url: string }[], status: number) =>
  Object.fromEntries(list.map(({ method, url }) => [`${method} ${url}`, status]));

const guarded = () => routes.filter(({ url }) => !PUBLIC.includes(url));
const student = () => guarded().filter(({ url }) => !CATALOG.test(url));

describe("every route", () => {
  test("only basic health is public", async () => {
    expect(guarded().length).toBeGreaterThan(40);
    expect(await statuses(guarded())).toEqual(all(guarded(), 401));
    expect((await app.inject({ url: "/health/" })).statusCode).toBe(200);
  });

  test.each(["Bearer wrong", `Bearer ${STUDENT_TOKEN}x`, `Basic ${STUDENT_TOKEN}`, STUDENT_TOKEN])(
    "rejects authorization %p",
    async (authorization) => {
      expect(await statuses(guarded(), authorization)).toEqual(all(guarded(), 401));
    }
  );

  test.each([undefined, "", " , "])("is refused when the tokens are %p", async (value) => {
    for (const name of VARS) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const authorization of [undefined, `Bearer ${STUDENT_TOKEN}`, "Bearer undefined"]) {
      expect(await statuses(guarded(), authorization)).toEqual(all(guarded(), 503));
    }
  });

  test("a catalog token opens nothing that belongs to a student", async () => {
    expect(await statuses(student(), `Bearer ${CATALOG_TOKEN}`)).toEqual(all(student(), 401));
  });
});

describe("accepted tokens", () => {
  const detailed = (token: string) =>
    app.inject({ url: "/health/detailed", headers: { authorization: `Bearer ${token}` } });

  test("both tokens open catalog routes", async () => {
    expect((await detailed(CATALOG_TOKEN)).statusCode).toBe(200);
    expect((await detailed(STUDENT_TOKEN)).statusCode).toBe(200);
  });

  test("a variable may list several tokens", async () => {
    process.env.ENGINE_API_TOKEN = "old-token, new-token";
    expect((await detailed("old-token")).statusCode).toBe(200);
    expect((await detailed("new-token")).statusCode).toBe(200);
    expect((await detailed("old-token, new-token")).statusCode).toBe(401);
  });

  test("the student token lists MCP tools, and refusals are JSON-RPC", async () => {
    const call = (token: string) =>
      app.inject({
        method: "POST",
        url: "/junction/mcp",
        headers: {
          "content-type": "application/json",
          "accept": "application/json, text/event-stream",
          "authorization": `Bearer ${token}`,
        },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
    const allowed = await call(STUDENT_TOKEN);
    expect(allowed.statusCode).toBe(200);
    expect(allowed.body).toContain("search_courses");
    expect((await call(CATALOG_TOKEN)).json().error.code).toBe(-32001);
  });
});

describe("TigerSnatch routes", () => {
  test.each([
    ["POST", "/snatch/add_to_waitlist/other/123"],
    ["POST", "/snatch/remove_from_waitlist/other/123"],
    ["GET", "/snatch/get_user_data/other"],
  ] as const)("%s %s is refused for another student", async (method, url) => {
    const call = (headers: Record<string, string>) =>
      app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${STUDENT_TOKEN}`, ...headers },
      });
    expect((await call({ "x-user-netid": "testnetid" })).statusCode).toBe(403);
    expect((await call({})).statusCode).toBe(403);
  });
});
