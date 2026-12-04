import { expect, test } from "@playwright/test";
import { isExpectedFailedRequest } from "./helpers/request-failures";

test("accepts an aborted routines list request", () => {
  expect(isExpectedFailedRequest("/rpc/routines/list", "net::ERR_ABORTED")).toBe(true);
});

test("does not accept other routines list failures", () => {
  for (const error of ["net::ERR_FAILED", "net::ERR_TIMED_OUT", "net::ERR_CONNECTION_REFUSED"])
    expect(isExpectedFailedRequest("/rpc/routines/list", error)).toBe(false);
});

test("does not accept unrelated RPC or mutation aborts", () => {
  expect(isExpectedFailedRequest("/rpc/unrelated/list", "net::ERR_ABORTED")).toBe(false);
  expect(isExpectedFailedRequest("/rpc/routines/create", "net::ERR_ABORTED")).toBe(false);
});

test("continues to accept known stream and account aborts", () => {
  for (const pathname of [
    "/rpc/notifications/subscribe",
    "/rpc/notifications/subscribeCalls",
    "/rpc/me",
    "/rpc/agentSkills/list",
  ])
    expect(isExpectedFailedRequest(pathname, "net::ERR_ABORTED")).toBe(true);
});
