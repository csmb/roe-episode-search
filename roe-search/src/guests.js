// The guest lists the API sends with each episode, from episode_guests rows (episode_id, guest_name,
// at_interview): every guest, and the ones in the interview, which "Skip to interview" names when there
// are any (a show with an early and a late guest marks the early ones; most shows mark none).
// The queries sort the interview guests first, then the order the guests were added (rowid), so every page
// lists a show's guests the same way and the button's names lead its guest line.

export const NO_GUESTS = Object.freeze({ guests: [], interview_guests: [] });

export function guestLists(rows) {
	const lists = new Map();
	for (const row of rows) {
		let l = lists.get(row.episode_id);
		if (!l) lists.set(row.episode_id, l = { guests: [], interview_guests: [] });
		l.guests.push(row.guest_name);
		if (row.at_interview) l.interview_guests.push(row.guest_name);
	}
	return lists;
}
