type NonNullish = NonNullable<unknown>;

export type PartialMapper<S, T extends NonNullish> = (item: S) => T | null;

/** What a scan found, where it stopped, or which error stopped it. */
export type ScanResult<S, T extends NonNullish> =
	| { type: 'found'; value: T; last: S }
	| { type: 'end'; last: S | null }
	| { type: 'error'; error: unknown; last: S | null };

/**
 * Scans items until the mapper returns a non-null value.
 *
 * The result carries the last item the generator yielded, so a caller can
 * resume from that point after a match or a failure. A thrown error is
 * returned as data rather than propagated.
 *
 * @template S - The type of the items in the input generator.
 * @template T - The non-nullish type returned by the mapper if an item matches.
 * @param mapper - A function that takes an item of type S and returns a value of type T or null if the item does not match.
 * @param items - An asynchronous generator that provides items of type S to scan.
 * @returns A promise that resolves to a {@link ScanResult}.
 */
export const scan = async <S, T extends NonNullish>(
	mapper: PartialMapper<S, T>,
	items: AsyncGenerator<S, unknown, unknown>,
): Promise<ScanResult<S, T>> => {
	let last: S | null = null;

	try {
		for await (const item of items) {
			last = item;
			const value = mapper(item);
			if (value != null) {
				return { type: 'found', value, last };
			}
		}
		return { type: 'end', last };
	} catch (error) {
		return { type: 'error', error, last };
	}
};

// MARK: in-source tests
if (import.meta.vitest) {
	const { describe, it, expect } = import.meta.vitest;

	const createTextDetector =
		<T extends number, U extends { rev: T; text?: string }>(
			targetText: string,
		): PartialMapper<U, T> =>
		(item) =>
			item.text?.includes(targetText) ? item.rev : null;

	async function* createAsyncGenerator<T>(
		items: ReadonlyArray<T>,
	): AsyncGenerator<T> {
		yield* items;
	}

	async function* createFailingAsyncGenerator<T>(
		items: ReadonlyArray<T>,
		error: unknown,
	): AsyncGenerator<T> {
		yield* items;
		throw error;
	}

	describe('scan', () => {
		it('returns the first mapped value and the item that produced it', async () => {
			const items = [
				{ rev: 12345, text: 'Some text' },
				{ rev: 67890, text: 'Contains test text' },
				{ rev: 54321, text: 'More text' },
			];

			const result = await scan(
				createTextDetector('test'),
				createAsyncGenerator(items),
			);

			expect(result).toEqual({
				type: 'found',
				value: 67890,
				last: items[1],
			});
		});

		it('stops at the first match without consuming the rest', async () => {
			let yielded = 0;
			async function* items() {
				for (const item of [
					{ rev: 1, text: 'Some text' },
					{ rev: 2, text: 'Contains test text' },
					{ rev: 3, text: 'More text' },
				]) {
					yielded += 1;
					yield item;
				}
			}

			await scan(createTextDetector('test'), items());

			expect(yielded).toBe(2);
		});

		it('returns the last item when no item matches', async () => {
			const items = [
				{ rev: 12345, text: 'Some text' },
				{ rev: 67890, text: 'Another text' },
			];

			const result = await scan(
				createTextDetector('test'),
				createAsyncGenerator(items),
			);

			expect(result).toEqual({ type: 'end', last: items[1] });
		});

		it('returns a null last item for an empty generator', async () => {
			const result = await scan(
				createTextDetector('test'),
				createAsyncGenerator([]),
			);

			expect(result).toEqual({ type: 'end', last: null });
		});

		it('returns the error and the last yielded item', async () => {
			const items = [
				{ rev: 12345, text: 'Some text' },
				{ rev: 67890, text: 'Another text' },
			];
			const failure = new Error('Network error');

			const result = await scan(
				createTextDetector('test'),
				createFailingAsyncGenerator(items, failure),
			);

			expect(result).toEqual({
				type: 'error',
				error: failure,
				last: items[1],
			});
		});

		it('returns a null last item when the generator fails before yielding', async () => {
			const failure = new Error('Network error');

			const result = await scan(
				createTextDetector('test'),
				createFailingAsyncGenerator([], failure),
			);

			expect(result).toEqual({ type: 'error', error: failure, last: null });
		});
	});
}
