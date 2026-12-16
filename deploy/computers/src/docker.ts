import { request } from "node:http";

/** Antwort der Docker Engine API: Status und JSON-Body (bzw. Text, wenn Docker kein JSON liefert). */
export type DockerResponse = { status: number; body: unknown };

/** Eine Anfrage an die Docker Engine API, Pfad ohne Versionspräfix (es gilt die Version des Daemons). */
export type DockerRequest = (method: string, path: string, body?: unknown) => Promise<DockerResponse>;

/** Docker nicht erreichbar (Socket fehlt, Verbindung abgelehnt, Zeitüberschreitung). */
export class DockerUnreachableError extends Error {}

/** Client für den Docker-Socket, nur mit node:http. */
export function createDockerClient(socketPath: string, timeoutMs = 60_000): DockerRequest {
  return (method, path, body) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string | number> = { host: "docker" };
      if (data !== undefined) {
        headers["content-type"] = "application/json";
        headers["content-length"] = Buffer.byteLength(data);
      }
      const req = request({ socketPath, method, path, headers, timeout: timeoutMs }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", (err) => reject(new DockerUnreachableError(err.message)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = text;
          if (text && /json/.test(res.headers["content-type"] ?? "")) {
            try {
              parsed = JSON.parse(text);
            } catch {
              // Kein gültiges JSON: Text bleibt stehen
            }
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      });
      req.on("timeout", () => req.destroy(new Error(`keine Antwort nach ${timeoutMs / 1000} s`)));
      req.on("error", (err) => reject(new DockerUnreachableError(err.message)));
      req.end(data);
    });
}
