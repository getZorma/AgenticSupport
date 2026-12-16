import { createControlServer, runProcess } from "./control.ts";

const token = process.env.COMPUTER_TOKEN ?? "";
const resolution = process.env.COMPUTER_RESOLUTION ?? "1280x800";
const match = /^(\d{3,4})x(\d{3,4})$/.exec(resolution);
if (token.length < 32 || !match) {
  console.error("COMPUTER_TOKEN (mindestens 32 Zeichen) muss gesetzt und COMPUTER_RESOLUTION gültig sein (z. B. 1280x800).");
  process.exit(1);
}
// Shell-Befehle und xdotool sollen das Token nicht erben.
delete process.env.COMPUTER_TOKEN;

const server = createControlServer({
  token,
  allowExec: process.env.COMPUTER_ALLOW_EXEC === "1",
  run: runProcess,
  screen: { width: Number(match[1]), height: Number(match[2]) },
});
server.listen(8700, "0.0.0.0", () => console.log(`Steuer-API lauscht auf Port 8700 (Bildschirm ${resolution})`));
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
});
