import { serve } from "@hono/node-server";
import { AgentManager } from "./agent-manager.js";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createSessionStore } from "./session-store.js";

const config = loadConfig();
const store = createSessionStore(config);
await store.migrate().catch((err) => console.error("session store migrate failed:", err));
const manager = new AgentManager(config, { store });
const app = createApp(manager);

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`qtcloud-pi provider listening on http://localhost:${info.port}`);
});
