// src/tests/setup.ts
// Shared test helper — builds the Fastify app once per test file.

import { type FastifyInstance, type InjectOptions } from "fastify";
import { build } from "../app.ts";

export const STUDENT_TOKEN = "test-mcp-token";
process.env.MCP_ACCESS_TOKEN = STUDENT_TOKEN;

let app: FastifyInstance | null = null;

export async function getApp(): Promise<FastifyInstance> {
  if (!app) {
    app = await build({ logger: false });
    await app.ready();
  }
  return app;
}

/** The app as a trusted service sees it when acting for the first seeded student. */
export async function getStudentApp() {
  const app = await getApp();
  return {
    inject: (request: InjectOptions) =>
      app.inject({
        ...request,
        headers: {
          "authorization": `Bearer ${STUDENT_TOKEN}`,
          "x-user-netid": "alice01",
          ...request.headers,
        },
      }),
  };
}

export async function closeApp(): Promise<void> {
  if (app) {
    await app.close();
    app = null;
  }
}
