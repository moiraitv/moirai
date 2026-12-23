import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

/** Largest difference allowed in each 8-bit color channel of every pixel. */
export const SCREENSHOT_RGB_TOLERANCE = 3;

/** Complete authored screenshot inventory; partial captures must never be published. */
export const screenshotNames = [
	'account.png',
	'example-movie-shuffle.png',
	'example-double-features.png',
	'example-sitcom-rotation.png',
	'example-weekend-template.png',
	'example-weekend-schedule.png',
	'administrator-setup.png',
	'channel-editor-advanced.png',
	'channel-editor-audio.png',
	'channel-editor-audio-selection.png',
	'channel-editor-fallback.png',
	'channel-editor-guide-template.png',
	'channel-editor-graphics.png',
	'channel-editor-logo.png',
	'channel-editor-video.png',
	'channel-editor-encoding.png',
	'channel-editor-subtitles.png',
	'channel-editor.png',
	'channel-schedule-direct-program.png',
	'channel-schedule-advanced.png',
	'channel-schedule-boundaries.png',
	'channel-schedule-conditional.png',
	'channel-schedule-predicates.png',
	'channel-schedules.png',
	'channel-filler-preview.png',
	'channels.png',
	'credit-template-editor.png',
	'credit-template-preview.png',
	'credit-templates.png',
	'credit-template-view.png',
	'encoding-profile-camera.png',
	'external-resolvers.png',
	'encoding-profile-editor.png',
	'encoding-profile-view.png',
	'encoding-presets.png',
	'dashboard.png',
	'graphics-editor.png',
	'graphics-timing.png',
	'graphics-custom-layer.png',
	'graphics-custom-layers.png',
	'graphics-weather.png',
	'graphics-presets.png',
	'guide.png',
	'guide-single-block.png',
	'guide-template-editor.png',
	'guide-templates.png',
	'guide-template-view.png',
	'libraries.png',
	'library-create.png',
	'library-catalog.png',
	'library-scan-history.png',
	'library-search.png',
	'library-filters.png',
	'library-actor-filter.png',
	'library-offline.png',
	'library-selection.png',
	'logs.png',
	'media-item.png',
	'media-item-markers.png',
	'media-item-usage.png',
	'program-content-create.png',
	'program-external-media-create.png',
	'program-external-hls-resolver.png',
	'program-exclusions-current.png',
	'program-exclusions-list.png',
	'program-guide-metadata.png',
	'program-playback-order.png',
	'program-sequence-create.png',
	'program-sequence-ordering.png',
	'program-sequence-guide.png',
	'program-sequence-inspector.png',
	'program-similarity-create.png',
	'program-matches-review.png',
	'program-theme-create.png',
	'program-subtitles.png',
	'program-subtitle-preview.png',
	'channel-subtitle-preview.png',
	'programs.png',
	'quick-setup.png',
	'settings.png',
	'data-sources-weatherkit.png',
	'backup-settings.png',
	'backup-restore.png',
	'media-library-servers.png',
	'media-server-editor.png',
	'remote-library-create.png',
	'template-editor.png',
	'template-preview.png',
	'template-filler-preview.png',
	'template-slot-boundary.png',
	'template-slot-filler.png',
	'template-mid-roll.png',
	'template-slot-roll.png',
	'mid-roll-predicate.png',
	'filler-tabs.png',
	'playback-tabs.png',
	'filler-random-budget.png',
	'filler-clock-budget.png',
	'filler-graphics-assignment.png',
	'template-slot-playback.png',
	'template-slot-guide.png',
	'templates.png',
] as const;

/** Normalize RGB and RGBA captures to the same four 8-bit channels. */
function decodeScreenshot(bytes: Buffer) {
	return sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

/** Ignore encoding noise while retaining even a single changed alpha value or distinct pixel. */
async function equivalentScreenshots(previous: Buffer, capture: Buffer): Promise<boolean> {
	const [before, after] = await Promise.all([decodeScreenshot(previous), decodeScreenshot(capture)]);
	if (before.info.width !== after.info.width || before.info.height !== after.info.height) {
		return false;
	}

	for (let index = 0; index < before.data.length; index++) {
		const tolerance = index % 4 === 3 ? 0 : SCREENSHOT_RGB_TOLERANCE;
		if (Math.abs(before.data[index]! - after.data[index]!) > tolerance) {
			return false;
		}
	}
	return true;
}

/** Check the entire stage one image pair at a time before replacing any guide files. */
export async function publishScreenshots(stage: string, destination: string) {
	const changes = new Map<string, Buffer>();
	const suppressed: string[] = [];
	for (const name of screenshotNames) {
		const capture = await readFile(path.join(stage, name));
		const previous = await readFile(path.join(destination, name)).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== 'ENOENT') {
				throw error;
			}
			return undefined;
		});
		if (previous?.equals(capture)) {
			continue;
		}

		if (previous && await equivalentScreenshots(previous, capture)) {
			suppressed.push(name);
		}
		else {
			changes.set(name, capture);
		}
	}

	// Keep the original bytes for equivalent images so small differences cannot accumulate.
	for (const [name, bytes] of changes) {
		await writeFile(path.join(destination, name), bytes);
	}
	return { published: [...changes.keys()], suppressed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const stage = path.resolve('test-results/docs-screenshots');
	const destination = path.resolve('apps/docs/src/public/screenshots');
	const { published, suppressed } = await publishScreenshots(stage, destination);
	console.log(`Published ${published.length} screenshots: ${published.join(', ') || 'none'}`);
	console.log(`Suppressed ${suppressed.length} equivalent captures: ${suppressed.join(', ') || 'none'}`);
}
