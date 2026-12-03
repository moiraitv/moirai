---
id: scheduling.templates
title: Templates
description: Arrange programs into a reusable day structure.
contextual: true
---

# ![](/icons/calendar-range.svg) Templates

> [!INTRODUCTION]
>
> ## ![](/icons/introduction-template.svg) What is a template?
>
> A template defines how a channel’s 24-hour day is structured using reusable schedule slots. Reuse templates across channels and dates to keep schedules consistent and easy to manage.
>
> ### Templates help you
>
> - ![](/icons/introduction-clock.svg)
>
>   **Plan a nominal day**
>
>   Allocate time across slots without worrying about actual media durations.
>
> - ![](/icons/introduction-eye.svg)
>
>   **Preview resolution**
>
>   See how slots resolve with real media durations and boundary policies.
>
> - ![](/icons/introduction-repeat.svg)
>
>   **Reuse everywhere**
>
>   Use the same template across channels, rotations, and seasons.


In a saved template, **Used by** in the editor title bar lists channel schedules that assign it as a base or conditional template. Direct references do not include every indirectly affected channel.

A ![](/icons/calendar-range.svg) Template divides a nominal day into slots. Each slot starts at an authored time and normally uses one ![](/icons/list-video.svg) Program. ![](/icons/tv-minimal-play.svg) Channel Schedules can reuse the same ![](/icons/calendar-range.svg) Template on many dates or layers.

The Templates list is alphabetical by name, ignoring punctuation and leading “A”, “An”, or “The”, just like Programs and media titles.

![The templates catalog](/screenshots/templates.png)

## Create a Template and add slots

New templates default to **Allow overrun** for **Item start rule**, **Finish left item** for the outgoing boundary **Policy**, and **No Limit** for **Maximum drift**. This lets the current item finish instead of cutting it at the nominal slot end. Added slots copy the selected slot’s item start rule and use these defaults for the new boundary. Existing templates keep their saved settings.

Create the ![](/icons/list-video.svg) Programs you want to use first, then open ![](/icons/calendar-range.svg) Templates and choose **New Template**. Give it a descriptive name, such as “Evening Cinema Day.” A new ![](/icons/calendar-range.svg) Template starts with one slot covering midnight to midnight. Timeline and slot labels use 12-hour time with AM or PM.

1. Select the initial slot and choose its **Program** in the **Selected slot** panel.
2. Choose **Add Slot**. Move over the timeline to choose where to divide an existing slot, then click to place the new boundary. With a keyboard, use the arrow keys to adjust the proposed position and Enter to confirm; Escape cancels.
3. Select the new slot and choose its **Program**. Adding a slot divides the existing time rather than extending the day.
4. Set **Starts** to the exact time you want. You can also drag the boundary between slots on the timeline. The first slot stays at midnight (12:00 AM); each slot ends where the next begins, and the last ends at the following midnight.
5. Repeat for the remaining parts of the day. Switch to **List** if you prefer selecting slots from rows instead of the timeline.

![Template creation editor with three slots, selected-slot controls, and a resolved preview](/screenshots/template-editor.png)

> ![Information](/icons/info.svg) **Program colors are visual identifiers only.** They help you see which ![](/icons/list-video.svg) Program supplies each slot or media item. The color does not indicate priority, playback order, or scheduling behavior.

This example has three slots and preview warnings where the selected movies leave gaps. Adjust the slot rules or filler before relying on the lineup.

To remove a slot, select it and activate **Delete selected slot** twice to confirm the draft change. You cannot remove the final remaining slot. Pending edits, including selected guide artwork, are retained automatically in this browser. Close or reload the editor, then reopen the same Template or New Template to continue. **Add** creates a Template and **Save** commits further changes. **Reset** discards pending edits after confirmation and restores the latest saved values.

## Choose how a slot appears in the guide

![Slot guide title, description, and timing controls](/screenshots/template-slot-guide.png)

Use **Guide artwork (optional)** under **Single block** to choose an image from your computer. PNG, JPEG, and WebP images can be up to 10 MiB and 4096 pixels per dimension. The preview keeps the image’s proportions; the Guide fits it to each listing. Choose **Replace image** to change it or confirm **Remove** to clear it. Artwork changes take effect when you save the template; Reset restores the saved artwork; closing retains pending artwork in this browser. The same image is included in Standard XMLTV for external guide clients.

In the selected slot, use **Guide output → Single block** to show one listing such as “Rock Music” instead of each video. Leave **Guide title** empty to use the slot’s program name, or enter a custom title such as “Rock Music”. Optionally add a description, and choose **Guide timing**:

- **Scheduled boundaries** uses the slot’s scheduled start and end. A slot scheduled for 8–9 stays at 8–9 in the guide even if its content runs 8:02–9:04, or none of its content plays.
- **Include drift** follows the slot’s actual start and finish, including filler and gaps. In that example, the listing runs 8:02–9:04. A completely displaced slot has no listing in this mode.

