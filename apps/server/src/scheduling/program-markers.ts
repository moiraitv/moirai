import { eligibleSequenceEntries, type ProgramMarkerCounts, type SchedulableMedia } from '@moirai/shared';
import type { Repository } from '../repository/index.js';
import { readySemanticMatches } from '../semantic/matches.js';
import { semanticSource } from '../semantic/source.js';
import { orderedLibraryQueryMatches } from './content-query.js';
import { indexedContentMatches, orderContentMatches, withoutContentExclusions } from './content-source.js';
import { markerEligible, MARKER_KINDS, type MarkerDemand } from './marker-spans.js';

/** Cache maintenance for the saved Program's eligible media. */
export type ProgramMarkerScope
	= | { action: 'clear'; ids: string[]; eligibleItems: number }
		| { action: 'status'; counts: ProgramMarkerCounts; eligibleIds: string[] }
		| { action: 'refresh'; counts: ProgramMarkerCounts; eligibleIds: string[]; demand: MarkerDemand[] };

/** Resolve indexed Program membership and, for refresh, the uncached marker kinds. */
export async function readProgramMarkerScope(
	repository: Repository,
	id: string,
	action: ProgramMarkerScope['action'],
	readComplete: () => void,
): Promise<ProgramMarkerScope | null> {
	const programs = await repository.listProgramDependencies([id]);
	const byId = new Map(programs.map(program => [program.id, program]));
	if (!byId.has(id)) {
		readComplete();
		return null;
	}
	const catalog = await repository.getSchedulingCatalog(programs, [id]);
	const matches = new Map<string, SchedulableMedia>();
	const pending = [id];
	const seen = new Set<string>();

	// Visit only Sequence children that can play. Similarity inputs provide context, not output items.
	for (const programId of pending) {
		if (seen.has(programId)) {
			continue;
		}
		seen.add(programId);
		const config = byId.get(programId)?.config;
		if (!config || config.type === 'external-media') {
			continue;
		}
		if (config.type === 'sequence') {
			pending.push(...eligibleSequenceEntries(config).map(entry => entry.programId));
			continue;
		}
		if (config.type === 'content') {
			const source = config.source;
			const eligible = withoutContentExclusions(indexedContentMatches(source, catalog), source, catalog);
			const selected = source.type === 'library-query'
				? orderedLibraryQueryMatches(eligible, source) : orderContentMatches(eligible, source, catalog);
			for (const media of selected) {
				matches.set(media.id, media);
			}
			continue;
		}
		const source = semanticSource(config, programs, catalog);
		if (source.valid) {
			for (const { media } of readySemanticMatches(config, source, catalog)) {
				matches.set(media.id, media);
			}
		}
	}

	const eligible = [...matches.values()].filter(media => media.availability === 'available' && markerEligible(media));
	if (action === 'clear') {
		const ids = [...matches.values()].filter(media => media.kind === 'movie' || media.kind === 'episode').map(media => media.id);
		readComplete();
		return { action, ids, eligibleItems: eligible.length };
	}

	// A current empty range is a cached miss and should age out under the usual cache rules.
	const eligibleIds = eligible.map(media => media.id);
	const cached = repository.introCreditMarkers.snapshot(eligibleIds);
	readComplete();
	let missingItems = 0;
	const demand: MarkerDemand[] = [];
	for (const id of eligibleIds) {
		const missing = MARKER_KINDS.filter(kind => !cached[id]?.[kind]);
		if (missing.length) {
			missingItems++;
			if (action === 'refresh') {
				demand.push(...missing.map(kind => ({ id, kind })));
			}
		}
	}
	const counts = { populatedItems: eligible.length - missingItems, missingItems };
	return action === 'status' ? { action, counts, eligibleIds } : { action, counts, eligibleIds, demand };
}
