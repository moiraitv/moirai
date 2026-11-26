import { canonicalIdentityKey } from '@moirai/shared';

/** Suggest a distinct copy name within the resource's validated length limit. */
export function duplicateResourceName(name: string, resources: readonly { name: string }[], maxLength: number): string {
	const occupied = new Set(resources.map(resource => canonicalIdentityKey(resource.name)));
	for (let number = 1; ; number++) {
		const suffix = number === 1 ? ' copy' : ` copy ${number}`;
		const prefix = name.slice(0, maxLength - suffix.length).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
		const candidate = prefix + suffix;
		if (!occupied.has(canonicalIdentityKey(candidate))) {
			return candidate;
		}
	}
}
