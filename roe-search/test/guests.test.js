// node --test roe-search/test/
// The guest lists the API sends with each episode: every guest, and the ones in the interview that
// "Skip to interview" names.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { guestLists, NO_GUESTS } from '../src/guests.js';

test('each episode gets all its guests, and the interview guests are the ones marked at_interview', () => {
	const lists = guestLists([
		{ episode_id: 'a', guest_name: 'Danielle', at_interview: 0 },
		{ episode_id: 'a', guest_name: 'Raina Mast', at_interview: 1 },
		{ episode_id: 'b', guest_name: 'Heather Knight', at_interview: 0 },
		{ episode_id: 'a', guest_name: 'Vanessa Hutchinson-Szekely', at_interview: 1 },
	]);
	assert.deepEqual(lists.get('a'), { guests: ['Danielle', 'Raina Mast', 'Vanessa Hutchinson-Szekely'], interview_guests: ['Raina Mast', 'Vanessa Hutchinson-Szekely'] });
	assert.deepEqual(lists.get('b'), { guests: ['Heather Knight'], interview_guests: [] }, 'none marked: the pages name every guest');
});

test('an episode with no guests gets the empty lists', () => {
	assert.equal(guestLists([]).size, 0);
	assert.deepEqual(NO_GUESTS, { guests: [], interview_guests: [] });
});
