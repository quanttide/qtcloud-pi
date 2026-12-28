import { Hono } from "hono";
import { AgentManager, AgentNotFoundError } from "./agent-manager.js";
import { InvalidPathError } from "./sandbox.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createApp(manager: AgentManager): Hono {
  const app = new Hono();

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.get("/sessions", async (c) => {
    const status = c.req.query("status");
    if (status === "expired" || status === "deleted") {
      return c.json({ error: "unsupported status filter" }, 400);
    }
    try {
      const sessions = await manager.listSessions();
      return c.json({ sessions });
    } catch (error) {
      return c.json({ error: errorMessage(error) }, 500);
    }
  });

  app.get("/sessions/:id", async (c) => {
    const id = c.req.param("id");
    try {
      const summary = await manager.getSessionSummary(id);
      if (!summary) {
        return c.json({ error: `Session not found: ${id}` }, 404);
      }
      return c.json(summary);
    } catch (error) {
      return c.json({ error: errorMessage(error) }, 500);
    }
  });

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
    const body = (await c.req.json().catch(() => null)) as { message?: unknown } | null;
    const message = body?.message;
    if (typeof message !== "string" || message.length === 0) {
      return c.json({ error: "message is required" }, 400);
    }
    try {
      const upstream = await manager.chat(id, message);
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text();
        if (upstream.status === 404) {
          return c.json({ error: text || `Agent not found: ${id}` }, 404);
        }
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

  app.put("/agents/:id/files", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as
      | { path?: unknown; content?: unknown }
      | null;
    if (body === null || typeof body.path !== "string" || typeof body.content !== "string") {
      return c.json({ error: "path and content are required" }, 400);
    }
    try {
      await manager.writeFile(id, body.path, body.content);
      return c.body(null, 204);
    } catch (error) {
      if (error instanceof AgentNotFoundError) {
        return c.json({ error: error.message }, 404);
      }
      if (error instanceof InvalidPathError) {
        return c.json({ error: error.message }, 400);
      }
      return c.json({ error: errorMessage(error) }, 500);
    }
  });

  app.get("/agents/:id/files/list", async (c) => {
    const id = c.req.param("id");
    const prefix = c.req.query("prefix") ?? "";
    try {
      const files = await manager.listFiles(id, prefix);
      return c.json({ files });
    } catch (error) {
      if (error instanceof AgentNotFoundError) {
        return c.json({ error: error.message }, 404);
      }
      if (error instanceof InvalidPathError) {
        return c.json({ error: error.message }, 400);
      }
      return c.json({ error: errorMessage(error) }, 500);
    }
  });

  app.get("/agents/:id/files", async (c) => {
    const id = c.req.param("id");
    const filePath = c.req.query("path");
    if (!filePath) {
      return c.json({ error: "path is required" }, 400);
    }
    try {
      const content = await manager.readFile(id, filePath);
      return c.json({ path: filePath, content });
    } catch (error) {
      if (error instanceof AgentNotFoundError) {
        return c.json({ error: error.message }, 404);
      }
      if (error instanceof InvalidPathError) {
        return c.json({ error: error.message }, 400);
      }
      return c.json({ error: errorMessage(error) }, 404);
    }
  });

  app.delete("/agents/:id/files", async (c) => {
    const id = c.req.param("id");
    const filePath = c.req.query("path");
    if (!filePath) {
      return c.json({ error: "path is required" }, 400);
    }
    try {
      await manager.deleteFile(id, filePath);
      return c.body(null, 204);
    } catch (error) {
      if (error instanceof AgentNotFoundError) {
        return c.json({ error: error.message }, 404);
      }
      if (error instanceof InvalidPathError) {
        return c.json({ error: error.message }, 400);
      }
      return c.json({ error: errorMessage(error) }, 500);
    }
  });

  return app;
}
