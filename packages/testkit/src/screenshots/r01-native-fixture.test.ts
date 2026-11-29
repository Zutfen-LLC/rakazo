import { describe, expect, it } from "vitest";
import {
  R01_BOT_KEY,
  R01_PROVIDER_URL,
  R01_REPLACEMENT_KEY,
  R01_SPACE_KEY,
  r01RuntimeUrl,
  startR01Provider,
} from "./r01-native-fixture.js";

describe("R01 Android fixture boundaries", () => {
  it("refuses non-fixture databases and uses a dedicated non-admin login", () => {
    for (const url of [
      "postgres://rakazo:synthetic@192.0.2.1/r01_android",
      "postgres://rakazo:synthetic@127.0.0.1/rakazo",
      "postgres://postgres:synthetic@127.0.0.1/r01_android",
    ])
      expect(() => r01RuntimeUrl(url)).toThrow();
    const runtime = new URL(
      r01RuntimeUrl("postgres://rakazo:synthetic@127.0.0.1:5433/r01_android"),
    );
    expect(runtime.username).toBe("r01_android_runtime");
    expect(runtime.password).not.toBe("synthetic");
    expect(runtime.port).toBe("5433");
  });

  it("scopes credentials to separate service targets and retains only probe labels", async () => {
    const provider = await startR01Provider();
    try {
      const probe = async (scope: string, key: string) =>
        (
          await fetch(`${R01_PROVIDER_URL}/${scope}/namespaces?limit=1`, {
            headers: { authorization: `Bearer ${key}` },
          })
        ).status;
      expect(await probe("space", R01_SPACE_KEY)).toBe(200);
      expect(await probe("bot", R01_SPACE_KEY)).toBe(401);
      expect(await probe("space", R01_BOT_KEY)).toBe(401);
      expect(await probe("bot", R01_BOT_KEY)).toBe(200);
      expect(await probe("bot", R01_REPLACEMENT_KEY)).toBe(200);
      expect(provider.probes).toEqual([
        "space:space",
        "bot:rejected",
        "space:rejected",
        "bot:original",
        "bot:replacement",
      ]);
      expect(
        (
          await fetch(`${R01_PROVIDER_URL}/bot/ns/ordinary`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${R01_BOT_KEY}` },
          })
        ).status,
      ).toBe(404);
    } finally {
      await provider.stop();
    }
  });
});
