import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createPool } from "@rakazo/db";

export const R01_FOREIGN_EMAIL = "r01-foreign@example.test";
const port = 3112;
export const R01_PROVIDER_URL = `http://127.0.0.1:${port}`;
export const R01_SPACE_KEY = "synthetic-space-memory-key";
export const R01_BOT_KEY = "synthetic-bot-memory-key";
export const R01_REPLACEMENT_KEY = "synthetic-replacement-key";
export const R01_REJECTED_KEY = "synthetic-rejected-key";
const runtimeLogin = "r01_android_runtime";

export function r01RuntimeUrl(admin: string) {
  const url = new URL(admin);
  if (
    url.protocol !== "postgres:" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== "/r01_android"
  ) {
    throw new Error("R01 requires its explicitly named disposable loopback PostgreSQL database");
  }
  if (url.username !== "rakazo") throw new Error("Unexpected R01 fixture migration role");
  url.username = runtimeLogin;
  url.password = randomBytes(24).toString("hex");
  return url.toString();
}

export async function activateR01(admin: string) {
  const pool = createPool(admin);
  try {
    await pool.query("CREATE ROLE r01_android_retired NOLOGIN");
    await pool.query(
      "ALTER DATABASE r01_android SET rakazo.bot_memory_runtime_role TO 'r01_android_runtime'",
    );
    await pool.query(
      "ALTER DATABASE r01_android SET rakazo.bot_memory_legacy_roles TO 'r01_android_retired'",
    );
  } finally {
    await pool.end();
  }
}

/** A closed Supermemory fixture: never forwards requests and never writes key values to evidence. */
export function startR01Provider() {
  const probes: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    const isSpace = path.startsWith("/space/");
    const isBot = path.startsWith("/bot/");
    const auth = request.headers.authorization;
    const credential =
      isSpace && auth === `Bearer ${R01_SPACE_KEY}`
        ? "space"
        : isBot && auth === `Bearer ${R01_BOT_KEY}`
          ? "original"
          : isBot && auth === `Bearer ${R01_REPLACEMENT_KEY}`
            ? "replacement"
            : "rejected";
    if ((isSpace || isBot) && request.method === "GET" && path.endsWith("/namespaces?limit=1")) {
      probes.push(`${isSpace ? "space" : "bot"}:${credential}`);
      response.writeHead(credential === "rejected" ? 401 : 200).end();
    } else if (
      credential !== "rejected" &&
      request.method === "DELETE" &&
      /\/ns\/rakazo%3Adelete-probe%3A/.test(path)
    ) {
      response.writeHead(204).end();
    } else {
      response.writeHead(404).end();
    }
  });
  return new Promise<{ probes: readonly string[]; stop: () => Promise<void> }>(
    (resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () =>
        resolve({
          probes,
          stop: () =>
            new Promise((done) => {
              server.close(() => done());
              server.closeAllConnections();
            }),
        }),
      );
    },
  );
}
