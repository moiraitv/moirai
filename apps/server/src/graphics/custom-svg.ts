import { XMLParser, XMLValidator } from 'fast-xml-parser';
import sharp from 'sharp';

/** Limit SVG processing before passing guest markup to the native decoder. */
export const customSvgLimits = { bytes: 64 * 1024, tags: 1024, depth: 24, axis: 4096, pixels: 1920 * 1080 } as const;

/** Only static, self-contained elements are admitted to the SVG decoder. */
const elements = new Set('svg g defs rect circle ellipse line polyline polygon path text tspan title desc linearGradient radialGradient stop clipPath'.split(' '));
/** Presentation attributes with no ability to retrieve external resources. */
const attributes = new Set(('id width height viewBox x y x1 y1 x2 y2 cx cy r rx ry fx fy fr d points transform preserveAspectRatio '
	+ 'fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin '
	+ 'stroke-miterlimit opacity color font-family font-size font-weight font-style text-anchor dominant-baseline dx dy '
	+ 'offset stop-color stop-opacity gradientUnits gradientTransform spreadMethod clipPathUnits clip-path clip-rule').split(' '));
/** Preserve element order and raw attribute values for validation before rasterization. */
const parser = new XMLParser({
	preserveOrder: true, ignoreAttributes: false, processEntities: false, parseTagValue: false,
	allowBooleanAttributes: false, maxNestedTags: customSvgLimits.depth + 1,
});

/** A parsed XML node keeps attributes separate from ordered children. */
interface SvgNode {
	':@'?: Record<string, string>;
	[key: string]: unknown;
}

/** Apply the smallest static SVG subset that supports authored graphics. */
function checkNode(node: SvgNode, depth: number, budget: { tags: number }): boolean {
	const names = Object.keys(node).filter(key => key !== ':@');
	const name = names[0];
	if (!name || names.length !== 1 || depth > customSvgLimits.depth || ++budget.tags > customSvgLimits.tags) {
		return false;
	}
	if (name === '#text') {
		return typeof node[name] === 'string';
	}
	if (!elements.has(name) || (name === 'svg') !== (depth === 0) || !Array.isArray(node[name])) {
		return false;
	}
	for (const [attribute, value] of Object.entries(node[':@'] ?? {})) {
		const key = attribute.slice(2);
		if (key === 'xmlns' && depth === 0 && value === 'http://www.w3.org/2000/svg') {
			continue;
		}
		if (!attributes.has(key) || value.length > 16_384) {
			return false;
		}
		if ((key === 'fill' || key === 'stroke' || key === 'clip-path') && /^url\(#[\w-]+\)$/u.test(value)) {
			continue;
		}
		if (!/^[\w\s.,%#+\-()]*$/u.test(value) || /url\s*\(/iu.test(value)) {
			return false;
		}
	}
	return (node[name] as SvgNode[]).every(child => checkNode(child, depth + 1, budget));
}

/** Convert admitted markup to pixels without ever exposing it to a browser or Next. */
export async function rasterCustomSvg(source: string): Promise<Buffer> {
	const xml = source.trim();
	if (Buffer.byteLength(xml) > customSvgLimits.bytes || /<[!?]/u.test(xml) || /\p{Cc}/u.test(xml.replace(/[\t\n\r]/gu, ''))
		|| XMLValidator.validate(xml) !== true) {
		throw new Error('invalid-svg');
	}
	const nodes = parser.parse(xml) as SvgNode[];
	const root = nodes[0];
	if (nodes.length !== 1 || !root || !Array.isArray(root.svg) || root[':@']?.['@_xmlns'] !== 'http://www.w3.org/2000/svg'
		|| !checkNode(root, 0, { tags: 0 })) {
		throw new Error('invalid-svg');
	}

	const raster = sharp(Buffer.from(xml), { limitInputPixels: customSvgLimits.pixels }).timeout({ seconds: 3 });
	const { width, height } = await raster.metadata();
	if (width < 1 || height < 1 || width > customSvgLimits.axis || height > customSvgLimits.axis
		|| width * height > customSvgLimits.pixels) {
		throw new Error('invalid-svg');
	}
	return raster.ensureAlpha().png().toBuffer();
}
