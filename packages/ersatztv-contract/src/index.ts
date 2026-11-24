import Ajv2020Module, { type ErrorObject } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { CHANNEL_STARTUP_SEGMENTS, COPY_AUDIO_FALLBACK_FORMAT, COPY_VIDEO_FALLBACK_FORMAT, type Channel, type ConcreteHardwareAcceleration } from '@moirai/shared';
import channelSchema from './vendor/schema/channel_config.json' with { type: 'json' };
import playoutSchema from './vendor/schema/playout.json' with { type: 'json' };
import provenance from './provenance.json' with { type: 'json' };

/** Upstream ErsatzTV revision represented by the bundled compatibility snapshot. */
export const ETV_CONTRACT_REVISION = provenance.revision;

/** Channel schema URI written into every generated worker configuration. */
export const ETV_CHANNEL_VERSION = channelSchema.$id;

/** Target segment duration from the pinned worker's HLS output pipeline. */
export const ETV_HLS_SEGMENT_MS = 4_000;

/** ErsatzTV JSON document families consumed by integrated channel workers. */
export type EtvDocumentKind = 'channel' | 'playout';

/** Runtime AJV constructor normalized across CommonJS and ESM package shapes. */
const Ajv2020 = Ajv2020Module as unknown as new (
	options: Record<string, unknown>,
) => InstanceType<(typeof import('ajv/dist/2020.js'))['default']>;
/** AJV format extension normalized across CommonJS and ESM package shapes. */
const addFormats = addFormatsModule as unknown as (
	instance: InstanceType<(typeof import('ajv'))['default']>,
) => void;
/** Validator instance configured for the pinned upstream schemas. */
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addFormat('uint8', {
	type: 'number',
	validate: (value: number) => Number.isInteger(value) && value >= 0 && value <= 255,
});
ajv.addFormat('uint16', {
	type: 'number',
	validate: (value: number) => Number.isInteger(value) && value >= 0 && value <= 65_535,
});
ajv.addFormat('uint32', {
	type: 'number',
	validate: (value: number) => Number.isInteger(value) && value >= 0 && value <= 4_294_967_295,
});

/** Compiled validators keyed by integrated worker document type. */
const validators = {
	channel: ajv.compile(channelSchema),
	playout: ajv.compile(playoutSchema),
};

/** Report generated output that fails the pinned ErsatzTV contract. */
export class EtvContractError extends Error {
	constructor(
		message: string,
		public readonly errors: ErrorObject[] = [],
	) {
		super(message);
		this.name = 'EtvContractError';
	}
}

/** Reject generated output that does not satisfy the pinned ErsatzTV schema. */
export function validateEtvDocument(kind: EtvDocumentKind, document: unknown): void {
	const validate = validators[kind];
	if (!validate(document)) {
		throw new EtvContractError(
			`Generated ${kind} document is incompatible with ErsatzTV-Next ${ETV_CONTRACT_REVISION}`,
			validate.errors ?? [],
		);
	}
}

/** Moirai channel copy whose automatic acceleration has been resolved for the pinned worker. */
export type EtvCompatibleChannel = Omit<Channel, 'video'> & {
	video: Omit<Channel['video'], 'accel'> & {
		accel: ConcreteHardwareAcceleration | null;
	};
};

/**
 * Build versioned worker settings, preserving null-format copy intent without changing saved values.
 * Apply the supplied idle timeout to this worker. Fallback diagnostics remain opt-in, and copied
 * audio bypasses incompatible loudness normalization.
 */
export function toEtvChannelConfig(
	channel: EtvCompatibleChannel,
	playoutFolder = './playout',
	showFallbackError = false,
	idleTimeoutSeconds?: number,
): Record<string, unknown> {
	const document = {
		version: ETV_CHANNEL_VERSION,
		fallback: { show_error: showFallbackError },
		session: {
			ready_segment_count: channel.readySegmentCount ?? CHANNEL_STARTUP_SEGMENTS.default,
			...(idleTimeoutSeconds === undefined ? {} : { idle_timeout_seconds: idleTimeoutSeconds }),
		},
		playout: {
			folder: playoutFolder,
			virtual_start: null,
		},
		ffmpeg: {
			ffmpeg_path: channel.ffmpegPath,
			ffprobe_path: channel.ffprobePath,
			disabled_filters: channel.disabledFilters,
			preferred_filters: channel.preferredFilters,
			reports_folder: null,
		},
		normalization: {
			audio: {
				mode: channel.audio.format === null ? 'copy' : 'transcode',
				format: channel.audio.format ?? COPY_AUDIO_FALLBACK_FORMAT,
				bitrate_kbps: channel.audio.bitrateKbps,
				buffer_kbps: channel.audio.bufferKbps,
				channels: channel.audio.channels,
				sample_rate_hz: channel.audio.sampleRateHz,
				normalize_loudness: channel.audio.format !== null && channel.audio.normalizeLoudness,
				loudness: channel.audio.loudness
					? {
						integrated_target: channel.audio.loudness.integratedTarget,
						range_target: channel.audio.loudness.rangeTarget,
						true_peak: channel.audio.loudness.truePeak,
					}
					: null,
			},
			video: {
				mode: channel.video.format === null ? 'copy' : 'transcode',
				format: channel.video.format ?? COPY_VIDEO_FALLBACK_FORMAT,
				bit_depth: channel.video.bitDepth ?? 8,
				width: channel.video.width,
				height: channel.video.height,
				...(channel.video.frameRate === undefined ? {} : { frame_rate: channel.video.frameRate }),
				scaling_mode: channel.video.scalingMode,
				bitrate_kbps: channel.video.bitrateKbps,
				buffer_kbps: channel.video.bufferKbps,
				accel: channel.video.accel,
				vaapi_device: channel.video.vaapiDevice,
				vaapi_driver: channel.video.vaapiDriver,
				deinterlace: channel.video.deinterlace,
				filters: { scale: { flags: 'bicubic+accurate_rnd' } },
			},
			subtitle: {
				mode: channel.subtitleMode,
				fonts_folder: channel.subtitleFontsFolder ?? null,
				force_style: null,
			},
		},
	};

	validateEtvDocument('channel', document);
	return document;
}

export * from './playout.js';
