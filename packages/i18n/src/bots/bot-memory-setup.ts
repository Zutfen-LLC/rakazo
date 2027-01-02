import type { BotMemoryProvisioning } from "@rakazo/contracts";

const messages = {
  none: /* i18n */ { id: "Not set up", message: "Not set up" },
  pending: /* i18n */ { id: "Setting up…", message: "Setting up…" },
  connected: /* i18n */ { id: "Connected", message: "Connected" },
  full: /* i18n */ {
    id: "No Engram seats are free. Free one in Engram, then retry.",
    message: "No Engram seats are free. Free one in Engram, then retry.",
  },
  reconnect: /* i18n */ {
    id: "Engram refused this Space. Reconnect it in Settings › Memory, then retry.",
    message: "Engram refused this Space. Reconnect it in Settings › Memory, then retry.",
  },
  notEntitled: /* i18n */ {
    id: "The Engram account is not active.",
    message: "The Engram account is not active.",
  },
  inactive: /* i18n */ {
    id: "This bot's Engram memory is inactive.",
    message: "This bot's Engram memory is inactive.",
  },
  refused: /* i18n */ {
    id: "Engram did not confirm this bot's identity, so nothing was connected.",
    message: "Engram did not confirm this bot's identity, so nothing was connected.",
  },
  limited: /* i18n */ {
    id: "Engram is limiting new credentials. Try again in an hour.",
    message: "Engram is limiting new credentials. Try again in an hour.",
  },
  unavailable: /* i18n */ {
    id: "Engram did not respond. This bot has no external memory yet.",
    message: "Engram did not respond. This bot has no external memory yet.",
  },
};

export function botMemorySetupMessage({
  status,
  reason,
}: Pick<BotMemoryProvisioning, "status" | "reason">) {
  switch (status) {
    case "none":
    case "pending":
    case "connected":
      return messages[status];
    case "capacity_exhausted":
      return messages.full;
    case "denied":
      if (reason === "grant_invalid") return messages.reconnect;
      if (reason === "agent_inactive") return messages.inactive;
      return reason === "not_entitled" ? messages.notEntitled : messages.refused;
    case "unavailable":
      return reason === "limited" ? messages.limited : messages.unavailable;
  }
}