The resolved schedule preview shows the same guide blocks and timing as the Guide page, including unsaved changes. Hover, focus, or tap a block to see the actual items within it.

Saving these settings immediately updates the Guide page and XMLTV output without changing playback or content selection. **Individual items** is the default and shows each episode or video in the Guide and connected TV apps. **Single block** shows one listing for the whole slot. This choice does not affect playback. Higher-priority schedule layers split the lower slot’s listing; fall-through slots use the lower layer’s settings. Scheduled boundaries take priority over overlapping listings, which are shortened in the guide only.

Hover over a guide block to see a 30-minute zoomed timeline of its actual items, centered near the time under the pointer. Move along the block to inspect another time. The crop keeps the Guide’s item colors and clips items at the displayed time boundaries. Item labels show the source program name, or **Filler** or **Gap** when appropriate.

## Configure what a slot plays

The **Program** choice supplies the content-selection rules for the slot. The adjacent **Edit** button opens that reusable ![](/icons/list-video.svg) Program, so changes can affect other places that use it too.

An [External Media Program](/scheduling/programs#external-media-programs) can supply a video file or a live feed for the slot. A live feed hands off when the slot ends. For an external source, **Tail filler** can fill time left after a video file. Find **Tail filler transitions** below those settings in **Slot filler**. Selecting a library Program again restores the slot’s pre-roll, mid-roll, and post-roll controls.

Choose **No program — fall through** when this part of a layered schedule should leave room for a lower-priority layer (used by ![](/icons/tv-minimal-play.svg) Channel Schedules). This does not provide media by itself; check the resolved preview to see what actually fills the time.

Open **Advanced scheduling behavior** on a slot with a ![](/icons/list-video.svg) Program to configure playback progress, item starts, its outgoing boundary, and filler.

### Playback progress and item starts

![Selected-slot playback progress and item start controls above the graphics and intro and credits disclosures](/screenshots/template-slot-playback.png)

**Playback progress** determines whether selection continues from its saved position (**Continue from saved position**) or starts over for each day's occurrence (**Restart each day**). Continuing resumes where the slot left off, including across days; it does not restart each block at its first episode. A program assigned directly to a channel continues from its saved position automatically.

**Item start rule** determines whether another item may begin near the end of the slot:

- **Require complete fit** only starts an item that fits in the available time.
- **Allow truncation** permits starting an item that may need to be cut short.
- **Allow overrun** permits starting an item that may run beyond the normal slot end.
- **Within drift** uses the configured **Start drift (minutes)** allowance when deciding whether an item may start.

The item start rule and outgoing boundary work together. Allowing an item to start does not guarantee it will play to completion.

### Handle the end of a slot

![Outgoing boundary controls showing policy, maximum drift, and fallback](/screenshots/template-slot-boundary.png)

Real media rarely ends exactly on a slot boundary. Under **Outgoing boundary**, choose how the handoff to the next slot should work:

- **Hard boundary** keeps the handoff at the authored time; content that crosses it may be cut.
- **Finish left item** favors finishing the item in the outgoing slot, subject to the configured drift and fallback.
- **Favor right slot** favors handing over to the following slot, potentially before the nominal boundary.

**Maximum drift** controls how far the handoff may move. The fallback controls what happens when that allowance cannot be honored, such as rejecting an item start or truncating the outgoing item. Use the preview to check the combined effect rather than choosing these settings independently.

### Fill remaining time

![The selected Tail Filler card connected to its override settings](/screenshots/template-slot-filler.png)

Filler can occupy time that the main ![](/icons/list-video.svg) Program cannot fill. Select **Tail Filler** in the timeline or filler type selector to show its settings below the cards. A slot can inherit the ![](/icons/calendar-range.svg) Template or ![](/icons/tv-minimal.svg) Channel tail settings, disable tail, or use a **Slot override** with its own preset and **Source Program**. Disabling tail leaves channel fallback available for any remaining gap.

**Whole Items Only** plays complete clips that fit and can leave a gap if none fits. **Allow Truncation** searches for a complete clip first, then cuts a clip short if needed. Configure **Template default tail filler** when several slots should share the same filler rule. See [Filler presets](/filler/presets) for budgets and fitting behavior.

Under **Selected slot → Advanced scheduling behavior → Slot filler**, find **Transitions for all filler types** below the selected type’s settings. Use **Segment Leave** and **Segment Enter** to apply a graphics preset on either side of a cut into or out of a pre-roll, mid-roll, post-roll, or tail filler block. A break with several filler clips uses these transitions only at its outer edges. Each side can **Inherit** its Template or Channel Schedule setting, use a different preset, or choose **None** to clear the inherited preset.

## Preview and use the Template

![Resolved Template preview with filler ticks, gaps, and preview issues](/screenshots/template-filler-preview.png)

Use the resolved preview to see actual start and finish times rather than relying only on the authored grid. Markers below the preview timeline show the start and duration of each filler break. The legend identifies pre-roll, mid-roll, post-roll, tail, and channel fallback, and you can hover over a tick to see its time range. Warnings call out missing media, invalid durations, and gaps that would otherwise become dead air.

Save the ![](/icons/calendar-range.svg) Template, then assign it through a ![](/icons/tv-minimal-play.svg) [Channel Schedule](/scheduling/channel-schedules). Saving a ![](/icons/calendar-range.svg) Template alone does not assign it to a ![](/icons/tv-minimal.svg) Channel.

Keep templates focused on a reusable daily structure. Date-specific choices belong in channel schedule layers rather than copies of nearly identical templates.

See [Example schedules](/scheduling/example-schedules) for movie channels, genre double features, sitcom rotations, and cartoon lineups.

## Skip intros and credits {#skip-intros-and-credits}

Open **Template defaults → Intro and credits** to set a default for its slots. To change a single slot, use **Selected slot → Advanced scheduling behavior → Intro and credits**. **On-screen graphics** follows the same layout, with Template defaults and a separate override for the selected slot.

Choose **Inherit**, **Skip**, or **Play** independently for **Intro** and **Credits**. Moirai applies choices from the Channel, Channel Schedule, active Template, outer Sequence through the selected child Program, and finally the slot. **Inherit** keeps the preceding choice, and **Play** clears any inherited skip for that section. The starting default is **Play** for both. Programs assigned directly to a Channel Schedule use the Channel and Schedule choices followed by the Program’s choices.

Choose **Segment Leave** to add a graphics preset before a skip cut and **Segment Enter** to add one after it. The two choices inherit independently through the same settings. Choose **None** to clear an inherited choice. If a skip and filler share a cut, the skip preset takes priority on each side where one is selected.

Moirai removes marked sections from library episodes and movies when it generates the schedule. It uses the shorter airtime to fit items and keeps known mid- and post-credit scenes. It can recognize these scenes from named chapters across the files that make up a title or from a marker provider. Filler and External Media play as scheduled.

Moirai uses cached markers first. It can look up missing markers from [Intro/Credit Markers providers](/settings/data-sources#intro-credit-markers) and analyze supported local media. If a marker is unavailable when generation finishes, the section plays in full, and they will be used for the next generation.

## Template default fillers

![The selected Mid-Roll card connected to its Template default settings](/screenshots/template-mid-roll.png)

Under **Template defaults → Template default filler**, select a type in the movie illustration or the type selector:

- **Pre-Roll** plays before each item by default. Choose **Once per slot** for a single intro.
- **Mid-Roll** plays at allowed breaks within an episode or movie.
- **Post-Roll** plays after each item by default. Choose **Once per slot** for an outro that ends at the next scheduled handoff.
- **Tail Filler** fills time left after the slot’s main programming, before the next slot.

Below the selected filler type’s settings, use **Transitions for all filler types** to set **Segment Leave** and **Segment Enter**. **Inherit** uses the Channel Schedule choice for that side. A slot’s choice takes precedence, including when the slot uses its own filler assignment.

In the panel below the filler type cards, check the selected type’s checkbox to enable it, then choose a **Preset** and **Source Program**. The preset sets how much filler to play, and the Source Program chooses the clips. Uncheck the checkbox to remove that template default. Create presets under **Filler**; see [Filler presets](/filler/presets) for budgets and fitting, and [Mid-Roll break conditions](/filler/presets#mid-roll-break-conditions) for choosing breaks.

Each type inherits separately. A programmed slot uses its template default when it inherits filler. If the template has no default for that type, the channel default applies. In the slot’s **Advanced scheduling behavior**, select a type under **Slot filler**, then choose whether to inherit, disable it, or use a **Slot override** with its own preset and source. Unchecking an override returns that type to inheritance; choose **Disabled** to stop inherited filler.

Only the selected type’s settings are shown. Configured gaps appear active; unconfigured gaps remain inactive. The 137-minute movie illustration adjusts timed mid-roll points to the selected preset. Use the resolved preview to check your actual media.

The complete episode or movie, including its per-item pre-roll, mid-roll, and post-roll filler, must satisfy the slot’s item-start and boundary rules. A 20-minute episode with 30 seconds of filler needs 20 minutes 30 seconds to fit. A hard boundary may cut content or filler; a finish-outgoing rule considers the whole airing. The guide shows one episode or movie entry spanning this filler, with individual spans available in its details.

For a bookended block, you would set both rolls to **Once per slot** and choose intro and outro clips as their sources. Moirai starts with the intro, schedules the content in the available time, and reserves enough room for the outro to end at 6 PM. Tail and channel fallback can still fill time before the outro when applicable.

![Template post-roll assignment set to Once per slot](/screenshots/template-slot-roll.png)

Tail filler runs within the time left in the slot and never extends it. Channel fallback filler runs afterward if a gap remains. Disabling tail does not disable channel fallback. Pre-roll, mid-roll, and post-roll apply only to slots with a main Program.
