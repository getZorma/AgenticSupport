import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { createUpdater, createUpdaterServer, type Docker } from "./updater.ts";

const token = process.env.UPDATER_TOKEN ?? "";
const dir = process.env.ZORMA_DIR ?? "";
const image = process.env.ZORMA_UPDATER_IMAGE ?? "";
if (token.length < 16 || !dir.startsWith("/") || !image) {
  console.error("UPDATER_TOKEN, ZORMA_DIR und ZORMA_UPDATER_IMAGE müssen gesetzt sein (setup.sh schreibt sie in die .env).");
  process.exit(1);
}

const docker: Docker = (args) =>
  new Promise((resolve) => {
    execFile("docker", args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ code, stdout, stderr: err && !stderr ? err.message : stderr });
    });
  });

const hasInstaller = (d: string) => {
  try {
    accessSync(join(d, "setup.sh"), constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const server = createUpdaterServer(createUpdater(docker, { dir, image, hasInstaller }), token);
server.listen(8090, "0.0.0.0", () => console.log("Updater lauscht auf Port 8090"));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
