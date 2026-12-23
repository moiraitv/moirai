import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { publishScreenshots, SCREENSHOT_RGB_TOLERANCE, screenshotNames } from '../e2e/documentation/publish';
import { helpReviewLabel } from '../../apps/web/src/help-review';

/** Encode two pixels with an optional change in the second pixel or the canvas shape. */
function capture(red = 0, green = 0, blue = 0, alpha = 255, width = 2) {
	return sharp(Buffer.from([0, 0, 0, 255, red, green, blue, alpha]), {
		raw: { width, height: 2 / width, channels: 4 },
	}).png().toBuffer();
}

it('leaves the guide intact when the last capture is missing and publishes a complete set', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'docs-publish-'));
	try {
		const stage = path.join(root, 'stage');
		const destination = path.join(root, 'guide');
		await mkdir(stage);
		await mkdir(destination);
		const previous = await capture();
		const updated = await capture(255);
		const last = screenshotNames.at(-1)!;
		await writeFile(path.join(destination, screenshotNames[0]), previous);
		await Promise.all(screenshotNames.slice(0, -1).map(name => writeFile(path.join(stage, name), updated)));
		await expect(publishScreenshots(stage, destination)).rejects.toThrow();
		expect(await readFile(path.join(destination, screenshotNames[0]))).toEqual(previous);

		await writeFile(path.join(stage, last), updated);
		const result = await publishScreenshots(stage, destination);
		expect(result.published).toEqual(screenshotNames);
		for (const name of [screenshotNames[0], 'template-preview.png', 'template-filler-preview.png', 'channel-filler-preview.png', last]) {
			expect(await readFile(path.join(destination, name))).toEqual(updated);
		}
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
});

it('retains equivalent PNG bytes across runs and publishes single-pixel, alpha and dimension changes', async () => {
	const root = await mkdtemp(path.join(tmpdir(), 'docs-publish-'));
	try {
		const stage = path.join(root, 'stage');
		const destination = path.join(root, 'guide');
		await mkdir(stage);
		await mkdir(destination);
		const previous = await capture();
		for (const name of screenshotNames) {
			await writeFile(path.join(stage, name), previous);
			await writeFile(path.join(destination, name), previous);
		}

		const [noise, encoded, red, green, blue, alpha, resized] = screenshotNames;
		const limit = SCREENSHOT_RGB_TOLERANCE;
		const reencoded = await sharp(previous).removeAlpha().png().toBuffer();
		expect(reencoded).not.toEqual(previous);
		await writeFile(path.join(stage, noise), await capture(limit, limit, limit));
		await writeFile(path.join(stage, encoded), reencoded);
		const changes = new Map([
			[red, await capture(limit + 1)],
			[green, await capture(0, limit + 1)],
			[blue, await capture(0, 0, limit + 1)],
			[alpha, await capture(0, 0, 0, 254)],
			[resized, await capture(0, 0, 0, 255, 1)],
		]);
		for (const [name, bytes] of changes) {
			await writeFile(path.join(stage, name), bytes);
		}

		expect(await publishScreenshots(stage, destination)).toEqual({
			published: [...changes.keys()], suppressed: [noise, encoded],
		});
		for (const name of [noise, encoded]) {
			expect(await readFile(path.join(destination, name))).toEqual(previous);
		}
		for (const [name, bytes] of changes) {
			expect(await readFile(path.join(destination, name))).toEqual(bytes);
		}

		// One more step must be measured from the retained file, not the discarded capture.
		await writeFile(path.join(stage, noise), await capture(limit, limit, limit + 1));
		expect((await publishScreenshots(stage, destination)).published).toEqual([noise]);
	}
	finally {
		await rm(root, { recursive: true, force: true });
	}
});

it('labels review categories and supports older manifests', () => {
	expect(helpReviewLabel()).toBe('Needs review');
	expect(helpReviewLabel(['initial'])).toBe('Initial review required');
	expect(helpReviewLabel(['unknown'])).toBe('Unknown changes—full review required');
	expect(helpReviewLabel(['text'])).toBe('Text changed');
	expect(helpReviewLabel(['screenshots'])).toBe('Screenshots changed');
	expect(helpReviewLabel(['icons'])).toBe('Icons changed');
	expect(helpReviewLabel(['text', 'screenshots'])).toBe('Text and screenshots changed');
	expect(helpReviewLabel(['screenshots', 'icons'])).toBe('Visual assets changed');
	expect(helpReviewLabel(['text', 'screenshots', 'icons'])).toBe('Text and visual assets changed');
});
