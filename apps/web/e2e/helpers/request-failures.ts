export function isExpectedFailedRequest(pathname: string, errorText: string) {
  return (
    errorText === "net::ERR_ABORTED" &&
    (pathname === "/rpc/notifications/subscribe" ||
      pathname === "/rpc/notifications/subscribeCalls" ||
      pathname === "/rpc/me" ||
      pathname === "/rpc/agentSkills/list" ||
      pathname === "/rpc/routines/list")
  );
}
