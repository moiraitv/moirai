import {
	eligibleSequenceEntries,
	type ChannelSchedule,
	type ScheduleTemplate,
	type SchedulingCatalog,
	type SchedulingProgram,
	type SchedulableMedia,
} from '@moirai/shared';
import { sourceExclusions } from './content-source.js';

/** Library, group, and item identifiers referenced by a set of programs. */
export interface SchedulingCatalogScope {
	itemIds: string[];
	/** References needing identity resolution without loading their media. */
	aliasItemIds?: string[];
	/** Libraries whose scoped item selections need complete ancestor chains. */
	ancestorLibraryIds?: string[];
	groupIds: string[];
	sourceLibraryIds: string[];
	libraryIds: string[];
}

/** Collect direct program roots used by selected template stacks and channel filler. */
export function schedulingRootProgramIds(
	templates: ScheduleTemplate[],
	schedules?: ChannelSchedule[],
): Set<string> {
	const templateIds = schedules
		? new Set(
			schedules.flatMap((schedule) => [
				schedule.defaultTemplateId,
				...schedule.layers.map((layer) => layer.templateId),
			]),
		)
		: new Set(templates.map((template) => template.id));
	const ids = new Set<string>();
	for (const template of templates) {
		if (!templateIds.has(template.id)) {
			continue;
		}

		for (const slot of template.slots) {
			if (slot.programId) {
				ids.add(slot.programId);
			}
			for (const rule of [slot.preRoll, slot.postRoll]) {
				if (rule?.mode === 'configured') {
					ids.add(rule.config.programId);
				}
			}
			if (slot.midRoll?.mode === 'configured') {
				ids.add(slot.midRoll.config.programId);
			}
			if (slot.filler.mode === 'configured') {
				ids.add(slot.filler.config.programId);
			}
		}
		for (const config of [template.defaultPreRoll, template.defaultPostRoll]) {
			if (config) {
				ids.add(config.programId);
			}
		}
		if (template.defaultMidRoll) {
			ids.add(template.defaultMidRoll.programId);
		}
		if (template.defaultFiller) {
			ids.add(template.defaultFiller.programId);
		}
	}
	for (const schedule of schedules ?? []) {
		if (schedule.defaultProgramId) {
			ids.add(schedule.defaultProgramId);
		}
		for (const layer of schedule.layers) {
			if (layer.programId) {
				ids.add(layer.programId);
			}
		}
		for (const config of [schedule.defaultPreRoll, schedule.defaultPostRoll, schedule.defaultTailFiller]) {
			if (config) {
				ids.add(config.programId);
			}
		}
		if (schedule.defaultMidRoll) {
			ids.add(schedule.defaultMidRoll.programId);
		}
		if (schedule.defaultFiller) {
			ids.add(schedule.defaultFiller.programId);
		}
	}
	return ids;
}

/** Resolve Programs reachable through eligible Sequence steps and similarity sources. */
export function reachableSchedulingPrograms(programs: SchedulingProgram[], rootProgramIds?: Iterable<string>): SchedulingProgram[] {
	const byId = new Map(programs.map((program) => [program.id, program]));
	const pending = rootProgramIds ? [...rootProgramIds] : programs.map((program) => program.id);
	const visited = new Set<string>();
	const result: SchedulingProgram[] = [];
	while (pending.length) {
		const id = pending.pop()!;
		if (visited.has(id)) {
			continue;
		}
		visited.add(id);
		const program = byId.get(id);
		if (!program) {
			continue;
		}
		result.push(program);
		if (program.config.type === 'sequence') {
			pending.push(...eligibleSequenceEntries(program.config).map(entry => entry.programId));
		}
		else if (program.config.type === 'similarity') {
			pending.push(program.config.sourceProgramId);
		}
	}
	return result;
}

/** Follow composite programs and collect only catalog references reachable from the roots. */
export function schedulingCatalogScope(
	programs: SchedulingProgram[],
	rootProgramIds?: Iterable<string>,
): SchedulingCatalogScope {
	const byId = new Map(programs.map((program) => [program.id, program]));
	const itemIds = new Set<string>();
	const aliasItemIds = new Set<string>();
	const ancestorLibraryIds = new Set<string>();
	const groupIds = new Set<string>();
	const libraryIds = new Set<string>();
	const sourceLibraryIds = new Set<string>();
	for (const program of reachableSchedulingPrograms(programs, rootProgramIds)) {
		if (program.config.type === 'sequence' || program.config.type === 'external-media') {
			continue;
		}

		if (program.config.type === 'similarity' || program.config.type === 'theme') {
			program.config.excludedItemIds?.forEach((id) => aliasItemIds.add(id));
		}

		if (program.config.type === 'similarity') {
			const anchor = byId.get(program.config.sourceProgramId);
			if (anchor?.config.type === 'content' && (anchor.config.source.type === 'collection' || anchor.config.source.type === 'ai')) {
				libraryIds.add(anchor.config.source.libraryId);
				sourceLibraryIds.add(anchor.config.source.libraryId);
			}
			continue;
		}

		if (program.config.type === 'theme') {
			libraryIds.add(program.config.libraryId);
			sourceLibraryIds.add(program.config.libraryId);
			continue;
		}

		const source = program.config.source;
		const exclusions = sourceExclusions(source);
		if (exclusions) {
			exclusions.itemIds.forEach(id => aliasItemIds.add(id));
			if ((source.type === 'collection' || source.type === 'ai') && exclusions.groupIds.length) {
				ancestorLibraryIds.add(source.libraryId);
			}
		}
		if (source.type === 'item') {
			itemIds.add(source.itemId);
		}
		else if (source.type === 'group') {
			groupIds.add(source.groupId);
		}
		else if (source.type === 'collection' || source.type === 'ai') {
			sourceLibraryIds.add(source.libraryId);
			source.itemIds.forEach((itemId) => itemIds.add(itemId));
		}
		else if (source.type === 'group-collection') {
			sourceLibraryIds.add(source.libraryId);
			source.groupIds.forEach((groupId) => groupIds.add(groupId));
		}
		else {
			libraryIds.add(source.libraryId);
			sourceLibraryIds.add(source.libraryId);
		}
	}
	return {
		itemIds: [...itemIds].sort(),
		...(aliasItemIds.size > 0 ? { aliasItemIds: [...aliasItemIds].sort() } : {}),
		...(ancestorLibraryIds.size > 0 ? { ancestorLibraryIds: [...ancestorLibraryIds].sort() } : {}),
		groupIds: [...groupIds].sort(),
		sourceLibraryIds: [...sourceLibraryIds].sort(),
		libraryIds: [...libraryIds].sort(),
	};
}

/** Add lookup indexes used repeatedly by selection and health calculations. */
export function indexSchedulingCatalog(catalog: SchedulingCatalog): SchedulingCatalog {
	const mediaById = new Map<string, SchedulableMedia>();
	const mediaByLibrary = new Map<string, SchedulableMedia[]>();
	const mediaByGroup = new Map<string, SchedulableMedia[]>();
	for (const media of catalog.media) {
		mediaById.set(media.id, media);
		const library = mediaByLibrary.get(media.libraryId) ?? [];
		library.push(media);
		mediaByLibrary.set(media.libraryId, library);
		if (media.groupId) {
			const group = mediaByGroup.get(media.groupId) ?? [];
			group.push(media);
			mediaByGroup.set(media.groupId, group);
		}
	}
	return { ...catalog, mediaById, mediaByLibrary, mediaByGroup };
}
