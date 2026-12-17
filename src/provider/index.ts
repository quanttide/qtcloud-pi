import { serve } from "@hono/node-server";
import { AgentManager } from "./agent-manager.js";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const manager = new AgentManager(config);
const app = createApp(manager);

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`qtcloud-pi provider listening on http://localhost:${info.port}`);
});
