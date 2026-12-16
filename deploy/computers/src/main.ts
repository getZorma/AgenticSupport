import { createDockerClient } from "./docker.ts";
import { createManager, createManagerServer, loadConfig } from "./manager.ts";

let env: ReturnType<typeof loadConfig>;
try {
  env = loadConfig(process.env);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const manager = createManager(createDockerClient(env.socket), env.config);
const server = createManagerServer(manager, env.token);
server.listen(8091, "0.0.0.0", () =>
  console.log(`Manager der Computer lauscht auf Port 8091 (Image ${env.config.image}, höchstens ${env.config.max} Computer)`),
);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
