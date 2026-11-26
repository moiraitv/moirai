import { graphicsLayoutSize, MAX_GRAPHICS_MARGIN_PERCENT, resolveGraphicsLayerGeometry, type GraphicsGeometry, type GraphicsLayer, type GraphicsRect, type GraphicsSize } from '@moirai/shared';

/** Local axes controlled by a side or corner handle. */
export interface GraphicsResizeAxis {
	x: number;
	y: number;
}

/** Directions of the four bidirectional CSS resize cursors, clockwise from horizontal. */
const resizeCursors = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'] as const;

/** Match the cursor to the handle's resize axes after rotation and skew. */
export function graphicsResizeCursor(axis: GraphicsResizeAxis, [a, b, c, d]: GraphicsGeometry['matrix']): string {
	const angle = Math.atan2(b * axis.x + d * axis.y, a * axis.x + c * axis.y);
	return resizeCursors[Math.round(angle * 4 / Math.PI + 4) % resizeCursors.length]!;
}

/** Keep bounded decimal placement and angle inputs stable across pointer events. */
export function limitGraphicsTransform(value: number, min: number, max: number): number {
	return Math.round(Math.max(min, Math.min(max, value)) * 10) / 10;
}

/** Translate a layer from its resolved position using the same margins or offsets as the inspector. */
export function moveGraphicsLayer(layer: GraphicsLayer, source: GraphicsSize | undefined, target: GraphicsRect | undefined, bounds: GraphicsRect, dx: number, dy: number): Record<string, unknown> {
	// Ignore floating-point noise so a drag on one axis preserves values on the other.
	const moveX = Math.abs(dx) > 1e-8;
	const moveY = Math.abs(dy) > 1e-8;
	if (!moveX && !moveY) {
		return {};
	}
	if (layer.attachment && target) {
		const { offsetX, offsetY } = layer.attachment;
		const x = moveX ? limitGraphicsTransform(offsetX + dx * 100 / target.width, -100, 100) : offsetX;
		const y = moveY ? limitGraphicsTransform(offsetY + dy * 100 / target.height, -100, 100) : offsetY;
		return x !== offsetX || y !== offsetY ? { attachment: { ...layer.attachment, offsetX: x, offsetY: y } } : {};
	}

	// Measure from the zero-margin position so a layer clamped at the frame origin
	// responds immediately when dragged inward.
	const right = layer.anchor.endsWith('right');
	const bottom = layer.anchor.startsWith('bottom');
	const { horizontalMargin, verticalMargin } = layer;
	const neutral = right && moveX || bottom && moveY
		? resolveGraphicsLayerGeometry({ ...layer, horizontalMargin: 0, verticalMargin: 0 }, source, graphicsLayoutSize)?.bounds : undefined;
	const x = moveX ? limitGraphicsTransform(right && neutral ? (neutral.x - bounds.x - dx) * 100 / graphicsLayoutSize.width
		: horizontalMargin + dx * 100 / graphicsLayoutSize.width, -MAX_GRAPHICS_MARGIN_PERCENT, MAX_GRAPHICS_MARGIN_PERCENT) : horizontalMargin;
	const y = moveY ? limitGraphicsTransform(bottom && neutral ? (neutral.y - bounds.y - dy) * 100 / graphicsLayoutSize.height
		: verticalMargin + dy * 100 / graphicsLayoutSize.height, -MAX_GRAPHICS_MARGIN_PERCENT, MAX_GRAPHICS_MARGIN_PERCENT) : verticalMargin;
	return { ...(x !== horizontalMargin ? { horizontalMargin: x } : {}), ...(y !== verticalMargin ? { verticalMargin: y } : {}) };
}

