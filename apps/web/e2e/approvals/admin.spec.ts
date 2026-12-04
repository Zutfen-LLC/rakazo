import { expect, test } from "@playwright/test";
import { deferred } from "@rakazo/core/test-async";
import { captureScreenshot, completeOnboarding, makeAdmin, signup } from "../helpers/helpers";

test("server admins can open the admin tools from one page", async ({ page }, testInfo) => {
  await signup(page, `admin-tools-${Date.now()}@rakazo.test`, "password12", "Demo Admin");
  await completeOnboarding(page);
  await page.route("**/rpc/me", (route) => makeAdmin(route, "me"));
  await page.route("**/rpc/bootstrap", (route) => makeAdmin(route, "bootstrap"));
  await page.route("**/rpc/releaseFreshness", (route) =>
    route.fulfill({ json: { json: { latestRelease: "v0.18.0", daysBehind: 21 } } }),
  );
  await page.goto("/admin");

  await expect(page.getByText("This server is 21 days behind v0.18.0.")).toBeVisible();
  await expect(page.getByRole("link", { name: "How to upgrade" })).toHaveAttribute(
    "href",
    "https://rakazo.com/docs/self-host-upgrading/",
  );
  const freeAccess = page.getByRole("link", { name: "Free access" });
  const pluginSubmissions = page.getByRole("link", { name: "Plugin submissions" });
  await expect(freeAccess).toHaveAttribute("href", "/admin/access");
  await expect(pluginSubmissions).toHaveAttribute("href", "/admin/plugins");
  await expect(page.getByRole("link", { name: "Server defaults" })).toHaveAttribute(
    "href",
    "/admin/defaults",
  );

  for (const theme of ["dark", "light"]) {
    await page.evaluate((theme) => localStorage.setItem("rakazo.uiAppearance", theme), theme);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Admin" })).toBeVisible();
    await expect(page.getByText("This server is 21 days behind v0.18.0.")).toBeVisible();
    await captureScreenshot(page, testInfo, `admin-home-${theme}`);
  }
});

test("an admin can retry a failed access check", async ({ page }) => {
  await signup(page, `admin-retry-${Date.now()}@rakazo.test`, "password12", "Demo Admin");
  await completeOnboarding(page);
  let online = false;
  await page.route("**/rpc/me", (route) => (online ? makeAdmin(route, "me") : route.abort()));
  await page.goto("/admin");
  const retry = page.getByRole("alert").getByRole("button", { name: "Retry" });
  await expect(retry).toBeEnabled();
  await expect(page).toHaveURL(/\/admin$/);
  online = true;
  await retry.click();
  await expect(page.getByRole("link", { name: "Free access" })).toBeVisible();
});

test("an admin can retry a failed access check on server defaults", async ({ page }) => {
  await signup(page, `admin-defaults-retry-${Date.now()}@rakazo.test`, "password12", "Demo Admin");
  await completeOnboarding(page);
  let online = false;
  const retryGate = deferred<void>();
  await page.route("**/rpc/me", async (route) => {
    if (!online) return route.abort();
    await retryGate.promise;
    return makeAdmin(route, "me");
  });
  await page.goto("/admin/defaults");
  const retry = page.getByRole("alert").getByRole("button", { name: "Retry" });
  await expect(retry).toBeEnabled();
  await expect(page).toHaveURL(/\/admin\/defaults$/);
  online = true;
  const heading = page.getByRole("heading", { name: "Server defaults", exact: true });
  try {
    await retry.click();
    // Retry disappears during PageLoading, before the access check has completed.
    // Hold that response to prove absence of Retry is not the successful terminal state.
    await expect(retry).toHaveCount(0);
    await expect(heading).toHaveCount(0);
  } finally {
    retryGate.resolve();
  }
  await expect(heading).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/defaults$/);
  await page.unrouteAll({ behavior: "wait" });
});
