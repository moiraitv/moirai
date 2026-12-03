import type { MediaExternalId } from '@moirai/shared';
import type { CatalogConflictObservation, DiscoveredGroup } from '../repository/contracts.js';

/** Report provider IDs shared by distinct remote shows. */
export function remoteSeriesConflicts(groups: Iterable<DiscoveredGroup>): CatalogConflictObservation[] {
	const matches = new Map<string, { provider: string; value: string; paths: string[] }>();
	for (const group of groups) {
		if (group.kind !== 'show' || !Array.isArray(group.metadata.externalIds)) {
			continue;
		}
		for (const { provider, value } of group.metadata.externalIds as MediaExternalId[]) {
			const key = `${provider}:${value}`;
			const match = matches.get(key) ?? { provider, value, paths: [] };
			match.paths.push(group.title);
			matches.set(key, match);
		}
	}
	return [...matches.entries()].flatMap(([key, { provider, value, paths }]) => paths.length < 2 ? [] : [{
		conflictKey: `show-external-id:${key}`, kind: 'show-external-id', provider, externalId: value, paths,
		message: `More than one show uses ${provider} id ${value}`,
	}]);
}
