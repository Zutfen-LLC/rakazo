#!/usr/bin/env python3
"""Classify fixture auth UI using fixed booleans; never export hierarchy text."""
import sys
import xml.etree.ElementTree as ET

LABELS = {
    "sign-in-title": "Sign in to Rakazo",
    "sign-up-title": "Sign up for Rakazo",
    "welcome-title": "Welcome to Rakazo",
    "welcome-back-title": "Welcome back",
    "create-account-title": "Create your account",
    "reset-title": "Reset your password",
    "check-email-title": "Check your email",
    "email-field": "Email",
    "password-field": "Password",
    "sign-in-action": "Sign in",
    "account-general": "General",
    "sign-out-action": "Sign out",
    "local-session-error": "Could not clear the local session",
    "generic-sign-out-error": "Could not sign out",
}


def receipt(xml):
    try:
        root = ET.fromstring(xml)
    except ET.ParseError:
        return "UI hierarchy available: no\n"
    values = {
        node.attrib.get(attribute, "")
        for node in root.iter()
        for attribute in ("text", "content-desc")
    }
    return "UI hierarchy available: yes\n" + "".join(
        f"{key}: {'observed' if value in values else 'not-observed'}\n"
        for key, value in LABELS.items()
    )


if __name__ == "__main__":
    sys.stdout.write(receipt(sys.stdin.read()))
