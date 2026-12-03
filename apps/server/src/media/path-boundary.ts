import path from 'node:path';

/** Check whether a normalized or canonical path is the root or one of its descendants. */
export function isPathWithinRoot(root: string, candidate: string): boolean {
	return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

/** Choose the closest configured ancestor before opening and validating the file. */
export function mostSpecificRoot(file: string, roots: readonly string[] | undefined): string | undefined {
	const candidate = path.resolve(file);
	let selected: string | undefined;
	for (const root of roots ?? []) {
		const normalized = path.resolve(root);
		if ((!selected || normalized.length > selected.length) && isPathWithinRoot(normalized, candidate)) {
			selected = normalized;
		}
	}
	return selected;
}
