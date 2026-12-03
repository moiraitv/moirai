import { MediaServerRequestError } from './http.js';
import { MEDIA_LISTING_MAX_BYTES, MEDIA_LISTING_MAX_ITEMS, MEDIA_LISTING_MAX_PAGES } from './limits.js';

/** Bound all pages, decoded bytes, and records used by one remote library scan. */
export class MediaScanBudget {
	private pages = 0;
	private bytes = 0;
	private items = 0;

	/** Claim a request before starting optional additional work. */
	nextPage(): void {
		this.pages += 1;
		if (this.pages > MEDIA_LISTING_MAX_PAGES) {
			throw new MediaServerRequestError('Media server listing exceeds the page limit');
		}
	}

	/** Reject a cumulative response budget before retaining the current chunk. */
	consumeBytes(bytes: number): void {
		this.bytes += bytes;
		if (this.bytes > MEDIA_LISTING_MAX_BYTES) {
			throw new MediaServerRequestError('Media server listing exceeds the byte limit');
		}
	}

	/** Validate each listing independently while charging its records to the shared scan budget. */
	beginListing(): (identifiers: Array<string | undefined>, total: unknown) => void {
		const seen = new Set<string>();
		let declaredTotal: number | undefined;
		return (identifiers, total) => {
			if (total === undefined && declaredTotal !== undefined) {
				throw new MediaServerRequestError('Media server stopped reporting its library total during the listing');
			}

			if (total !== undefined) {
				if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 || total > MEDIA_LISTING_MAX_ITEMS) {
					throw new MediaServerRequestError('Media server reported an invalid library total');
				}
				if (declaredTotal !== undefined && total !== declaredTotal) {
					throw new MediaServerRequestError('Media server changed its library total during the listing');
				}

				declaredTotal = total;
			}

			const remaining = Math.max(identifiers.length, (declaredTotal ?? 0) - seen.size);
			if (this.items + remaining > MEDIA_LISTING_MAX_ITEMS) {
				throw new MediaServerRequestError('Media server listing exceeds the item limit');
			}

			this.items += identifiers.length;
			for (const id of identifiers) {
				if (typeof id !== 'string' || !id || seen.has(id)) {
					throw new MediaServerRequestError('Media server repeated an item or returned an invalid item identifier');
				}
				seen.add(id);
			}
		};
	}
}
