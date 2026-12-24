# Account limits

Mesura Code can show the current subscription limits of Claude, ChatGPT (read through Codex),
Antigravity and the OpenCode Go plan, in that order.

The Antigravity row needs a Google sign-in in Mesura Code's own Antigravity provider, Antigravity
1.5.22 or newer, and [usage access](./usage.md) allowed, on each environment that should read it.
On Linux, a provider without its own sign-in uses the personal Google sign-in of the `agy` command.
It shows the Gemini and the Claude and GPT allowances that `agy usage` reports. The Gemini app's own
usage page at gemini.google.com meters a different quota, so its numbers do not match this row.

When OpenCode Go rejects a saved key while a newer key for the same plan reads correctly, Mesura
Code forgets the old key and its row. A key that is the plan's only one stays, so you can sign in
again.

Mesura Code also supports the Z.ai GLM Coding Plan, but it is paused for now. Mesura Code does not
read its limits, the panel does not show it, and its saved credentials stay in place.

Hover over the **Usage** button in the sidebar footer to open the limits panel. You can also hold
`Alt+U`. Release the shortcut to close the panel, or press `Escape`. Selecting the Usage button
still opens the Usage analytics page.

On a phone, open the sidebar and hold your finger on the **Usage** button. The panel stays open
after you lift it; touch anywhere outside the panel to close it. A short tap still opens the Usage
page.

The panel opens inside the sidebar itself, above the footer buttons, and pushes the thread list up
while it is open. It is available on the thread list only. The Settings, Usage and Pull requests
pages show a **Back** button in that footer instead, and the panel does not open there.

The panel shows one row for each subscription, not one for each machine. When two environments identify
the same account, their readings become one row, and every window shows the newest of the two. Two
different accounts stay on separate rows, and a row then names the account it belongs to.

Each row shows the reported rolling windows, percentage used, reset countdown, reading age, and
refresh state. Mesura Code updates the readings in the background. A failed refresh keeps the last
valid reading visible, and it does not hide a good reading another machine took of the same account.

Environments read a subscription on their own clock, so the same account can be a few minutes newer
on one machine than on another. The reading age above each row tells you how old its newest number
is.

A provider that is not installed on an environment does not get a row there.

The panel does not show the Codex Spark meter in this first version. Mesura Code still retains that
meter in its account-limit data.

You can change the `usage.peek` shortcut in **Settings** → **Keybindings**. The panel is available in
the desktop and web sidebar. It is not available in the mobile client.
