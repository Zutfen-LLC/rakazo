#!/usr/bin/env python3
"""Emit fixed native-auth stage labels; never reproduce raw logcat lines."""
import re
import sys

STAGES = (
    "local-session-clear-success", "local-session-clear-failure",
    "space-clear-success", "space-clear-failure",
    "saved-server-revoke-success", "saved-server-revoke-failure",
    "account-signout-started", "account-signout-resolved", "account-signout-rejected",
    "navigation-dispatched", "signin-mounted", "signin-focused",
    "signin-ready-no-session", "signin-ready-has-session",
    "signin-root-active", "signin-root-other", "signin-root-unavailable",
    "signin-locale-english", "signin-locale-other",
    "signin-mode-in", "signin-mode-up", "signin-mode-forgot",
    "signin-layout-nonzero", "signin-layout-zero", "app-render-boundary",
)
SNAPSHOT_GROUPS = (
    {"signin-root-active", "signin-root-other", "signin-root-unavailable"},
    {"signin-locale-english", "signin-locale-other"},
    {"signin-mode-in", "signin-mode-up", "signin-mode-forgot"},
    {"signin-layout-nonzero", "signin-layout-zero"},
)
MARKER = re.compile(r"\[NATIVE_AUTH_DIAG\] ([a-z-]+)\r?$")


def receipt(lines):
    observed = set()
    for line in lines:
        match = MARKER.search(line.rstrip("\n"))
        if not match or match[1] not in STAGES:
            continue
        stage = match[1]
        if stage == "account-signout-started":
            observed.clear()
        # Snapshot groups describe their latest state, not every historical state.
        for group in SNAPSHOT_GROUPS:
            if stage in group:
                observed.difference_update(group)
        observed.add(stage)
    return "".join(
        f"{stage}: {'observed' if stage in observed else 'not-observed'}\n"
        for stage in STAGES
    )


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8", errors="replace") as log:
        sys.stdout.write(receipt(log))
