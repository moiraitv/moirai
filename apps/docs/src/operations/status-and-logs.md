---
id: operations.status
title: Status and logs
description: Check system health and find useful diagnostic details.
contextual: true
---

# Status and logs

The dashboard is the first place to check when viewers report a problem. The summary above **Active channels** shows your library count, configured channels, and IPTV service status. Scroll down for background activity, library health, and data conflicts.

Select a program or template conflict to open the affected resource. If the conflict does not identify a specific resource, Moirai opens its catalog instead.

![The Moirai status dashboard](/screenshots/dashboard.png)

**Now playing** adapts to the current content: movies show their title; shows include the show name, season and episode numbers, and episode name; music videos include artist credits and the song name. Missing metadata is omitted.

An active channel shows connected playback work and can be restarted from its action menu. Restarting interrupts the current stream, so use it only when viewers can tolerate a reconnect.

**Background activity** shows library sync progress, channels whose schedules are being generated, and intro or credit marker work. A schedule pass may show that it is waiting for a worker or checking schedules before a channel appears. Select a library, channel, or media title to open its page.

**Last 10 minutes** shows results for library syncs, schedule runs, and manual marker refreshes. Automatic marker checks share a single row with outcome counts. A check can complete without finding any markers. Choose **Show all** when there are more than five rows. The list keeps up to 100 individual results and starts fresh when the server restarts.

**External source health** lists recently accessed External Media Programs (**Last checked** shows when Moirai last observed the source). **Degraded** means a provider check was inconclusive. **Unavailable** means playback failed or the provider reported an outage.

The **Logs** page presents retained structured server activity. Filter by level or search for the channel, library, request, or error involved. Open an entry for its timestamp and structured context.

Routine successful readiness, playback, and AI generation status checks are omitted to keep the Log readable; failed checks still appear.

Search for **AI generation** to follow a run from start through review or web research to its result. Completed entries show selected and reviewed counts; failed entries show the last stage and a failure category. Prompts, selected titles, provider responses, and API keys are not logged.

![The logs page](/screenshots/logs.png)

Warnings often describe a recovered or degraded condition. Errors indicate work that did not finish. When asking for support, include the relevant message and time, but remove source paths, addresses, or other private values you do not want to share.
