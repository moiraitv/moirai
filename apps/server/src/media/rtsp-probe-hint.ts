import { z } from 'zod';

/** Maximum number of streams accepted from one RTSP metadata probe. */
const MAX_STREAMS = 64;
/** Bound the numeric fields passed to the worker's unsigned integers. */
const uint = z.number().int().min(0).max(0xffffffff);
/** Permit only bounded codec and pixel-format identifiers from FFprobe. */
const identifier = z.string().max(64).regex(/^[a-z\d_]+$/u);
/** Bound optional descriptive fields without retaining arbitrary source metadata. */
const description = z.string().max(64).regex(/^[a-z\d _.-]+$/iu).optional();
/** Frame rates and aspect ratios must describe positive rational values. */
const ratio = z.string().regex(/^[1-9]\d{0,8}[/:][1-9]\d{0,8}$/u);
/** Fields common to video, audio, and subtitle hints. */
const stream = z.object({ stream_index: uint, codec: identifier });
/** Only native playout metadata belongs in the stored or worker-facing hint. */
export const rtspProbeHintSchema = z.strictObject({
	format_name: z.literal('rtsp'),
	video: z.array(stream.strict().extend({
		width: uint.min(1),
		height: uint.min(1),
		pix_fmt: identifier,
		frame_rate: ratio.optional(),
		sample_aspect_ratio: ratio.optional(),
		display_aspect_ratio: ratio.optional(),
		profile: description,
		field_order: description,
		color_range: description,
		color_space: description,
		color_transfer: description,
		color_primaries: description,
		rotation: z.number().int().min(-360).max(360).optional(),
		dv_profile: uint.optional(),
		has_hdr10_metadata: z.literal(true).optional(),
	})).min(1).max(MAX_STREAMS),
	audio: z.array(stream.strict().extend({ channels: uint.min(1) })).max(MAX_STREAMS),
	subtitle: z.array(stream.strict()).max(MAX_STREAMS),
}).refine(({ video, audio, subtitle }) => {
	const all = [...video, ...audio, ...subtitle];
	return all.length <= MAX_STREAMS && new Set(all.map(value => value.stream_index)).size === all.length;
});

/** Read the FFprobe envelope while ignoring fields outside the worker contract. */
const ffprobeMetadata = z.object({
	format: z.object({ format_name: z.literal('rtsp') }),
	streams: z.array(z.looseObject({ codec_type: z.string() })).max(MAX_STREAMS),
});

/** Accept a supported string only when it can be sent to Next as a hint. */
function optional<T>(schema: z.ZodType<T>, value: unknown): T | undefined {
	return schema.safeParse(value).data;
}

/** Extract complete stream topology and omit source URLs, tags, and diagnostics. */
export function parseRtspProbeHint(raw: unknown) {
	const parsed = ffprobeMetadata.safeParse(raw);
	if (!parsed.success) {
		return undefined;
	}
	const { streams, format } = parsed.data;
	const video = streams.filter(value => value.codec_type === 'video').map(value => {
		const sideData = Array.isArray(value.side_data_list) ? value.side_data_list : [];
		return {
			stream_index: value.index, codec: value.codec_name, width: value.width, height: value.height, pix_fmt: value.pix_fmt,
			frame_rate: optional(ratio, value.r_frame_rate),
			sample_aspect_ratio: optional(ratio, value.sample_aspect_ratio),
			display_aspect_ratio: optional(ratio, value.display_aspect_ratio),
			profile: optional(description, value.profile), field_order: optional(description, value.field_order),
			color_range: optional(description, value.color_range), color_space: optional(description, value.color_space),
			color_transfer: optional(description, value.color_transfer), color_primaries: optional(description, value.color_primaries),
			rotation: sideData.find(data => typeof data?.rotation === 'number')?.rotation,
			dv_profile: sideData.find(data => typeof data?.dv_profile === 'number')?.dv_profile,
			has_hdr10_metadata: sideData.some(data => data?.side_data_type === 'Mastering display metadata') ? true : undefined,
		};
	});
	const audio = streams.filter(value => value.codec_type === 'audio')
		.map(value => ({ stream_index: value.index, codec: value.codec_name, channels: value.channels }));
	const subtitle = streams.filter(value => value.codec_type === 'subtitle')
		.map(value => ({ stream_index: value.index, codec: value.codec_name }));
	return rtspProbeHintSchema.safeParse({ ...format, video, audio, subtitle }).data;
}
