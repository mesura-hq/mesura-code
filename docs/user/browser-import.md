# Import browser sessions

Import cookies from another browser into the desktop app's [preview browser](./browser.md) so you can reuse existing signed-in sessions.

## Import a profile

1. Close the source browser.
2. Open **Settings → Browser → Browser profiles → Add profile** and choose a browser under **Import from**.
3. Allow any OS keyring unlock prompt.

This is a one-time copy—later login changes stay separate, and some sites may still require signing in again.

## Platform notes

- **macOS (Safari)**: Requires temporary **Full Disk Access** (grant in System Settings, quit/reopen T3 Code if macOS requires it, then reopen the import wizard). You can revoke Full Disk Access afterward.
- **Windows**: Supports Firefox, Zen, and Helium profiles using standard encryption. Other Chromium browsers use app-bound encryption and cannot be imported.
- Partitioned cookies are skipped on all platforms. Administrators can disable cookie import via [managed policy](./managed-policy.md#other-capabilities).

## Import into the server browser

When the connected environment runs a server browser, the import wizard also lists that
environment's profiles under **Into**, marked **Server browser on** the environment's name. Pick
one to give agents' browser tabs your logins. The desktop app reads the cookies from the source
browser and sends them to the server, so the source browser still has to be closed. The result
shows how many cookies were imported and which sites were skipped.

Some sites, Supabase-based apps among them, keep their login in local storage instead of
cookies. An import cannot carry that over: sign in to those sites once in the server browser.

## Payment sites

**Settings → Integrations → Payment sites** lists domains, one per line, that are never imported
and that agents cannot open. A domain also covers its subdomains. The list starts with common
payment wallets; add a site to protect it, or remove one to allow it. An agent's navigation to one
of these sites is blocked, and the agent has to ask you to continue.
