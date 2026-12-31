// src/app.ts
// Builds and returns the Fastify application instance.
// Extracted from main.ts so tests can import `build()` without starting the server.

import Fastify, { type FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import sensible from "@fastify/sensible";
import swagger from "@fastify/swagger";
import swaggerUI from "@fastify/swagger-ui";

import { requireOwner, requireToken } from "./auth.ts";
import healthRoutes from "./routes/health.ts";
import coursesRoutes from "./routes/api/courses.ts";
import sectionsRoutes from "./routes/api/sections.ts";
import schedulesRoutes from "./routes/api/schedules.ts";
import usersRoutes from "./routes/api/users.ts";
import eventsRoutes from "./routes/api/events.ts";
import feedbackRoutes from "./routes/api/feedback.ts";
import instructorsRoutes from "./routes/api/instructors.ts";
import evaluationsRoutes from "./routes/api/evaluations.ts";
import redisPlugin from "./plugins/redis.ts";
import dbPlugin from "./plugins/db.ts";
import supabasePlugin from "./plugins/supabase.ts";
import snatchDbPlugin from "./plugins/snatch-db.ts";
import tigerpathDbPlugin from "./plugins/tigerpath-db.ts";
import snatchRoutes from "./routes/snatch.ts";
import mcpRoutes from "./routes/mcp.ts";

async function registerDocs(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: "3.0.0",
      info: {
        title: "Engine API",
        version: "1.0.0",
        description: "API documentation for the TigerJunction Engine (backend)",
      },
      servers: [{ url: "http://localhost:3000", description: "Local server" }],
      tags: [
        { name: "Health", description: "Health check endpoints" },
        { name: "Courses", description: "Course data endpoints" },
        { name: "Sections", description: "Section data endpoints" },
        { name: "Schedules", description: "Schedule management endpoints" },
        { name: "Users", description: "User-related endpoints" },
        { name: "Events", description: "Custom event endpoints" },
        { name: "Feedback", description: "User feedback endpoints" },
        { name: "Instructors", description: "Instructor data endpoints" },
        { name: "Evaluations", description: "Course evaluation data endpoints" },
        { name: "Snatch", description: "TigerSnatch integration endpoints" },
      ],
    },
  });

  await app.register(swaggerUI, {
    routePrefix: "/docs",
    uiConfig: {
      docExpansion: "full",
      deepLinking: false,
    },
    staticCSP: true,
    transformStaticCSP: (header) => header,
  });

  app.get("/openapi.json", async (request, reply) => {
    const spec = app.swagger && app.swagger();
    if (!spec) {
      return reply.code(500).send({ error: "OpenAPI spec not available" });
    }
    return reply.send(spec);
  });
}

/**
 * Every route the engine serves, grouped by who may call it. `/health/` is the
 * only public one. A new route belongs in one of these groups; the access tests
 * fail on any that answers without a token.
 */
export function registerRoutes(app: FastifyInstance): void {
  app.register(healthRoutes, { prefix: "/health" });

  app.register(async (catalog) => {
    catalog.addHook("onRequest", requireToken("catalog"));
    catalog.register(coursesRoutes, { prefix: "/api/courses" });
    catalog.register(sectionsRoutes, { prefix: "/api/sections" });
    catalog.register(instructorsRoutes, { prefix: "/api/instructors" });
    catalog.register(evaluationsRoutes, { prefix: "/api/evaluations" });
  });

  app.register(async (student) => {
    student.addHook("onRequest", requireToken("student"));
    student.addHook("preHandler", requireOwner);
    student.register(schedulesRoutes, { prefix: "/api/schedules" });
    student.register(usersRoutes, { prefix: "/api/users" });
    student.register(eventsRoutes, { prefix: "/api/events" });
    student.register(feedbackRoutes, { prefix: "/api/feedback" });
    student.register(snatchRoutes, { prefix: "/snatch" });
  });

  // These check the student token themselves, to answer in JSON-RPC.
  app.register(mcpRoutes, { prefix: "/mcp", scope: "full" });
  app.register(mcpRoutes, { prefix: "/princetoncourses/mcp", scope: "princetoncourses" });
  app.register(mcpRoutes, { prefix: "/junction/mcp", scope: "junction" });
  app.register(mcpRoutes, { prefix: "/snatch/mcp", scope: "snatch" });
  app.register(mcpRoutes, { prefix: "/path/mcp", scope: "path" });
}

export async function build(opts?: { logger?: boolean }): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts?.logger ?? true });

  app.register(
    fp(async (app) => {
      await app.register(sensible);
    })
  );

  // The route listing is for development. Production leaves this unset.
  if (process.env.ENABLE_API_DOCS === "true") await registerDocs(app);

  await app.register(dbPlugin);
  await app.register(redisPlugin);
  await app.register(supabasePlugin);
  await app.register(snatchDbPlugin);
  await app.register(tigerpathDbPlugin);

  registerRoutes(app);

  return app;
}
