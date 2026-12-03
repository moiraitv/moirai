---
id: settings.data-sources
title: Data Sources
description: Connect data providers for content selection, schedule markers, and graphics.
contextual: true
---

# Data Sources

Open **Settings → Data Sources** to configure [AI Providers](/settings/ai#ai-provider) for content selection, intro and credit marker lookups for schedules, and weather sources for channel graphics.

## Intro/Credit Markers {#intro-credit-markers}

When an airing is set to [skip intros or credits](/scheduling/templates#skip-intros-and-credits), Moirai checks IntroDB.app first for missing markers. TheIntroDB.org is enabled as a second source by default and accepts an optional account API key for higher lookup limits. Leave the key blank to keep a saved key, or select **Remove saved API key** to return to anonymous lookups.

For Plex, Jellyfin, and Emby shows, synchronize the library to import the series IDs used for marker lookups. If the series listing fails during a sync, Moirai keeps the saved IDs for shows it already knows and continues syncing episodes. When the marker providers have no match, Moirai can check embedded chapters and analyze files it can read under an on-disk library’s **Scan root** or through a media server’s [folder mapping](/libraries/managing-libraries).

Local visual credit detection requires text spread across the frame. When local analysis finds only subtitle-like text, Moirai keeps that part of the video.

Moirai only sends the identifiers, episode numbers, and runtime needed to find matching timestamps.

## Weather Sources {#weather-sources}

1. Choose **New Weather Source**, select a type, and enter a name that will be easy to recognize in Graphics.
2. Enter the provider details and choose a refresh interval between 2 and 60 minutes. The default is 60 minutes, though the provider may expire a result sooner.
3. Enter coordinates under **Test location** and choose **Test Connection** to check which readings are available.
4. Choose **Add**, then select the new source in a [Weather layer](/playback/graphics#weather-layers).

Moirai can start loading readings up to an hour before scheduled weather appears on an enabled channel so that it's ready immediately upon tune-in. Channels using the same source and location share a refresh. Closer to airtime, Moirai may refresh sooner if the provider's reading expires.

![Named weather sources in the Data Sources tab](/screenshots/data-sources-weatherkit.png)

**WeatherKit** uses an Apple Developer Team ID, Service ID, Key ID, and private key. Create a [WeatherKit service identifier and private key](https://developer.apple.com/help/account/capabilities/create-a-services-identifier-and-private-key-for-weatherkit/), then paste the key or upload the downloaded `.p8` file.

**NOAA** uses the U.S. National Weather Service. Enter a contact email for its API requests. Moirai looks up the forecast grid and nearby observation stations from each layer’s coordinates. Enter a grid such as `OTX/194,72` or a station identifier if you want to override discovery. Coverage and reported readings vary by location.

**Open-Meteo** provides current conditions and forecasts from today through seven days ahead. Choose **Public (non-commercial)** for keyless access or **Commercial** to enter an [Open-Meteo customer API key](https://open-meteo.com/en/pricing).

**OpenWeatherMap** provides current conditions and forecasts from today through seven days ahead. Enter an API key with an [OpenWeather One Call 4.0 subscription](https://openweathermap.org/api/one-call-4). Moirai requests current conditions and the daily forecast separately, so one refresh can use two calls from your allowance. The daily forecast shows rain and snow totals when available and labels hourly rates with `/h`.

Both sources include sunrise and sunset when those events occur. Attribution is shown by default. The Weather layer’s attribution controls let you hide the link or logo when your use permits it. See the [Open-Meteo license](https://open-meteo.com/en/license) and [OpenWeather attribution requirements](https://openweathermap.org/faq#license).

**Custom** sends one GET request to an HTTPS endpoint. Put `{latitude}` and `{longitude}` in the path or query to pass the layer’s coordinates. Use **Allow this exact LAN origin** to reach a private network destination. Plain HTTP requires a LAN destination. Enter private headers as a JSON object if the endpoint requires authentication. Leave the field blank to keep saved headers for the same origin, or enter `{}` to clear them.

Custom parsers receive the response text and a context with `latitude`, `longitude`, `zone` (the location’s time zone), and `now` (Unix milliseconds). Define `parseCurrent(text, context)` to return `{ readings }`, `parseDaily(text, context)` to return `{ days }`, or both. Return up to eight unique forecast days. Each day has a location-local `date` in `YYYY-MM-DD` format. You can supply `asOf` and `expiresAt` in either result as Unix milliseconds. If you omit `expiresAt`, Moirai uses two hours after the fetch as the source’s expiry. Parsers can read only the supplied response and context.

The **JavaScript parser** field starts with an example of both return formats and every supported reading. It reads current conditions from the root of the JSON response or its `current` object, and forecasts from `daily.days`. Adapt the field names and units to your endpoint, then use **Test Connection** to see the normalized readings.

```js
function parseCurrent(text, context) {
	const data = JSON.parse(text);
	return {
		readings: {
			temperature: data.temperature_c,
			wind: data.wind_kmh,
			condition: 'rain',
			conditionLabel: 'Light rain',
			daylight: data.is_daylight,
		},
	};
}
```

Moirai will convert units for display based on configuration, but return units from a custom parser must be metric. Use Celsius for temperature, km/h for wind and gust, degrees for wind direction, metres for visibility, and hectopascals for pressure. Use millimetres for `rainAmount`, `snowAmount`, or generic `amount`, and millimetres per hour for `rainRate`, `snowRate`, or generic `rate`. Supply separate rain and snow fields when the source reports them for the same period. Use fractions from 0 to 1 for humidity and chance, and Unix milliseconds for sunrise and sunset. Supported `condition` values are `clear`, `partly-cloudy`, `overcast`, `rain`, `snow`, `mixed`, `thunderstorms`, `fog`, `smoky`, `blowing-dust`, `windy`, `hurricane`, `hail`, `extreme-cold`, and `extreme-heat`.

Moirai calculates missing sunrise and sunset readings from the Weather layer’s coordinates for the current date and each forecast date. Set `daylight` to `true` for daytime artwork or `false` for nighttime artwork. If a Custom reading omits it, Moirai chooses artwork using the sun’s position at the configured location and the time of the video frame. The icon can switch during playback while the readings are still cached. At locations with continuous daylight or darkness, sunrise and sunset can be blank.

Moirai checks for fresh data before scheduled appearances, including on idle channels. Layers with the same source and coordinates share cached readings. A test uses the current draft and does not save it.

Open a source to rename it, replace credentials, or change its refresh interval. To delete a source used by Graphics presets, first assign another source to their Weather layers. Configuration backups retain each source and its identifier. After a restore, re-enter any required API key, WeatherKit private key, or Custom headers on sources marked **Needs credentials**.
