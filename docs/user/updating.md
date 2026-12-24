# Updating Mesura Code

Clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** offer to update it.

Mesura Code publishes no npm package or release archive. Install a matching Mesura Code build on the host. The `t3` package on npm and T3 Code release downloads belong to upstream T3 Code; they do not update this fork.

## Stable updates for Vigilia and Laptop

When a Vigilia stable-update coordinator is connected, the sidebar shows a single **Update** (**Actualizar** in Spanish) button to the right of **Hosts**.

- **One pinned revision**: Clicking the button authorizes the exact displayed revision of `main` for both Vigilia and the paired laptop. Later merges wait for the next explicit click. Sessions without update permission cannot start, cancel, or retry an update.
- **Progress and safe cancellation**: The sidebar status card distinguishes preparation, waiting with the blocking cause, cutover restart, reconnection, rollback, and five-minute deferral. You can cancel while the cutover has not started. Your composer drafts stay saved across reloads.
- **Offline laptop and five-minute deferral**: If the laptop is offline, Vigilia can still update. If a pre-cut blocker remains after five minutes, the host keeps the current version active, keeps the prepared package, and waits for a manual **Retry update**.
- **History and verified recovery**: Open **Settings → About → Update history** to inspect each host's previous and installed revision, per-host pull requests with full titles and links, measured interruption time, per-turn recovery counts (`resumed`, `completed`, `pending`), and supervisor review status. Expand **Show details** to open individual threads, stop an active supervisor review, or retry a pending turn. Unreported measurements or missing recovery reports stay marked unavailable.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track** to switch connected machines together.

- Moving a background service to an older Stable release requires running `t3 update --channel stable --allow-downgrade` on that host.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once Mesura Code starts again on that machine; the setting does not enable automatic startup), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- Other background shells and monitors, such as a dev server and its watchdog, do not wake a thread; it learns about them with your next message.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Changes save to connected environments that support the setting. If one was offline or has a different value, use **Apply to all** in Settings after it connects.
- Updating from V1? Read [Threads from older T3 Code versions](./thread-migration.md).

## Update a connected server

For a Mesura Code host that asks you to install a matching build:

1. Identify the host and client version shown in the notice.
2. Stop the server on that host when you are ready to interrupt its active work.
   For a desktop-hosted server, close the desktop app there.
3. Build and install the matching Mesura Code version on that host. A
   desktop-hosted server needs the matching desktop build. A background service
   needs the matching server build at the location its launcher uses.
4. Restart the desktop app or background service. For a server you start by
   hand, relaunch it with your usual subcommand and options.
5. Reconnect the client. Reload the browser page to load the updated web app.

An **Update the desktop app** instruction refers to the host's desktop app, not
the device from which you connected. Install the matching desktop build there,
then reopen it.

Some installations have a configured update source and offer **Update server**.
Use that action only when the installation provides a Mesura Code update source.
Keep the client open while it updates and reconnects. For a desktop-hosted
server, this can close and relaunch the desktop app on the host. Mesura Code
does not update connected servers silently in the background.

### Upstream T3 Code command-line updates

`t3 update <version>`, `npm install --global t3@<version>`, `npx t3@<version>`
and **Copy update command** apply to upstream T3 Code installations. They
install upstream T3 Code, not Mesura Code. Use the procedure above for this
fork. **Copy relaunch command** does not update an installed `t3` command.

## Update providers

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

Turn on **Automatically update provider CLIs** in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires provider update checks).

## Updates from a phone

Open Mesura Code in the browser on your phone. Use the same
**Settings → Environments** and **Settings → Providers** pages as on a desktop
browser. These controls require a connection and permission to operate the
environment. If the host cannot update remotely, install the matching build on
that host with the procedure above.

After the host restarts, reconnect and reload the browser page. This fork has no
native mobile app to update through the App Store or Google Play.

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names, then reconnect.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client), that a matching Mesura Code build is installed there, and that only one server owns the home directory.
- **Desktop won't start**: Use **Copy details** in the "could not start" window for a bug report, then install a matching or last-working Mesura Code build. If the window reports an incompatible migration history, use the build that last wrote to the database or install a compatible one.
