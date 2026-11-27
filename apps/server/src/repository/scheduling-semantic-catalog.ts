import type { SchedulingCatalog, SchedulingProgram } from '@moirai/shared';
import type { MoiraiDatabase } from '../db/index.js';
import { refinementTexts } from '../semantic/refinement.js';
import { combineSemanticCorpora, SemanticRepository, type SemanticCorpus, type SemanticProgramDecisions } from './semantic.js';

/** Bound the number of library, Program, and preference scopes kept in memory. */
const semanticScopeLimit = 32;

/** Remember a scope using the oldest insertion as the eviction candidate. */
function cacheScope<T>(cache: Map<string, T>, key: string, value: T): void {
	cache.set(key, value);
	if (cache.size > semanticScopeLimit) {
		cache.delete(cache.keys().next().value!);
	}
}

/**
 * Share decoded vectors across Program selections within a catalog revision. Library corpora,
 * committed decisions, and authored concepts have independent scopes and are cleared together.
 */
export class SchedulingSemanticCatalog {
	private readonly corpora = new Map<string, SemanticCorpus>();
	private readonly decisions = new Map<string, SemanticProgramDecisions>();
	private readonly preferences = new Map<string, NonNullable<NonNullable<SchedulingCatalog['semantic']>['preferences']>>();
	private readonly repository: SemanticRepository;

	constructor(db: MoiraiDatabase, private readonly readOnlyPreferences: boolean) {
		this.repository = new SemanticRepository(db);
	}

	/** Discard cached facts when available media, embeddings, or committed decisions change. */
	clear(): void {
		this.corpora.clear();
		this.decisions.clear();
		this.preferences.clear();
	}

	/** Load only the corpora, seeds, and concepts reachable from the requested Programs. */
	read(programs: SchedulingProgram[]): { semantic: NonNullable<SchedulingCatalog['semantic']>; key: string } | undefined {
		const similarities = programs.filter(program => program.config.type === 'similarity' || program.config.type === 'theme');
		if (!similarities.length) {
			return undefined;
		}

		const programIds = similarities.map(program => program.id).sort();
		const sourceIds = new Set(similarities.flatMap(program => program.config.type === 'similarity' ? [program.config.sourceProgramId] : []));
		const libraryIds = [...new Set(programs.flatMap(program => sourceIds.has(program.id)
			&& program.config.type === 'content' && (program.config.source.type === 'collection' || program.config.source.type === 'ai')
			? [program.config.source.libraryId]
			: program.config.type === 'theme' ? [program.config.libraryId] : []))].sort();

		const decisionKey = JSON.stringify(programIds);
		let decisions = this.decisions.get(decisionKey);
		if (!decisions) {
			decisions = this.repository.programDecisions(programIds);
			cacheScope(this.decisions, decisionKey, decisions);
		}
		const texts = [...new Set(similarities.flatMap(program =>
			program.config.type === 'similarity' || program.config.type === 'theme' ? refinementTexts(program.config) : []))].sort();
		const preferenceKey = JSON.stringify(texts);
		let preferences = this.preferences.get(preferenceKey);
		if (!preferences) {
			preferences = this.repository.preferences.catalog(texts, !this.readOnlyPreferences);
			cacheScope(this.preferences, preferenceKey, preferences);
		}

		return {
			semantic: { ...this.readCorpus(libraryIds), ...decisions, preferences },
			key: JSON.stringify([programIds, libraryIds]),
		};
	}

	/** Batch cold libraries and share the decoded vectors of any already cached library. */
	private readCorpus(libraryIds: string[]): SemanticCorpus {
		const cached = libraryIds.map(id => this.corpora.get(id));
		const missing = libraryIds.filter((_id, index) => !cached[index]);
		const loaded = missing.length ? this.repository.mediaCorpora(missing) : undefined;
		for (const [id, corpus] of loaded ?? []) {
			cacheScope(this.corpora, id, corpus);
		}
		return combineSemanticCorpora(libraryIds.map((id, index) => cached[index] ?? loaded!.get(id)!));
	}
}
