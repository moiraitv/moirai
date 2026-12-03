---
id: libraries.browse
title: Browse and filter media
description: Find indexed media, inspect details, and select items for programs.
contextual: true
---

# Browse and filter media

Open a library to browse its indexed catalog. Search matches titles, plots/descriptions, genres, actors, directors, and parent show, season, artist, or album names. Sorting, date windows, and filters help with larger collections.

Cards show a **Matched** line when metadata other than the title explains the result, such as **Matched Actor · …**, **Matched Plot · …**, or **Matched Album · …**. Hover over a shortened explanation to read it in full.

![Library search results explaining their matching metadata](/screenshots/library-search.png)

Music video libraries browse through **Artists → Albums → Songs**, just as show libraries browse through shows and seasons. Open an artist to see their albums, then an album to see its songs. Use the breadcrumbs or browser Back button to move up. Artist and album cards show how many albums or songs they contain.

Use title sorting with no active filters to browse the hierarchy. Search, filters, and other sort modes show matching songs within the current artist or album.

When browsing by title, select a letter above the catalog to jump to that section. On touch screens, swipe the letter strip sideways to reach additional letters.

![An indexed media library](/screenshots/library-catalog.png)

## Filtering

The filter editor can require a primary genre, include a genre, or exclude a genre and apply facts such as actors, directors, ratings, and dates when those values exist in the source metadata. An empty result means nothing matches the whole active filter; it does not mean the library is empty.

![Filter media editor showing genre controls](/screenshots/library-filters.png)

Common genre aliases share one filter choice. For example, **Sport** and **Sports** appear together as **Sports** after the library's next synchronization. Both spellings match the same genre in filters; your source metadata keeps its original spelling.

Select ![Filter media](/icons/funnel.svg) above the catalog to open these controls, then choose **Apply Filters** to update the results. **Clear All** clears the choices in the filter editor without clearing the main search. The title filter remains title-only and narrows the broad search results.

Enter an **Actor** name and enable **Top 10 only** to match that person only within the first ten cast members (typically referred to as top-billed). Moirai uses billing order if available but falls back to the order in the metadata, which is usually comparable. Leave it off to match any credited appearance.

![Filter media editor with the Actor field and Top 10 only enabled](/screenshots/library-actor-filter.png)

The same filters are available in Quick Setup and program library queries. Each genre has a star for **Primary**, a checkmark for **Has**, and an X for **Doesn’t Have**. **Primary** matches the item’s primary genre; **Has** matches the genre anywhere in its metadata; **Doesn’t Have** excludes items containing that genre. Click the selected button again to clear that rule. Use **Match all** to require every selected rule or **Match any** when one Primary or Has rule is enough. Exclusions are available only with Match all and are cleared when switching to Match any. Each item has one primary genre, so requiring multiple primary genres with Match all produces no matches. The first valid genre listed in the metadata is primary unless an explicit [Moirai NFO marker](/libraries/media-file-naming) overrides it. Release-year and indexed-date filters answer different questions: when the media was released versus when Moirai added it to the catalog.

Use **Duration → From** and **To** to filter by playback length. Enter hours, minutes, and seconds; either end can be left blank or provide both limits include the exact duration entered. Blank components within an entered upper or lower bound count as zero.

Music-video libraries also offer **Artist** and **Album** filters. Artist matches any credited artist or the parent artist; Album matches album metadata or the parent album. Both accept part of a name, ignoring case.

## View Details

Hover over a media card or focus it with the keyboard for a quick preview. On touch-screen devices, use the eye button in the upper-left corner of the card.

Open an item to inspect its artwork, plot, credits, source paths, subtitles, and technical playback details. Missing information usually means it was absent from the NFO file or media probe.

The subtitle inventory shows each track once, with its recorded title (or **Untitled track**), language badge, source, format, physical part for videos split across multiple files, stream number when known, and default, forced, hearing-impaired, or commentary flags. Use these details when choosing a [Channel](/scheduling/channels) or [Program](/scheduling/programs) subtitle title preference. A title and a forced flag are separate facts; Moirai does not infer the flag from the name.

![Indexed media details](/screenshots/media-item.png)

## Intro and Credits

Open **Advanced** in a movie or episode’s file details to see cached **Intro** and **Credits** blocks. Below the timeline, each marker type shows its time ranges and the provider or detection method that found them. A gap between credit blocks can mark footage that plays, such as a post-credit scene.

![The Advanced section showing a shared intro and credits timeline, matching methods, timestamps, and the refresh and clear controls](/screenshots/media-item-markers.png)

Choose **Refresh markers** to look up or detect both types again. Choose **Clear cached intro and credit markers** to remove the cached results. Already scheduled airings keep their cuts.

## Used By

Open **Used by** at the right edge of the item page to see programs that select it directly or currently match it through a library query. **Playing at** lists current and upcoming showings on channel schedules, with channel names and start/end times. Content with pre-roll, mid-roll, or post-roll filler appears once for its full airing, including the breaks. Filler items have their own individual showings.

![Media usage and realized showings](/screenshots/media-item-usage.png)

## Content Selection

Selection mode lets you choose shows, seasons, artists, or albums and add them to a new or existing selected-groups program. For example, open a show, choose **Select groups**, select seasons 1–8, then choose **Add Selected**. Name a new program and leave **Playback order** set to **Sequential** to play only those seasons in episode order. Newly indexed episodes within the selected seasons join automatically.

**Select Page** selects the groups or items on the current page. If a page contains both groups and individual items, choose **Groups** or **Items** in the selection toolbar; changing the kind clears the current selection. The destination dialog only offers compatible programs from the same library, and skips references already selected.

Each catalog card has a **+** control that adds that one item or group to a program without entering selection mode. It uses the same destination dialog as **Add Selected**.

![Library selection mode with two movies selected and the Add Selected, Add All, and Select Page controls](/screenshots/library-selection.png)

**Add All Items** remains available while selecting groups and includes every item beneath the current level, including items on other pages. It adds individual items to a selected-items program. In item selection mode, this action is labeled **Add All** and includes all items matching the current filter recursively. Check the displayed match count before adding a broad selection.
