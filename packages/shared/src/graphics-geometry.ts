import type { GraphicsLayer } from './graphics.js';

/** Measurable layer or output dimensions in one coordinate system. */
export interface GraphicsSize {
	width: number;
	height: number;
}

/** Axis-aligned bounds in output coordinates. */
export interface GraphicsRect extends GraphicsSize {
	x: number;
	y: number;
}

/** Untransformed size, final bounds and centered affine matrix for a layer. */
export interface GraphicsGeometry {
	size: GraphicsSize;
	bounds: GraphicsRect;
	matrix: [number, number, number, number];
}

/** Keep visible layers and any hidden layers needed to resolve their attachment bounds. */
export function graphicsRenderLayers(layers: readonly GraphicsLayer[]): GraphicsLayer[] {
	const byId = new Map(layers.map(layer => [layer.id, layer]));
	const needed = new Set<string>();
	for (const layer of layers) {
		if (layer.hidden) {
			continue;
		}
		for (let entry: GraphicsLayer | undefined = layer; entry && !needed.has(entry.id); entry = entry.attachment && byId.get(entry.attachment.layerId)) {
			needed.add(entry.id);
		}
	}
	return layers.filter(layer => needed.has(layer.id));
}

/** Whether the layer requires Moirai to resolve its placement before playout. */
export function hasGraphicsTransform(layer: GraphicsLayer): boolean {
	// Next's native media placement treats negative margins as zero.
	return Boolean(layer.attachment || layer.rotation || layer.horizontalMargin < 0 || layer.verticalMargin < 0
		|| (layer.kind === 'shape' && (layer.height !== undefined || layer.shape.skewX || layer.shape.skewY)));
}

/** Locate one of the nine anchor points on a box. */
function anchorPoint(anchor: GraphicsLayer['anchor'], size: GraphicsSize): [number, number] {
	return [
		anchor.endsWith('left') ? 0 : anchor.endsWith('right') ? size.width : size.width / 2,
		anchor.startsWith('top') ? 0 : anchor.startsWith('bottom') ? size.height : size.height / 2,
	];
}

/** Resolve a layer against the frame, source picture, or an already placed attachment target. */
export function resolveGraphicsLayerGeometry(layer: GraphicsLayer, source: GraphicsSize | undefined, frame: GraphicsSize, target?: GraphicsRect, content: GraphicsRect = { ...frame, x: 0, y: 0 }): GraphicsGeometry | undefined {
	if (layer.kind !== 'weather' && layer.kind !== 'custom' && (!source?.width || !source.height)) {
		return undefined;
	}

	const width = layer.width === undefined ? source!.width : Math.round(Math.fround(Math.fround(Math.fround(layer.width) / 100) * Math.fround(frame.width)));
	const frameHeight = layer.kind === 'weather' || layer.kind === 'custom' || layer.kind === 'shape' ? layer.height : undefined;
	const height = frameHeight !== undefined ? Math.round(frameHeight * frame.height / 100)
		: layer.width === undefined ? source!.height : Math.round(Math.fround(width * Math.fround(source!.height / source!.width)));
	if (width < 1 || height < 1) {
		return undefined;
	}
	const size = layer.width === undefined && frameHeight === undefined ? { width, height } : { width: width + width % 2, height: height + height % 2 };
	const angle = (layer.rotation ?? 0) * Math.PI / 180;
	const skewX = Math.tan((layer.kind === 'shape' ? layer.shape.skewX ?? 0 : 0) * Math.PI / 180);
	const skewY = Math.tan((layer.kind === 'shape' ? layer.shape.skewY ?? 0 : 0) * Math.PI / 180);
	const cos = Math.cos(angle);
	const sin = Math.sin(angle);
	const matrix: GraphicsGeometry['matrix'] = [cos - sin * skewY, sin + cos * skewY, cos * skewX - sin, sin * skewX + cos];
	const [a, b, c, d] = matrix;
	const bounds = { width: Math.abs(a) * size.width + Math.abs(c) * size.height,
		height: Math.abs(b) * size.width + Math.abs(d) * size.height, x: 0, y: 0 };
	// Place the skewed box before rotation so changing the angle leaves its center fixed.
	const placementSize = {
		width: size.width + Math.abs(skewX) * size.height,
		height: size.height + Math.abs(skewY) * size.width,
	};
	const [ownX, ownY] = anchorPoint(layer.anchor, placementSize);
	if (layer.attachment) {
		if (!target) {
			return undefined;
		}
		const [x, y] = anchorPoint(layer.attachment.anchor, target);
		bounds.x = target.x + x + target.width * layer.attachment.offsetX / 100 - ownX;
		bounds.y = target.y + y + target.height * layer.attachment.offsetY / 100 - ownY;
	}
	else {
		const reference = layer.withinSource ? content : { ...frame, x: 0, y: 0 };
		const x = reference.width * layer.horizontalMargin / 100;
		const y = reference.height * layer.verticalMargin / 100;
		const minimum = skewX || skewY ? -Infinity : 0;
		const centerX = Math.max(minimum, (frame.width - placementSize.width) / 2);
		const centerY = Math.max(minimum, (frame.height - placementSize.height) / 2);
		bounds.x = layer.anchor.endsWith('left') ? reference.x + x : layer.anchor.endsWith('right')
			? Math.max(minimum, reference.x + reference.width - placementSize.width - Math.max(0, x)) - Math.min(0, x) : centerX + x;
		bounds.y = layer.anchor.startsWith('top') ? reference.y + y : layer.anchor.startsWith('bottom')
			? Math.max(minimum, reference.y + reference.height - placementSize.height - Math.max(0, y)) - Math.min(0, y) : centerY + y;
	}
	bounds.x += (placementSize.width - bounds.width) / 2;
	bounds.y += (placementSize.height - bounds.height) / 2;
	return { size, bounds, matrix };
}

/** Resolve attachment chains without changing layer order or using opacity as geometry. */
export function resolveGraphicsGeometry(layers: readonly GraphicsLayer[], sizes: ReadonlyMap<string, GraphicsSize>, frame: GraphicsSize, content: GraphicsRect = { ...frame, x: 0, y: 0 }): Map<string, GraphicsGeometry> {
	const result = new Map<string, GraphicsGeometry>();
	const byId = new Map(layers.map(layer => [layer.id, layer]));
	const visited = new Set<string>();

	/** Compute a target first, even when it is above the attached layer. */
	function resolve(layer: GraphicsLayer): GraphicsGeometry | undefined {
		if (visited.has(layer.id)) {
			return result.get(layer.id);
		}
		visited.add(layer.id);
		const target = layer.attachment && byId.get(layer.attachment.layerId);
		const geometry = resolveGraphicsLayerGeometry(layer, sizes.get(layer.id), frame, target && resolve(target)?.bounds, content);
		if (geometry) {
			result.set(layer.id, geometry);
		}
		return geometry;
	}

	for (const layer of layers) {
		resolve(layer);
	}
	return result;
}
