---
id: playback.graphics
title: Channel graphics
description: Build reusable overlays from media, shapes, text, live clocks, and weather.
contextual: true
---

# Channel graphics

Graphics presets add watermarks, animated logos, now-playing information, clocks, or weather forecasts over video. Build a preset from one or more layers, arrange them in the visual editor, and reuse it wherever you need the same design. Channels provide a base assignment; schedules, Templates, Programs, slots, and Filler presets can add, replace, or disable inherited graphics.

Open **Graphics** in the sidebar and select **Graphics Presets**. The built-in collection includes protected examples with looping sample-channel previews. Preview an example to inspect its layers, or duplicate it to make an editable copy. Examples work with bundled media and sample schedule data before you have configured a channel.

![Graphics preset cards showing different overlays on the sample channel](/screenshots/graphics-presets.png)

Transition presets for cuts are also included. **Fade out to black** is available for **Segment Leave** and **Fade in from black** for **Segment Enter**. These built-in presets cover the full picture for up to a quarter second on either side of the cut. Find both selectors under **Intro and credits** and in the filler settings for Channel Schedules, Templates, and individual slots. [Configure cuts and filler in a Template](/scheduling/templates#skip-intros-and-credits).

## Layers

A layer is one element of the design: an image or video, a shape, a block of text, a live clock, or a weather display. Combine layers to build the complete graphic, such as text above a translucent shape with a logo beside it.

Select a layer and use the up and down arrows in the **Layers** toolbar to change its order.

Click the eye at the right of a layer to hide its artwork, or click the slashed eye to show it again. You can still select and edit a hidden layer in the list. The draft preview updates immediately. Click **Save** to apply the visibility change to the preset gallery and on-air graphics.

![Graphics preset editor with the Programme Subtitle layer hidden in the list](/screenshots/graphics-editor.png)

### Common settings

The **Layout** group controls placement and appearance. YAML field names are included here and in the layer-specific tables for reference when using the source editor.

| Setting | YAML field | Purpose and values |
| --- | --- | --- |
| Layer name | `name` | Optional editor label, up to 80 characters. It does not appear in the video. |
| Eye toggle | `hidden` | Set `true` to hide the layer. Omit the field or set `false` to show it according to its timing. |
| Anchor | `anchor` | The point on the layer used to align it with the frame, source picture, or another layer. Choose one of the nine positions below. |
| Horizontal and vertical margins | `horizontalMargin`, `verticalMargin` | Signed offsets from the frame or source anchor, from −100% to 100%. At an edge, a positive value moves inward and a negative value moves outward. Along a centered axis, positive moves right or down and negative moves left or up. Attached layers use their own offsets. |
| Width | `width` | Set the size to 1–100% of the output width. Leave blank to use the original width where available. Clock layers require 4–25%. |
| Height | `height` | Set the shape or weather box height to 1–100% of the output height. Leave a shape's height blank to keep its proportions. |
| Opacity | `opacity` | Overall transparency, from 0% invisible to 100% opaque. Fades and any transparency in the artwork also affect the result. |
| Align | `withinSource` | Enable **Align within source picture** to place the layer inside the active picture when the output has padding, such as letterbox bars. Use `true` in YAML. |
| Rotation | `rotation` | Clockwise rotation around the object’s center, from −180° to 180°. Omitted means 0°. Available for media, shapes, and text. |
| Anchor to | `attachment` | Place the layer relative to another layer rather than the frame or source. Available for media, shapes, and text. |
| Visibility and timing | `timing` | Keep a shown layer visible, show it once per item or slot, or repeat it. Clock layers use `always` timing. |

The nine anchors are `top_left`, `top_center`, `top_right`, `center_left`, `center`, `center_right`, `bottom_left`, `bottom_center`, and `bottom_right`.

### Move, resize, and rotate

Drag a layer in the editable preview to move it. You can cross the center or move artwork partially outside the frame with any anchor. The final video shows only the part inside the frame. Media, text, and clocks resize proportionally with their corner handles. Shapes, weather, and custom layers also have side handles for independent width and height changes. Each cursor shows the direction of its handle, even on a rotated layer. Resize by dragging an edge or corner toward or away from its opposite side. The editor keeps the selected anchor and adjusts the margins or attachment offsets within their allowed ranges.

For media, shapes, and text, drag the circular handle to rotate around the object’s center. Press **Escape** during a gesture to restore the previous position or size. With a handle focused, use the arrow keys to adjust it, or hold **Shift** for a larger step. The numeric layout controls offer the same adjustments without dragging.

### Anchor one layer to another

An attachment keeps a layer aligned with another layer as its size or position changes. Under **Anchor to**, choose a target layer, choose the attached layer’s **Anchor** and the **Target anchor**, then set the offsets.

For example, to place text inside the left side of a shape:

1. Put the shape behind the text in the layer list.
2. Select the text and choose the shape under **Anchor to**.
3. Set both **Anchor** and **Target anchor** to **center left**.
4. Set **Horizontal offset** to `4` and **Vertical offset** to `0`.

The text is vertically centered on the shape’s bounds, with a gutter equal to 4% of the shape’s width. It retains its own size and rotation.

| Attachment field | Purpose | YAML Example |
| --- | --- | --- |
| `layerId` | ID of the target layer in the same preset | `layerId: 2cd52ff4-16dc-4349-9000-166b643d1031` |
| `anchor` | Alignment point on the target | `anchor: center_left` |
| `offsetX` | Horizontal offset, −100 to 100% of the target width. Positive moves right. | `offsetX: 4` |
| `offsetY` | Vertical offset, −100 to 100% of the target height. Positive moves down. | `offsetY: 0` |

Attachments use the target’s rectangular bounds after scaling, skew, and rotation, including parts outside the picture. A target retains its bounds while hidden or faded out. Layers can form attachment chains in any draw order, but cannot refer to themselves, missing layers, or create a cycle. Media, shapes, and text can be attachment targets. Reassign dependent layers before removing a target. If a target has no measurable content, such as empty text, its attached layers are omitted for that item and a warning explains why.

### Visibility and timing

Media, shape, text, weather, and Custom Layers offer these visibility modes:

| Mode | Behavior |
| --- | --- |
| **Always** | Visible throughout the playout item. |
| **Once per playout item** | Choose **Media Start**, **Media End**, **Intro Start**, **Intro End**, **Credits Start**, or **Credits End**. |
| **Once per slot** | Choose **Start** to wait for a delay after the first primary video begins, or **End** to begin before the last primary video ends. |
| **Periodic** | Repeat a fade, hold, and fade-out cycle using a content or wall clock. |

A playout item is the piece of content currently being delivered. **Media Start** and periodic **Content** timing count again from the start of each physical piece. **Media End** uses the last scheduled frame of the video across splits, including when the schedule cuts it short. **Wall clock** follows broadcast time across items, which is useful for graphics that appear at regular clock intervals.

For a graphic ten seconds before a video's scheduled end, you'd choose **Media End** and set **Start before end (ms)** to `10000`. For a music-video block closer, choose **Once per slot → End** with the same offset. The slot clock follows elapsed broadcast time and its graphics appear only over primary videos. A graphic can continue across two videos in that slot. If the requested start is outside the video or block, the appearance is skipped. An appearance still on screen at the end of its video or block is cut there.

Intro and credits references use the first detected start or last detected end for an indexed movie or episode. **Delay (ms)** counts forward from a start, and **Start before end (ms)** counts back from an end. These offsets follow the video across inserted breaks. For example, choose **Credits Start** with a delay of `0` to begin fading in as the credits begin. Assigning a preset with these references queues missing marker detection for future use. The layer stays hidden until a usable marker is available. If playback skips the chosen boundary or cuts out the requested start, the layer stays hidden for that airing.

![Visibility and timing controls set to once per slot, starting ten seconds before the end](/screenshots/graphics-timing.png)

| Timing field | Applies to | Purpose and YAML Example |
| --- | --- | --- |
| `mode` | All modes | `always`, `once`, or `periodic`, for example `mode: once`. |
| `anchor` | Once, optional | Omit for **Media Start**. Use `item-end`, `intro-start`, `intro-end`, `credits-start`, `credits-end`, `slot-start`, or `slot-end` for another reference. |
| `phase` | Once, periodic | A delay after the start, the lead time before the end, or the offset within a repeating cycle. `phase: 3000` is three seconds. |
| `fade` | Once, periodic | Duration of each fade. `fade: 500` gives a half-second fade in and a half-second fade out. |
| `hold` | Once, periodic | Time at full configured opacity between fades. `hold: 4000` holds for four seconds. |
| `clock` | Periodic | `content` restarts with each item; `wall` stays aligned to broadcast time. |
| `frequency` | Periodic | Length of a complete cycle. `frequency: 60000` repeats every minute. |
| `cutoff` | Periodic, optional | Stop starting new appearances after this much time into the item. `cutoff: 180000` stops new appearances after three minutes. |

Timing values are whole milliseconds, up to 86,400,000. Fades must be at least 1 ms and no longer than the hold. Periodic phase must be less than the cycle length, and the hold plus both fades must fit inside one cycle. Cycle length and cutoff must be positive. Each layer supports up to 4,096 periodic appearances per original playout item.

When several or fast-repeating overlays would create too many fades for one playback run, Moirai can divide eligible items into shorter runs. Switching runs can briefly reconnect a live RTSP feed. Moirai keeps live HLS items, items with animated overlays, and items on channels that convert subtitles in one run. If the fades cannot fit, Moirai skips some periodic overlays and shows a warning under **On-screen graphics** in the channel editor. Weather readings can update within a live item.

## Weather layers

Add a named weather source under [Settings → Data Sources](/settings/data-sources#weather-sources). Then add a **Weather** layer to a preset, select the source, and enter the location’s latitude and longitude. Choose **Current Conditions** or **Daily Forecast**. For a forecast, choose the first and last days, from today through seven days ahead in the location’s time zone.

Choose imperial or metric units and select the readings to show. Temperature, wind, gusts, precipitation, precipitation type, sunrise, and sunset can be shown alongside condition artwork. Current conditions can also include feels-like temperature, humidity, pressure, and visibility.

Sunrise and sunset use the weather location’s local time. When that location uses a different time zone from the server, the reading includes a short zone label such as `MST` or `PDT`.

Select **Precipitation** to show the provider’s reported rain or snowfall. Mixed conditions show each available measurement with its own label. A forecast also shows precipitation probability when available. Some providers report a single precipitation amount or rate, which appears without a rain or snow label.

Use **Layout style** to arrange the readings and artwork inside the Weather layer's box. Moirai centers the configured graphic and scales it proportionally to the nearest pair of box edges. Each style keeps the artwork anchored as conditions change.

Secondary readings reflow based on the layout and available space. For Current Conditions, the temperature and artwork stay prominent as more readings are enabled, and the attribution sits in the lower-left of the weather box. Turning off a reading frees its space. Turning on a reading reserves a slot so the layout stays steady when its value changes or is temporarily missing. Matching forecast days share a reading grid so their rows align.

- **Adaptive** wraps forecast days into rows that fit the box. Current Conditions places the artwork beside the temperature and condition, with secondary readings grouped below the temperature.
- **Broadcast** keeps the forecast in one row. Each day shows the condition below the day heading, stacked highs and lows, and additional readings below. Current Conditions places the condition under the artwork and left-aligns the temperature and **Feels Like** next to it. When other readings are selected, they appear with icons and extra space to the right of the divider.
- **Lower Third** uses a shallow horizontal strip with inline highs and lows and thin dividers between forecast days. Current Conditions puts **Feels Like** directly under the condition and groups the other selected readings on the right.
- **Side Rail** keeps current-condition readings in one centered column under the artwork and temperature. Each forecast day places the artwork under the day heading, with temperatures and the condition alongside it.
- **Today Focus** gives the first selected forecast day a larger area beside the remaining days. In Current Conditions, the artwork and temperature lead, with quieter secondary readings to the right.
- **Corner Card** puts the artwork and temperature side by side, with a compact grid below for the selected readings. Forecasts show up to four days per row.

A droplet marks rain or a general precipitation amount, and a snowflake marks snowfall. Positive amounts below a tenth of the displayed unit appear as `<0.1`.

Enable **Align within source picture** to position a Weather layer relative to the active picture when the channel adds padding. For Plex and Jellyfin playback, Moirai uses the selected video track’s indexed dimensions for each file.

Under **Attribution**, use **Show attribution logo** and **Show attribution link** to control the provider credit independently. Both are on by default. In YAML, set `weather.showAttributionLogo` or `weather.showAttributionLink` to `false` to hide that item. The credit uses the layer’s transparent canvas, so add a Shape behind the Weather layer if you want a backdrop. See the [WeatherKit attribution requirements](https://developer.apple.com/weatherkit/#attribution), [Open-Meteo license](https://open-meteo.com/en/license), and [OpenWeather attribution requirements](https://openweathermap.org/faq#license).

In the Graphics gallery, the two presets **Current Conditions** and **Seven-Day Forecast** provide an example of what's possible with this layer type. Both bundled presets use the built-in **Sample Weather** source, which labels the readings **Sample Weather** on air. To put real weather on air, duplicate a preset and change its weather source to your configured source.

![Weather forecast in a selected Graphics editor box](/screenshots/graphics-weather.png)

Choose **Hide**, **Weather Unavailable**, or **Show Last Known** under **When Data Is Unavailable**. A fallback can take effect when the configured refresh interval or the provider’s expiry passes. **Show Last Known** can keep a cached reading on screen (an **As of** label appears once the reading’s age reaches the data source’s **Refresh interval**). **Hide** applies to the Weather layer. The bezel, badges, and captions follow their own timing and opacity. If the source is missing or needs credentials, check the warning in the channel editor under **On-screen graphics**.

Weather is cached and reused so long as it is fresh for the requested video frame. Moirai prepares still images for on-air and upcoming weather layers ahead of tune-in when readings and layout are ready. For faster tuning, the weather artwork may start as a still image and begin moving once its animation is ready. If rendering falls behind, the artwork can hold a frame briefly before continuing. If weather shows as unavailable, look for **Weather unavailable during playout** in Logs to see which cutoff or missing reading caused the fallback.

## Custom layers {#custom-layers}

Open **Graphics → Custom Layers** and choose **New Custom Layer**. Name the layer, edit its JavaScript, and choose **Test Layer** to preview the draft with sample channel and program data. After saving, open a preset and choose **Add layer → Add Custom** to select the saved layer. Each preset placement has its own size, position, opacity, and timing. Editing the shared script updates every preset that uses it. Remove those references before deleting the shared layer.

![Custom Layer editor with a rendered sample next to Test Layer](/screenshots/graphics-custom-layer.png)

Choose **Duplicate** to start a new layer with the same script and settings. Enter any required request headers for the copy, then choose **Add**. Choose **Save** when editing an existing layer.

Reload the editor’s URL to recover your draft in the same browser. The browser saves script and layer settings locally. If you entered a different endpoint URL or request headers, re-enter those fields after reload or choose **Use original URL and headers** before saving or testing.


![Custom Layer tiles with a sample preview, settings badges, and Edit and Duplicate buttons](/screenshots/graphics-custom-layers.png)

Your script must define a synchronous `render(context, response)` function that returns one SVG string. The context includes the [channel and schedule values](#channel-and-schedule-placeholders), `refreshAt` in Unix milliseconds, `timeZone` as the broadcast time zone, and `refreshLocalTime` as a display label such as `09:30 PST`. The label uses the configured broadcast time zone and the offset in effect at `refreshAt`. During playback the channel and program values come from the original playout item. Escape dynamic text before putting it in SVG markup.

```js
function render(context, response) {
	const label = String(context.channel.name)
		.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
	return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 100">'
		+ '<rect width="640" height="100" rx="12" fill="#103C36"/>'
		+ '<text x="24" y="65" font-size="44" fill="white">' + label + '</text></svg>';
}
```

Use static shapes, paths, text, gradients, and local clip paths. Use SVG presentation attributes such as `fill` and `font-size`. Moirai converts the SVG to a transparent image and fits it inside the layer box while preserving its proportions.

**Security consideration.** Moirai runs the script in a QuickJS sandbox inside a disposable worker. The native SVG decoder runs in that worker with the Moirai service account’s system permissions. Review scripts you copy from elsewhere before testing or saving them.

To use live data, enter one **Endpoint URL**. Moirai passes the successful GET response as `{ status, text }` or passes `null` if the endpoint is blank. Use HTTPS for a public service. Turn on **Allow LAN access** for a private endpoint. Enter private authentication values under **Request headers (JSON)**. After a backup restore, re-enter headers marked **Needs credentials**.

Choose **Interval** to refresh at a regular cadence. The default is 60 seconds, and you can set it from 15 seconds to 60 minutes. Choose **On appearance** to keep one image for each scheduled appearance. An always-visible layer counts as one appearance per playout item. Moirai prepares upcoming images when the channel's schedule is ready, including at startup and while nobody is watching.

If an update is still in progress, tuning or playback can use the last available image from the same program item. An **Interval** layer switches when the replacement is ready to display. An **On appearance** layer that starts with the previous image keeps it for that appearance. Buffered video can show the change a little later.

Under **When a refresh fails**, choose **Hide** or **Keep last image**. The second option can keep a matching image from the same item for up to two minutes past its refresh deadline or the end of its previous appearance. Check **On-screen graphics** in the channel editor for a refresh warning.

## Media layers

Use a media layer for an existing logo, image, or looping animation. Choose an asset from the **Media** picker, which shows thumbnails, or choose **Upload** beside it to add your own. The same uploaded asset can be used in multiple layers and presets.

| Media type | Supported files | Notes |
| --- | --- | --- |
| Still image | PNG, JPEG, WebP | Use artwork with transparency when the background should remain visible. Animated WebP is not supported. |
| Animated image | APNG, GIF | Plays as a looping overlay. APNG is also recognized when the file has a `.png` extension. |
| Looping video | WebM, MP4 | Use a supported video codec: H.264, HEVC, VP8, VP9, or AV1. Maximum duration is 60 seconds. |

For transparent video, upload a VP8 or VP9 WebM with an alpha channel. Moirai limits the lossless playback copy to 128 MiB. If that copy is too large, export a shorter or lower-resolution WebM with alpha in your video editor, then use **Upload media** to apply the new file to the layer.

Uploads are limited to 32 MiB and 3840 × 2160 pixels. Images also have decoding limits; animated images can contain up to 240 frames, and large animations may need to be reduced further to fit those limits.

The layer-specific YAML field is `assetId`, the UUID of an uploaded or built-in asset. Select an asset in the visual editor and switch to YAML to see its ID. Files are managed by Moirai; enter an asset ID rather than a path or URL.

Expand **Manage assets** beneath the workspace to upload or remove media and fonts. An asset referenced by a saved preset cannot be deleted until those references are removed. Bundled example assets are protected.

## Shape layers

Use shapes for lower-third backgrounds, tabs, accent lines, and other artwork you want to keep editable. Choose a rectangle, rounded rectangle, ellipse, or line, then adjust its geometry and paint settings.

| Setting | YAML field inside `shape` | Purpose and values |
| --- | --- | --- |
| Type | `primitive` | `rectangle`, `roundedRectangle`, `ellipse`, or `line`. |
| Width | `width` | Source width, 1–1920 pixels, before the layer’s percentage scaling. |
| Height | `height` | Source height, 1–1080 pixels, before percentage scaling. |
| Radius | `radius` | Rounded-rectangle corner radius, 0–540 pixels. Use `0` for other shapes. |
| Fill | `fill` | Solid interior color in six-digit hex, for example `'#18344A'`. Retained in YAML when a gradient is active. |
| Fill mode | `gradient` | Choose Solid, Linear gradient, or Radial gradient for a closed shape. Omit `gradient` in YAML for a solid fill. |
| Stroke | `stroke` | Outline or line color, for example `'#FFFFFF'`. |
| Stroke width | `strokeWidth` | 0–64 pixels. Zero hides a closed shape’s outline; lines use at least 1 pixel. |
| Skew X | `skewX` | Horizontal skew, −40° to 40°. Optional; defaults to 0°. |
| Skew Y | `skewY` | Vertical skew, −40° to 40°. Optional; defaults to 0°. |

Skew controls are in **Layout**, beside **Rotation**. Scaling, skew, and rotation affect the shape’s bounds and any layers attached to it.

### Gradient fills

Choose **Linear gradient** under **Fill mode** to fade in one direction, or **Radial gradient** to fade from the center outward. The radial fade stretches with the shape and reaches the edge color and opacity at the top, bottom, and sides.

Select a marker below the gradient strip to edit that stop’s color and opacity. Click the strip where you want a new stop, or use **Add stop** to place one in the widest gap. Drag an intermediate marker between its neighbors or enter its **Position (%)**. You can also focus a marker and use the left and right arrow keys. The end markers stay at 0% and 100%. To delete an intermediate stop, select it and press **Remove stop** twice.

| Field inside `shape.gradient` | Purpose | YAML Example |
| --- | --- | --- |
| `mode` | Set to `radial` for a center-to-edge fade. Omit for a linear fill. | `mode: radial` |
| `angle` | Required for linear fills, 0–360°. At 90° the gradient runs left to right. At 0° it runs bottom to top. Omit for radial fills. | `angle: 90` |
| `start.color` | Start or center color in six-digit hex | `color: '#000000'` |
| `start.opacity` | Start or center opacity, 0–100% | `opacity: 60` |
| `end.color` | End or edge color in six-digit hex | `color: '#000000'` |
| `end.opacity` | End or edge opacity, 0–100%. Use 0 to fade into the video. | `opacity: 0` |
| `stops` | Optional list of up to 16 intermediate stops. Each entry has a `position` from 1 to 99 in whole percentages, a six-digit hex `color`, and an `opacity` from 0 to 100%. List positions in strictly increasing order. | `stops: [{position: 40, color: '#000000', opacity: 60}]` |


## Text layers

A text layer displays authored text, schedule information, or a mixture of both. Enter text in **Text or Liquid template** and use **Insert Liquid field** to search by field name or description and insert a placeholder. Placeholders use Moirai’s Liquid syntax, such as <code v-pre>{{ now.title }}</code>. Templates can contain up to 4,096 characters, including line breaks, expressions, and style tags.

### Channel and schedule placeholders

The selected preview channel and live playback use committed schedule data. The sample channel uses the Alpine example data shown below. `now`, `next`, and `upcoming` follow the Guide’s listings. With **Single block**, the entire block is one listing and `next` advances to the listing after it. The editor follows the elapsed-time slider. Live titles update at the start of each playout item, including a new physical part.

| Field | What it contains | Liquid example | Example output |
| --- | --- | --- | --- |
| `channel.name` | Selected channel’s name | <code v-pre>{{ channel.name }}</code> | Moirai TV |
| `channel.number` | Selected channel’s number as text | <code v-pre>{{ channel.number }}</code> | 12 |
| `now` | Current Guide listing, or null when there is no listing | <code v-pre>{% if now %}On air{% endif %}</code> | On air |
| `next` | First upcoming Guide listing, the same as `upcoming[0]` | <code v-pre>{{ next.title }}</code> | Mountain Rescue |
| `upcoming` | Up to eight upcoming Guide listings in chronological order | <code v-pre>{{ upcoming.size }}</code> | 2 |
| `now.title`, `next.title`, `upcoming[0].title` | Title from the channel’s guide template, falling back to the listing title | <code v-pre>{{ now.title }}</code> | The Alpine Expedition |
| `now.subtitle`, `next.subtitle`, `upcoming[0].subtitle` | Subtitle from the channel’s guide template, or null if omitted | <code v-pre>{{ now.subtitle }}</code> | A journey through the high Alps |
| `now.start`, `next.start`, `upcoming[0].start` | Listing start as ISO 8601 | <code v-pre>{{ now.start }}</code> | `2026-01-01T14:00:00Z` |
| `now.finish`, `next.finish`, `upcoming[0].finish` | Listing end as ISO 8601 | <code v-pre>{{ now.finish }}</code> | `2026-01-01T14:30:00Z` |
| `now.startTime`, `next.startTime`, `upcoming[0].startTime` | Scheduled start as `HH:mm` in the broadcast time zone | <code v-pre>{{ upcoming[0].startTime }}</code> | `14:30` |
| `airings.now`, `airings.next`, `airings.upcoming` | The same fields for individual main airings, even within a Single Block | <code v-pre>{{ airings.next.title }}</code> | Mountain Rescue |

Titles and subtitles follow the channel’s assigned [guide template](/playback/guide-templates), or the default template when none is assigned. To instead reference individual airings regardless of the guide template, change `now.title` to `airings.now.title` and `next.title` to `airings.next.title`.

### Program metadata placeholders

Use [Metadata](/scheduling/programs#guide-and-graphics-metadata) fields from a Program’s **Guide and Graphics** section in any graphics text layer. The field picker includes `showcase_actor` as an example. Replace that key with your own field name.

| Liquid example | What it shows |
| --- | --- |
| <code v-pre>{{ program.metadata.showcase_actor }}</code> | The field for the clip actually playing, including filler |
| <code v-pre>{{ now.program.metadata.showcase_actor }}</code> | The field for the current Guide listing, including its slot’s Program for a block |
| <code v-pre>{{ next.program.metadata.showcase_actor }}</code> | The field for the next Guide listing |
| <code v-pre>{{ airings.next.program.metadata.showcase_actor }}</code> | The field for the next individual main airing |

Each airing resolves its own fields. Fields from a Sequence are inherited, and a child’s field takes precedence. The sample preview supplies example actor names. A channel preview uses the fields on its committed airings. Missing fields render as blank text. Changes apply when graphics are next prepared.

### Raw media placeholders

`media` describes the clip actually playing, including filler. `now.media`, `next.media`, and `upcoming[n].media` describe the media associated with a Guide listing. Blocks have empty media fields. Use `airings.now.media` or `airings.next.media` for the underlying main airings. Values come from the committed catalog snapshot. A catalog lookup supplies missing snapshots and newly available fields that older snapshots did not capture. Unavailable text and numbers are null, and unavailable lists are empty.

| Field on each media object | What it contains | Liquid example | Example output |
| --- | --- | --- | --- |
| `title` | Catalog item title | <code v-pre>{{ now.media.title }}</code> | The Alpine Expedition |
| `subtitle` | Compatibility field; ordinary library items have no reliable raw subtitle source | <code v-pre>{{ media.subtitle }}</code> | Blank |
| `kind` | Catalog item type | <code v-pre>{{ media.kind }}</code> | episode |
| `seriesTitle` | Parent series title for an episode | <code v-pre>{{ now.media.seriesTitle }}</code> | The Alpine Expedition |
| `seasonNumber` | Episode’s season number | <code v-pre>{{ now.media.seasonNumber }}</code> | 1 |
| `episodeNumber` | Episode’s starting number | <code v-pre>{{ next.media.episodeNumber }}</code> | 2 |
| `episodeEndNumber` | Last episode number for a multi-episode item | <code v-pre>{{ now.media.episodeEndNumber }}</code> | 4 |
| `year` | Catalog release year | <code v-pre>{{ media.year }}</code> | 2026 |
| `releaseDate` | Catalog release date | <code v-pre>{{ media.releaseDate }}</code> | `2026-01-01` |
| `description` | Catalog synopsis | <code v-pre>{{ next.media.description }}</code> | A rescue team crosses the Alps. |
| `durationSeconds` | Catalog item duration in seconds | <code v-pre>{{ now.media.durationSeconds }}</code> | 1800 |
| `originalTitle` | Imported original title | <code v-pre>{{ media.originalTitle }}</code> | Die Alpenexpedition |
| `edition` | Movie edition | <code v-pre>{{ next.media.edition }}</code> | Director’s Cut |
| `genres`, `primaryGenre` | Genre names and the primary genre name | <code v-pre>{{ media.genres \| join: ', ' }}</code> | Adventure, Drama |
| `tags` | Catalog tags | <code v-pre>{{ media.tags \| join: ', ' }}</code> | Mountains, Rescue |
| `certification`, `rating`, `userRating` | Content certification, catalog rating, and user rating | <code v-pre>{{ media.certification }}</code> | PG |
| `cast` | Cast entries in billing order, each with `name` and `role` | <code v-pre>{{ media.cast[0].name }}</code> | Ana Rivera |
| `directors`, `writers` | Lists of credited directors and writers | <code v-pre>{{ media.directors \| join: ', ' }}</code> | Alex Chen |
| `studios`, `countries` | Lists of studios and countries | <code v-pre>{{ media.studios \| join: ', ' }}</code> | Alpine Pictures |
| `artist`, `artists` | First artist and list of all credited artists on a music video | <code v-pre>{{ media.artists \| join: ', ' }}</code> | Indigo Coast, Ava Reed |
| `album` | Music video’s indexed album | <code v-pre>{{ media.album }}</code> | Night Signals |
| `trackNumber`, `discNumber` | Music video’s track and disc numbers | <code v-pre>{{ media.trackNumber }}</code> | 4 |

During attached filler, `airings.now` continues to identify the main airing while `media` identifies the filler clip. The editor shows a status message at schedule gaps or unavailable positions and keeps the real channel name and number. A committed gap can still have a Guide listing, such as a Single Block or a no-programming listing.

Missing values print blank. Use `default` for a fallback or a conditional to hide a line when its value is absent.

```liquid
Now playing: {{ now.title | default: media.title }}
{% if now.subtitle %}{{ now.subtitle }}{% endif %}
Up next: {{ next.title | default: 'Schedule to be announced' }}
```

For a music-video overlay, use `media` to show the song and its credits even when it plays as filler.

```liquid
{{ media.title }}
{{ media.artists | join: ', ' }}
{% if media.album %}{{ media.album }}{% endif %}
```

For a movie, append the edition when it is available. Use `map: 'name'` to display cast names as a list.

```liquid
{{ media.title }}{% if media.edition %} · {{ media.edition }}{% endif %}
{{ media.cast | map: 'name' | join: ', ' }}
```

For an episode, use `now.media` to keep the episode details visible during its attached filler.

```liquid
{{ now.media.seriesTitle }}
{% if now.media.episodeNumber %}S{{ now.media.seasonNumber }}E{{ now.media.episodeNumber }} · {% endif %}{{ now.media.title }}
```

To list several upcoming airings, loop over `upcoming`. This example shows at most three:

```liquid
{% for airing in upcoming limit: 3 %}{{ airing.startTime }} {{ airing.title }}{% unless forloop.last %} · {% endunless %}{% endfor %}
```

### Text styling and fonts

The first entry under **Styles** is the base style for the layer. It applies wherever the text has no named style tag. Set the font, size, color, bold, and italic controls there to change the overall appearance.

For emphasis within the same layer, enter a style name and choose **Add style**. The new style starts with the current base settings and can then be edited independently. Select text in the template and choose **Apply to selected text**, or type matching tags yourself:

```liquid
[label]NOW PLAYING[/label]
{{ now.title }}
```

This uses the named style `label` only for “NOW PLAYING”; the title uses the base style. Each named style has its own settings rather than inheriting later base-style changes. Metadata is escaped before style tags are interpreted, so a title containing brackets cannot change the graphic’s formatting. Unknown or mismatched tags appear as literal text.

| Style field | Purpose | YAML Example |
| --- | --- | --- |
| `size` | Required text size, 8–192 | `size: 42` |
| `color` | Required six-digit hex color | `color: '#FFFFFF'` |
| `fontId` | Optional UUID of a managed font. Omit for **System Sans**. | `fontId: 11111111-1111-4111-8111-111111111111` |
| `bold` | Optional bold text | `bold: true` |
| `italic` | Optional italic text | `italic: true` |

In YAML, `style` contains the base style and `styles` contains up to 12 named styles. Names must start with a lowercase letter and may contain lowercase letters, digits, underscores, or hyphens, up to 32 characters. For example, `styles: { label: { size: 42, color: '#8DE7FF', bold: true } }` defines the tag used above.

Upload TTF or OTF fonts through **Manage assets**, then select one in the style’s **Font** control. Select the font visually and switch to YAML to find its `fontId`; replace example IDs with a real uploaded font. Native server installations need Fontconfig to validate font uploads.

## Clock layers

A clock layer displays a rounded badge with bold `HH:mm:ss` digits. It follows Moirai’s configured broadcast time zone and advances during playback, including across midnight and daylight-saving changes. Use this layer for a live clock rather than writing a fixed time into a text layer.

Choose its anchor, margins, width, and overall opacity under **Layout**. Clock width is required and ranges from 4–25% of the output width. The badge keeps its proportions when resized.

| Clock setting | YAML field | Purpose and YAML Example |
| --- | --- | --- |
| Digit color | `badge.color` | Six-digit hex text color, for example `'#FFFFFF'`. |
| Background color | `badge.background` | Six-digit hex badge color, for example `'#0B1F35'`. |
| Background opacity | `badge.backgroundOpacity` | Badge transparency from 0–100%, for example `90`. This leaves digit opacity unchanged. |

A shown clock runs continuously and uses frame or source placement. Clock layers cannot rotate, attach to another layer, or serve as an attachment target. In YAML, use `timing: { mode: always }` and omit `rotation` and `attachment`.

Gallery clocks use a deterministic sample time that advances in the looping clip. A selected-channel preview derives the displayed time from the chosen schedule position.

## Create or duplicate a preset

1. Open **Graphics** and choose **New Graphics Preset**, or choose **Duplicate** on an existing card. You can also open a protected example with **Preview** and choose **Duplicate** in its footer.
2. Enter the preset’s name in the title bar. In the **Layers** toolbar, choose **+**, then **Add media**, **Add shape**, **Add text**, **Add clock**, or **Add weather**.
3. Name and arrange the layers. Adjust their settings, drag or resize them on the canvas, and set visibility timing where needed.
4. Use **Preview channel** to choose the sample channel or one of your channels. Move the **Elapsed time** slider to inspect another position. A real channel supplies its committed schedule labels to the editable canvas; the sample channel uses the bundled mountain image and Alpine schedule.
5. Choose **Preview** to render a frame with the playback engine. The frame uses the selected channel’s scheduled video, or the mountain still for the sample channel. A progress overlay keeps the current picture and controls in place. Choose **Edit** to return to direct manipulation.
6. Choose **Add** for a new preset or **Save** for an existing one. **Reset** restores the starting draft after confirmation. The browser keeps recoverable edits so you can close or reload the editor and resume. When recovery is unavailable, closing offers to commit or discard the changes, or keep editing.

For a real channel, elapsed time is measured from the start of the reference airing selected from its committed schedule. When the selected Program uses a live HLS or RTSP feed, **Preview** captures a current frame from that feed and uses the selected elapsed time for graphics timing. An external video file uses the frame at the selected position. Preview positions without playable main video cannot produce a rendered frame. Choose another position or channel if a gap or unavailable video prevents rendering.

### Inspect template values

Choose **Inspect values** beside **Elapsed time** to see what Liquid can read at the selected position. Compare **Playing clip**, **Guide listings**, and **Individual airings** to see which value a template will use. The panel shows all fields, including custom Program metadata. Search by field path or value to narrow the list. **Blank** means the field contains an empty string. **Missing** means there is no value. Use a row’s copy button to copy the Liquid expression to the clipboard. During a schedule gap, Guide listing values may still be available.

### Preview rendering

For periodic wall-clock graphics, enable **Show wall-clock layers outside their scheduled times** to inspect their placement even when they would normally be hidden. Turn it off to check the actual visibility at the selected time.

The renderer retries a busy response once after one second. Other failures show guidance on the canvas and leave **Retry** in the same position as **Preview**. Changing the draft, channel, or elapsed time cancels the previous preview request. If playback cannot prepare an assigned graphic, the underlying video continues and a graphics warning identifies the problem.

If a preview error includes a request ID, look it up in **Logs**. The entry includes what failed and can identify the affected layer by its number in the editor.

### Assign the preset

For a channel-wide graphic, edit a channel in **Channels**, expand **On-screen graphics**, choose the preset, and save. Choose **No graphics** to remove the channel assignment. Saving a preset alone does not assign it to any channel.

Schedules, Templates, Programs, slots, and Filler presets can modify the graphics they inherit:

| Choice | Result |
| --- | --- |
| Inherit | Keep the inherited graphics. |
| **Add to inherited graphics** | Place the selected preset above the inherited graphics. |
| **Replace inherited graphics** | Use only the selected preset at this level. |
| **No graphics** | Clear the inherited graphics at this level. |

Use a Program assignment for its content, or a slot assignment for just one placement. For a branded break, assign graphics on the Filler preset or its source Program. The main Program’s graphics stay with the main content; text assigned to the filler source or break can describe that filler clip.

![Filler preset with an added animated corner graphic](/screenshots/filler-graphics-assignment.png)

Saved presets cannot be deleted while assigned, and referenced assets cannot be removed. Reassign or clear their uses first. After you clear a transition, its preset stays in use until the remaining scheduled cuts have played or the schedule replaces them. Protected examples can be previewed and duplicated, but not changed or deleted.

### Schedule a full-screen interstitial

For a bumper or promo that interrupts the video, add the clip to a media library and include it in a [Program](/scheduling/programs). Create a [pre-roll, mid-roll, or post-roll Filler preset](/filler/presets), then assign it in the [channel schedule](/scheduling/channel-schedules) and choose that Program as its source. Pre-roll plays before the main content, mid-roll during breaks, and post-roll after it. Add a graphics assignment to the break if the clip also needs an overlay.

## Edit YAML directly

Choose **YAML** in the editor header to edit or copy the same draft used by **Visual** mode. Both modes validate the same preset format. Invalid source stays in the editor with diagnostics; fix it before saving or returning to visual editing. Visual changes preserve comments where the YAML structure permits.

A document contains `version: 1` and a `layers` list. YAML lists layers from back to front, the reverse of the visual layer list. Common settings and each layer type’s fields are described above.

| Field | Requirement | YAML Example |
| --- | --- | --- |
| `version` | Required format version; use `1` | `version: 1` |
| `layers` | Required ordered list, up to eight layers | `layers: []` |
| `id` | Required unique UUID for each layer in the preset | `id: 2cd52ff4-16dc-4349-9000-166b643d1031` |
| `kind` | Required layer type: `media`, `shape`, `text`, `clock`, or `weather` | `kind: text` |

Every layer also requires `anchor`, `horizontalMargin`, `verticalMargin`, `opacity`, `withinSource`, and `timing`. `name`, `hidden`, `rotation`, `attachment`, and percentage `width` are optional, with the clock restrictions described above. Media requires `assetId`; shape requires `shape`; text requires `text` and `style`; clock requires `width` and `badge`. Shape geometry requires all fields except `gradient`, `skewX`, and `skewY`. Both gradient modes require `start` and `end` stops and accept optional intermediate `stops`. Linear also requires `angle`, and radial requires `mode: radial`. Each text style requires size and color; bold, italic, and font are optional.

Duplicate an example and switch to YAML for a complete working definition. The following example puts styled text over a rounded navy background, using a layer attachment to maintain the gutter:

```yaml
version: 1
layers:
  - id: 2cd52ff4-16dc-4349-9000-166b643d1031
    name: Background
    kind: shape
    anchor: bottom_left
    horizontalMargin: 4
    verticalMargin: 5
    opacity: 90
    withinSource: true
    timing: { mode: always }
    shape:
      primitive: roundedRectangle
      width: 960
      height: 160
      fill: '#18344A'
      stroke: '#FFFFFF'
      strokeWidth: 0
      radius: 12
  - id: 2cd52ff4-16dc-4349-9000-166b643d1032
    name: Title
    kind: text
    anchor: center_left
    attachment:
      layerId: 2cd52ff4-16dc-4349-9000-166b643d1031
      anchor: center_left
      offsetX: 4
      offsetY: 0
    horizontalMargin: 0
    verticalMargin: 0
    width: 40
    opacity: 100
    withinSource: true
    timing: { mode: always }
    style:
      size: 42
      color: '#FFFFFF'
    styles:
      label:
        size: 28
        color: '#0CD9B4'
        bold: true
    text: |
      [label]NOW PLAYING[/label]
      {{ now.title | default: media.title }}
```

The preset’s title is edited separately in the titlebar; it is not a field in this YAML document. Asset and font references use managed IDs. Unsupported fields, raw file paths, remote URLs, and playback-engine expressions are not part of the authoring format.
