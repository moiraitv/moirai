/** The worker pads segment counters to six digits and continues into wider sequence numbers. */
export const SESSION_SEGMENT = /^live\d{6,20}\.(?:ts|vtt)$/u;

/**
 * Keep the public HLS timeline for one channel across worker restarts. Video and subtitle
 * playlists share offsets and retain only the highest published sequence counters.
 */
export class SessionPlaylistContinuity {
	private generation = '';
	private mediaOffset = 0;
	private discontinuityOffset = 0;
	private nextMediaSequence = 0;
	private lastDiscontinuity = 0;

	/** Rebase the pinned worker's sequence headers and bind segment URLs to their owning worker. */
	publish(contents: string, generation: string): string {
		if (generation !== this.generation) {
			this.generation = generation;
			this.mediaOffset = this.nextMediaSequence;
			this.discontinuityOffset = this.lastDiscontinuity;
		}

		// The worker marks the first pipeline after launch and counts its marker once it slides out.
		const localDiscontinuity = Number(/^#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/mu.exec(contents)?.[1] ?? 0);
		let discontinuity = this.discontinuityOffset + localDiscontinuity;
		let media = this.mediaOffset;
		const lines: string[] = [];
		for (const line of contents.trimEnd().split(/\r?\n/u)) {
			if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
				media += Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length));
				lines.push(`#EXT-X-MEDIA-SEQUENCE:${media}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuity}`);
			}
			else if (SESSION_SEGMENT.test(line)) {
				media += 1;
				lines.push(`${line}?generation=${generation}`);
			}
			else if (!line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
				discontinuity += Number(line === '#EXT-X-DISCONTINUITY');
				lines.push(line);
			}
		}

		this.nextMediaSequence = Math.max(this.nextMediaSequence, media);
		this.lastDiscontinuity = Math.max(this.lastDiscontinuity, discontinuity);
		return lines.join('\n') + '\n';
	}
}
