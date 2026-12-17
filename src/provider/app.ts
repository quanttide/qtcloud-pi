import { Hono } from "hono";
import { AgentManager, AgentNotFoundError } from "./agent-manager.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createApp(manager: AgentManager): Hono {
  const app = new Hono();

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.post("/agents", async (c) => {
    try {
      const agent = await manager.create();
      return c.json(agent, 201);
    } catch (error) {
      return c.json({ error: errorMessage(error) }, 500);
    }
  });

  app.post("/agents/:id/messages", async (c) => {
    const id = c.req.param("id");
    if (!manager.has(id)) {
      return c.json({ error: `Agent not found: ${id}` }, 404);
    }
    const body = (await c.req.json().catch(() => null)) as { message?: unknown } | null;
    const message = body?.message;
    if (typeof message !== "string" || message.length === 0) {
      return c.json({ error: "message is required" }, 400);
    }
    try {
      const upstream = await manager.chat(id, message);
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text();
        return c.json({ error: `Pi server error: ${text}` }, 502);
      }
      const headers = new Headers();
      headers.set("content-type", upstream.headers.get("content-type") ?? "text/event-stream");
      headers.set("cache-control", "no-cache");
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (error) {
      if (error instanceof AgentNotFoundError) {
        return c.json({ error: error.message }, 404);
      }
      return c.json({ error: errorMessage(error) }, 502);
    }
  });

  app.delete("/agents/:id", async (c) => {
    try {
      await manager.delete(c.req.param("id"));
      return c.body(null, 204);
    } catch (error) {
      if (error instanceof AgentNotFoundError) {
        return c.json({ error: error.message }, 404);
      }
      return c.json({ error: errorMessage(error) }, 500);
    }
  });

  return app;
}
