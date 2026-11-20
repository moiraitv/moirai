import type { EtvMediaGraphicsLayer } from '@moirai/ersatztv-contract';
import { resumeRtspGraphics } from '@server/graphics/rtsp-playout.js';
import { graphicsTiming } from '@server/graphics/render.js';
import { expect, it } from 'vitest';

it('keeps a once-per-item overlay during its original appearance and omits it after that', () => {
	const start = Date.parse('2026-01-15T12:00:00Z');
	const phase = 3000;
	const fade = 500;
	const hold = 3000;
	const timing = graphicsTiming({ mode: 'once', phase, fade, hold }, 30_000)!;
	const layer: EtvMediaGraphicsLayer = { kind: 'media', source: { source_type: 'local', path: 'fixture.png' },
		location: 'top_left', horizontal_margin_percent: 0, vertical_margin_percent: 0,
		opacity_percent: 100, within_source_content: false, timing };
	const published = { start, layers: [layer] };
	expect(resumeRtspGraphics(published, start + phase - 500)).toMatchObject([
		{ timing: { clock: 'content', phase_offset_ms: 500 } },
	]);
	expect(resumeRtspGraphics(published, start + phase + fade)).toMatchObject([
		{ timing: { clock: 'wall', phase_offset_ms: (start + phase) % timing.frequency_ms } },
	]);
	expect(resumeRtspGraphics(published, start + phase + hold + 2 * fade)).toEqual([]);
	expect(layer.timing).toEqual(timing);
});
