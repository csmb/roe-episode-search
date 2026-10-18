// The chapters the API sends with an episode: episodes.chapters (JSON, written by roe-pipeline/src/chapters.js and
// scripts/generate-chapters.js) as a list, and their count for the lists of episodes. A stored value that doesn't
// read gives no chapters, never an error: the count in SQL checks json_valid first, because json_array_length on a
// bad value would fail the whole query, and with it every episode on /episodes.

/** SQL for an episode's number of chapters (0 for none, or a value that isn't a JSON array). */
export const chapterCount = (col) => `CASE WHEN json_valid(${col}) THEN json_array_length(${col}) ELSE 0 END`;

/**
 * The stored chapters as [{start_ms, title}], keeping only well-formed ones.
 * @returns {{chapters: Array<{start_ms: number, title: string}>, bad: boolean}} bad: the value didn't read, or had a
 *   chapter that wasn't well-formed (worth a log line)
 */
export function parseChapters(value) {
	if (value == null || value === '') return { chapters: [], bad: false };
	let list;
	try {
		list = JSON.parse(value);
	} catch {
		return { chapters: [], bad: true };
	}
	if (!Array.isArray(list)) return { chapters: [], bad: true };
	const chapters = list
		.filter((c) => Number.isInteger(c?.start_ms) && c.start_ms >= 0 && typeof c.title === 'string' && c.title.trim())
		.map((c) => ({ start_ms: c.start_ms, title: c.title.trim() }));
	return { chapters, bad: chapters.length !== list.length };
}
