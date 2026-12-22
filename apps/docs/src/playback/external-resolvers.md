---
id: playback.external-resolvers
title: External resolvers
description: Turn a player page or API response into an up-to-date live HLS playlist.
contextual: true
---

# External resolvers

Open **Playback → External Resolvers** and choose **New Resolver** when a provider publishes a player page or API response that provides a dynamic live playlist URL. **Direct URL** is the built-in default, which just uses the given URL as-is.

![External Resolvers showing Direct URL and an example camera resolver](/screenshots/external-resolvers.png)

## Create and test a resolver

1. Enter a name for the resolver.
2. List the origins the resolver can contact, one per line. Include both the provider’s input and any hosts that serve its playlists and segments. Public HTTPS subdomains can use a rule such as `https://*.example.com`. For a LAN source, list the exact origin including its port if it uses a non-default one.
3. Add a JavaScript function named `resolve` that matches the return format of the default function. Pass a sample input to **Test Resolver** and check the reported playlist origin and expiry.
4. Save, then choose the resolver in an **External Media** Program with source type **HTTP(S) live HLS**. Enter the player page or API URL in **Source URL**.

![Selecting a resolver in the live HLS Program editor](/screenshots/program-external-hls-resolver.png)

The script receives the input URL as a string and returns `{ url }` or `{ url, expiresAt }`. Supply `expiresAt` in Unix milliseconds when the provider gives you one. Fetching the external URL can use `await http.get(url)` to get `{ status, text }`. If it's a JSON API, `JSON.parse(text)` will return the parsed object. A run has five seconds to complete and can make up to four GET requests with a combined 512 KiB response limit.

Moirai asks for an updated address while the stream is playing. The worker keeps polling the same local playlist, including when an upstream URL changes. If Moirai cannot obtain a usable address, the channel uses its playback fallback. Disable a resolver to stop its assigned feeds using the script. To delete it, first change the resolver on any Program that uses it.

Backups include resolver scripts, their allowed origins and enabled state, and assigned Programs’ configured Source URLs. Restoring a backup allows enabled scripts to run the next time assigned Programs play. Use trusted backups and keep credentials out of script source.

## Check whether a feed is available

If the provider offers a status API, add an optional `checkAvailability(inputUrl)` function alongside `resolve`. Return `true` when the the feed is available, `false` only when it is unavailable, and `null` when you cannot tell. Keep requests inside the function. It uses the resolver’s allowed origins and request limits, and it has a max execution time of 1.5 seconds.

Moirai checks on tune, when a watched channel reaches the Program, and when it refreshes the playlist address during viewing. When the provider reports an outage at tune-in, Moirai plays the channel’s fallback video as a placeholder. Moirai keeps retrying while viewers remain. A timeout or error alone leaves a working feed on air.

## Example for an IPCamLive public player (e.g., a ski resort webcam)

Add `https://*.ipcamlive.com` under **Allowed public origins** and use the public player URL as the input. This example reads the stream address and stream ID from the player page. It applies to public IPCamLive feeds that serve a standard HLS playlist.

```js
async function checkAvailability(inputUrl) {
	const alias = /[?&]alias=([a-z0-9_-]+)(?:&|$)/i.exec(inputUrl)?.[1]
		?? /^https:\/\/(?:www\.)?ipcamlive\.com\/([a-z0-9_-]+)\/?(?:[?#]|$)/i.exec(inputUrl)?.[1];
	if (!alias) {
		return null;
	}

	const { status, text } = await http.get('https://www.ipcamlive.com/ajax/getcamerastreamstate.php?cameraalias=' + alias);
	if (status !== 200) {
		return null;
	}

	const { details } = JSON.parse(text);
	if (details?.alias !== alias) {
		return null;
	}
	const value = details.streamavailable;
	if (value === 1 || value === '1') {
		return true;
	}
	return value === 0 || value === '0' ? false : null;
}

async function resolve(inputUrl) {
	const { status, text } = await http.get(inputUrl);
	if (status !== 200) {
		throw new Error('Player unavailable');
	}

	const host = /var\s+address\s*=\s*['"]https?:\/\/([a-z0-9-]+\.ipcamlive\.com)\/?['"]/i.exec(text)?.[1];
	const stream = /var\s+streamid\s*=\s*(?:'|")([a-z0-9_-]+)['"]/i.exec(text)?.[1];
	if (!host || !stream) {
		throw new Error('Missing stream configuration');
	}

	return { url: 'https://' + host + '/streams/' + stream + '/stream.m3u8' };
}
```
