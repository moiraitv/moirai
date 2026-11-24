---
id: playback.encoding-profiles
title: Encoding profiles
description: Reuse audio and video settings across channels while keeping Custom settings independent.
contextual: true
---

# Encoding profiles

Open **Playback** in the sidebar and choose the **Encoding Profiles** tab to manage reusable audio and video settings.

Open **Used by** in the editor title bar of a saved profile to see channels linked to it. Channels created with the current default store that profile, so they appear here. Custom encoding is independent of the default. Open a channel from that list to inspect its settings.

![Playback page with tabs for credit templates, encoding profiles, and guide templates](/screenshots/playback-tabs.png)

## Create a profile

Choose **New profile**, give it a distinct name, and configure its video and audio settings. A profile includes resolution, codecs, output frame rate, bitrates and buffers, scaling, bit depth, hardware acceleration, deinterlacing, audio channels, sample rate, and loudness normalization. **Automatic** hardware acceleration lets Moirai select a supported backend for each channel. When viewing or editing a profile, the Acceleration field shows a prediction using the server’s default FFmpeg.

Leave **Output frame rate** blank to use **Auto**, which follows each source’s frame rate. To keep a channel’s output at a fixed rate, enter a whole number such as `8` or a fraction such as `30000/1001`. Rates from 1 through 240 frames per second are supported. Clear the field to return to Auto.

![Encoding profile editor showing video settings and hardware acceleration diagnostics](/screenshots/encoding-profile-editor.png)

Choose **Add** to create a profile or **Save** to commit changes. **Duplicate** starts an independent copy with its own retained draft.

## Use a profile on a channel

Edit a [Channel](/scheduling/channels) and choose the profile under **Encoding profile → Audio and video settings**. The inherited settings remain visible but cannot be edited on that channel. Save the channel to apply the assignment.

Changes saved to a profile apply to every linked channel, using the same playback refresh as editing a channel directly. Active sessions are marked stale when encoding settings change. Use the restart action on Status when you are ready to interrupt viewers. Already buffered video is unchanged.

Profiles only own audio and video settings. Channel numbers, names, logos, groups, schedules, fallback media, subtitle selection and mode, credit templates, fonts, FFmpeg paths, and filter preferences remain channel-specific.

## Keep channel-specific settings

Choose **Custom** to edit audio and video settings independently. Upgrades preserve each existing channel’s profile assignment or Custom settings.

Switching from a profile to **Custom** automatically copies its audio and video values as the starting point for manual changes. Save to keep that choice. Later profile changes no longer affect the channel. To start a Custom configuration from another profile, select that profile first, then choose **Custom**.

## Delete a profile

Open the profile and choose **Delete Encoding Profile**, then confirm in the dialog. Built-in presets cannot be deleted. A custom profile cannot be deleted while selected as the default or used by any channel. Change those channels to another profile or Custom and save them first.

## Built-in presets and the default

![Built-in encoding presets with 1080p selected as the default for new channels](/screenshots/encoding-presets.png)

Moirai includes non-deletable, read-only presets of common broadcast configurations for 480p, 576p, 720p, 1080p, 1440p, and 4K. It also includes a `Camera Passthrough` preset intended for use on external feeds like security cameras that do not need transcoding. Choose **View** to inspect one or **Duplicate** to make an editable custom copy. The view also has a **Duplicate** button at the bottom. Video and audio fields keep their labels inside the field borders. The cards show a description, a **Built-in** badge, and a **Default** badge for the selected default. Duplicating a profile also copies its description. The resolution presets use progressive, square-pixel 16:9 video, H.264 with 8-bit color, AAC stereo at 192 kbps, scaling with padding, and automatic hardware acceleration. These resolution presets are starting configurations; duplicate one to tune its bitrate or codec for your content and server.

![Read-only encoding profile with video settings, hardware diagnostics, and a Duplicate action](/screenshots/encoding-profile-view.png)

| Preset | Resolution  | Video bitrate |
| ------ | ----------- | ------------- |
| 480p   | 854 × 480   | 1,500 kbps    |
| 576p   | 1024 × 576  | 2,000 kbps    |
| 720p   | 1280 × 720  | 4,000 kbps    |
| 1080p  | 1920 × 1080 | 8,000 kbps    |
| 1440p  | 2560 × 1440 | 16,000 kbps   |
| 4K     | 3840 × 2160 | 32,000 kbps   |

**1080p** is the initial default. Choose any preset or custom profile under **Default for new channels** to change it. This selection applies to the new-channel editor and Quick Setup; it never reassigns existing channels. Choose Custom in the channel editor to opt out. A custom profile selected as the default cannot be deleted until you choose another default.

Expand **Hardware acceleration setup and diagnostics** in the video editor to inspect the Automatic encode check. Failures can include missing devices, denied permissions, unavailable encoders, and unavailable drivers. The panel opens automatically when Automatic cannot select a backend. Refer to the **Device mapping and permissions guide** for [hardware acceleration setup instructions](/getting-started/docker#hardware-acceleration).

In a custom profile, set **Copy when compatible** independently for video and/or audio. The remaining settings apply when encoding is needed. Video uses H.264 for incompatible streams, graphics, burned-in subtitles, or a fixed output frame rate that differs from the source rate. Audio uses AAC for unsupported codecs and skips loudness normalization in Copy mode. Test the output in your IPTV player because compatible input codecs and resolutions may vary between scheduled items.

### Camera Passthrough

Select **Camera Passthrough** for a dedicated camera channel to keep compatible video at its native resolution. This can shorten cold tunes, though a player still waits for playable video and the channel’s [startup segments](/scheduling/channels#advanced-playback).

Note: cameras can often stream at low frame rates, which can impact the presentation of Graphics shown on the same channel. Improving the presentation in those scenarios needs an **Output frame rate** configured for the channel's video encoding profile.

![Camera Passthrough profile with video copy and AAC audio](/screenshots/encoding-profile-camera.png)
