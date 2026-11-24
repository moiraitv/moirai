import { crc32 } from 'node:zlib';

/** Encode a PNG chunk for the incremental APNG stream. */
export function pngChunk(type: string, payload: Buffer): Buffer {
	const chunk = Buffer.alloc(12 + payload.length);
	chunk.writeUInt32BE(payload.length);
	chunk.write(type, 4, 'ascii');
	payload.copy(chunk, 8);
	chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
	return chunk;
}

/** Sequence shared by the control and compressed data chunks of an animation. */
interface ApngSequence {
	next: number;
}

/** Pack one replacement or transparent hold without disposing the previous canvas. */
export function* apngFrameChunks(png: Buffer, sequence: ApngSequence, width: number, height: number, milliseconds: number, hold: boolean): Generator<Buffer> {
	const first = sequence.next === 0;
	const control = Buffer.alloc(26);
	control.writeUInt32BE(sequence.next++);
	control.writeUInt32BE(width, 4);
	control.writeUInt32BE(height, 8);
	control.writeUInt16BE(Math.max(1, milliseconds), 20);
	control.writeUInt16BE(1_000, 22);
	control[25] = hold ? 1 : 0;
	yield pngChunk('fcTL', control);

	for (let cursor = 33; cursor < png.length;) {
		const length = png.readUInt32BE(cursor);
		if (png.toString('ascii', cursor + 4, cursor + 8) === 'IDAT') {
			const data = png.subarray(cursor + 8, cursor + 8 + length);
			if (first) {
				yield pngChunk('IDAT', data);
			}
			else {
				const payload = Buffer.alloc(length + 4);
				payload.writeUInt32BE(sequence.next++);
				data.copy(payload, 4);
				yield pngChunk('fdAT', payload);
			}
		}
		cursor += 12 + length;
	}
}