/** Resize a shape that gets its aspect ratio from authored pixel dimensions. */
function resizeIntrinsicShape(layer: Extract<GraphicsLayer, { kind: 'shape' }>, size: GraphicsSize, dw: number, dh: number): Record<string, unknown> {
	const { width, height } = graphicsLayoutSize;
	const scale = size.width / layer.shape.width;
	const widthUnit = width / 100;
	const authoredWidth = layer.width;
	const percent = authoredWidth !== undefined && dw ? limitGraphicsTransform(authoredWidth + dw / widthUnit, 1, 100) : authoredWidth;
	const widthDelta = percent !== undefined && authoredWidth !== undefined ? (percent - authoredWidth) * widthUnit : dw;
	const nativeWidth = Math.max(1, layer.shape.width + widthDelta / scale);
	const nativeHeight = Math.max(1, layer.shape.height + dh / scale);

	// When a frame width is set, the authored dimensions can shrink together to represent
	// the new aspect ratio even if one dimension was already at its pixel limit.
	const fit = percent !== undefined ? Math.min(1, width / nativeWidth, height / nativeHeight) : 1;
	return {
		shape: { ...layer.shape, width: Math.round(Math.max(1, Math.min(width, nativeWidth * fit))),
			height: Math.round(Math.max(1, Math.min(height, nativeHeight * fit))) },
		...(percent !== authoredWidth ? { width: percent } : {}),
	};
}

/** Resize independent boxes by local axis and keep intrinsic media, text, and clocks proportional. */
function resizeDimensions(layer: GraphicsLayer, size: GraphicsSize, axis: GraphicsResizeAxis, dx: number, dy: number): Record<string, unknown> {
	const widthUnit = graphicsLayoutSize.width / 100;
	const heightUnit = graphicsLayoutSize.height / 100;
	const dw = axis.x * dx;
	const dh = axis.y * dy;
	const frameHeight = layer.kind === 'weather' || layer.kind === 'shape' || layer.kind === 'custom' ? layer.height : undefined;
	if (frameHeight !== undefined) {
		return {
			...(dw ? { width: limitGraphicsTransform((layer.width ?? size.width / widthUnit) + dw / widthUnit, 1, 100) } : {}),
			...(dh ? { height: limitGraphicsTransform(frameHeight + dh / heightUnit, 1, 100) } : {}),
		};
	}
	if (layer.kind === 'shape') {
		return resizeIntrinsicShape(layer, size, dw, dh);
	}

	const scale = (dw * size.width + dh * size.height) / (size.width ** 2 + size.height ** 2);
	const width = (layer.width ?? size.width / widthUnit) + size.width * scale / widthUnit;
	return { width: limitGraphicsTransform(width, layer.kind === 'clock' ? 4 : 1, layer.kind === 'clock' ? 25 : 100) };
}

/** Keep the opposite handle in place by compensating for the resized layer's anchor. */
export function resizeGraphicsLayer(layer: GraphicsLayer, source: GraphicsSize | undefined, target: GraphicsRect | undefined, geometry: GraphicsGeometry, axis: GraphicsResizeAxis, dx: number, dy: number): Record<string, unknown> {
	const { size, bounds, matrix: [a, b, c, d] } = geometry;
	const determinant = a * d - b * c;
	const localX = (d * dx - c * dy) / determinant;
	const localY = (a * dy - b * dx) / determinant;
	if (Math.abs(axis.x * localX) < 1e-8 && Math.abs(axis.y * localY) < 1e-8) {
		return {};
	}

	const changes = resizeDimensions(layer, size, axis, localX, localY);
	const resized = { ...layer, ...changes } as GraphicsLayer;
	const intrinsic = resized.kind === 'shape' ? resized.shape : source;
	const resolved = resolveGraphicsLayerGeometry(resized, intrinsic, graphicsLayoutSize, target);
	if (!resolved || (resolved.size.width === size.width && resolved.size.height === size.height)) {
		return {};
	}

	// Move the center by half the actual size change, including the renderer's rounding.
	const x = axis.x * (resolved.size.width - size.width) / 2;
	const y = axis.y * (resolved.size.height - size.height) / 2;
	const next = resolved.bounds;
	const moveX = bounds.x + (bounds.width - next.width) / 2 + a * x + c * y - next.x;
	const moveY = bounds.y + (bounds.height - next.height) / 2 + b * x + d * y - next.y;
	return { ...changes, ...moveGraphicsLayer(resized, intrinsic, target, next, moveX, moveY) };
}
