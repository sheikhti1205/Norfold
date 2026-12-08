-- Demo content for the 2026-12-08 presentation.
--
-- Two real accounts get a plausible six-month history so the feed, the
-- Recovered tab and Insights have something to show:
--   @sheikhti    646f3abc-bb2b-4809-bfc0-fc28f8daba3c
--   @sanjida_mahi 693aa159-ee7f-4f29-a95e-f56daca4d767
--
-- Nine reports for one account and seven for the other keeps each list on a
-- single page (the Insights totals need the complete list, and the feed page
-- size is 10). Two handovers are already completed between the two accounts,
-- each rated in both directions, so the rating distribution is not empty.
--
-- Idempotent: every row has a fixed id and `on conflict do nothing`. Re-running
-- changes nothing. The DELETE block at the end removes exactly this data.

begin;

insert into public.item_posts
  (id, user_id, type, title, description, category, status, event_date,
   latitude, longitude, location_label, youtube_url, created_at, updated_at)
values
  -- @sheikhti — nine reports, July to December 2026.
  ('demo-2026-shk-01', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', 'LOST',
   'Black leather wallet',
   'Folded black wallet, slightly worn on one corner. Contains my student card and a few taka notes. Lost somewhere between the main gate and the cafeteria.',
   'Bags & Wallets', 'RECOVERED', '2026-07-14', 23.7286, 90.3981, 'Curzon Hall, University of Dhaka',
   null, '2026-07-14T09:12:00.000Z', '2026-07-20T16:40:00.000Z'),

  ('demo-2026-shk-02', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', 'FOUND',
   'Student ID card near the library',
   'Picked up a student ID card from the steps outside the central library. The photo and name are visible, so I am keeping it with the reading room desk until the owner claims it.',
   'Documents & IDs', 'RECOVERED', '2026-08-02', 23.7325, 90.3958, 'Central Library steps',
   null, '2026-08-02T13:05:00.000Z', '2026-08-05T11:20:00.000Z'),

  ('demo-2026-shk-03', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', 'LOST',
   'Silver iPhone 13',
   'Silver iPhone 13 in a clear case, lock screen is a photo of a cat. Slipped out of my bag somewhere in the cafeteria around lunch time.',
   'Phones & Tablets', 'RECOVERED', '2026-08-11', 23.7341, 90.3927, 'Cafeteria, ground floor',
   null, '2026-08-11T14:22:00.000Z', '2026-08-15T10:05:00.000Z'),

  ('demo-2026-shk-04', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', 'LOST',
   'Blue folding umbrella',
   'Navy blue folding umbrella with a wooden handle. Left it in the lecture hall after the afternoon class and it was gone when I came back.',
   'Umbrellas & Bottles', 'CLOSED', '2026-08-23', 23.7298, 90.4002, 'Arts Building, room 204',
   null, '2026-08-23T18:10:00.000Z', '2026-08-28T08:00:00.000Z'),

  ('demo-2026-shk-05', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', 'FOUND',
   'Set of house keys with a red tag',
   'Three keys on a ring with a small red plastic tag. Found on the bench outside the bus stop; handed to the security desk for now.',
   'Keys', 'OPEN', '2026-09-07', 23.7259, 90.3974, 'Bus stop outside the north gate',
   null, '2026-09-07T17:45:00.000Z', '2026-09-07T17:45:00.000Z'),

  ('demo-2026-shk-06', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', 'LOST',
   'Calculus textbook, second edition',
   'Thick calculus textbook with my name written inside the front cover and a few pages already flagged with sticky notes.',
   'Books & Stationery', 'CLOSED', '2026-09-19', 23.7309, 90.3946, 'Science Annex, second floor',
   null, '2026-09-19T11:30:00.000Z', '2026-09-25T09:15:00.000Z'),

  ('demo-2026-shk-07', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', 'FOUND',
   'White wireless earbuds case',
   'White charging case for wireless earbuds, no earbuds inside. Found under a desk in the computer lab.',
   'Audio & Wearables', 'OPEN', '2026-10-05', 23.7272, 90.4029, 'Computer lab, third floor',
   null, '2026-10-05T15:55:00.000Z', '2026-10-05T15:55:00.000Z'),

  ('demo-2026-shk-08', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', 'LOST',
   'Navy blue backpack',
   'Navy blue backpack with a broken right strap and a water bottle in the side pocket. Left it on a chair in the reading room.',
   'Bags & Wallets', 'MATCHED', '2026-11-12', 23.7332, 90.3961, 'Reading room, central library',
   null, '2026-11-12T10:40:00.000Z', '2026-11-13T12:10:00.000Z'),

  ('demo-2026-shk-09', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', 'LOST',
   'Prescription glasses',
   'Thin metal frame prescription glasses in a brown case. Lost near the fountain while walking back from the exam hall.',
   'Watches & Eyewear', 'OPEN', '2026-12-02', 23.7317, 90.3990, 'Fountain, central quadrangle',
   null, '2026-12-02T16:25:00.000Z', '2026-12-02T16:25:00.000Z'),

  -- @sanjida_mahi — seven reports, July to December 2026.
  ('demo-2026-snj-01', '693aa159-ee7f-4f29-a95e-f56daca4d767', 'FOUND',
   'Brown leather wallet',
   'Brown wallet found on a bench near the cafeteria, with a student card visible inside. Kept it safe and handed it back to the owner the same week.',
   'Bags & Wallets', 'RECOVERED', '2026-07-16', 23.7333, 90.3931, 'Bench outside the cafeteria',
   null, '2026-07-16T12:05:00.000Z', '2026-07-20T16:40:00.000Z'),

  ('demo-2026-snj-02', '693aa159-ee7f-4f29-a95e-f56daca4d767', 'FOUND',
   'iPhone 13 in a clear case',
   'Found a silver iPhone 13 in a clear case on a cafeteria table. The lock screen showed a cat photo, which made it easy to confirm the owner.',
   'Phones & Tablets', 'RECOVERED', '2026-08-12', 23.7341, 90.3927, 'Cafeteria, ground floor',
   null, '2026-08-12T09:35:00.000Z', '2026-08-15T10:05:00.000Z'),

  ('demo-2026-snj-03', '693aa159-ee7f-4f29-a95e-f56daca4d767', 'LOST',
   'Student ID card',
   'My student ID card went missing after the morning bus ride. Already replaced it, so this report is closed.',
   'Documents & IDs', 'CLOSED', '2026-09-01', 23.7268, 90.4011, 'North gate bus stop',
   null, '2026-09-01T08:50:00.000Z', '2026-09-06T10:30:00.000Z'),

  ('demo-2026-snj-04', '693aa159-ee7f-4f29-a95e-f56daca4d767', 'FOUND',
   'Grey water bottle with stickers',
   'Grey metal water bottle covered in stickers, left behind in the seminar room after the evening session.',
   'Umbrellas & Bottles', 'OPEN', '2026-09-22', 23.7292, 90.3952, 'Seminar room, Arts Building',
   null, '2026-09-22T19:05:00.000Z', '2026-09-22T19:05:00.000Z'),

  ('demo-2026-snj-05', '693aa159-ee7f-4f29-a95e-f56daca4d767', 'LOST',
   'Grey hoodie',
   'Plain grey hoodie, size medium, left on the back of a chair in the common room. No name inside.',
   'Clothing', 'OPEN', '2026-10-18', 23.7306, 90.3985, 'Common room, second floor',
   null, '2026-10-18T17:20:00.000Z', '2026-10-18T17:20:00.000Z'),

  ('demo-2026-snj-06', '693aa159-ee7f-4f29-a95e-f56daca4d767', 'FOUND',
   'Scientific calculator',
   'Scientific calculator with a cracked corner on the casing. Found in the exam hall after the mid-term paper.',
   'Office Supplies', 'MATCHED', '2026-11-06', 23.7329, 90.4009, 'Exam hall, first floor',
   null, '2026-11-06T13:40:00.000Z', '2026-11-08T09:25:00.000Z'),

  ('demo-2026-snj-07', '693aa159-ee7f-4f29-a95e-f56daca4d767', 'LOST',
   'Gold bracelet',
   'Thin gold bracelet with a small clasp, a gift from my mother. Last seen near the fountain on the way out of the campus.',
   'Accessories & Jewelry', 'OPEN', '2026-12-01', 23.7317, 90.3990, 'Fountain, central quadrangle',
   null, '2026-12-01T18:05:00.000Z', '2026-12-01T18:05:00.000Z')
on conflict (id) do nothing;

-- Two completed handovers between the two accounts, so both see a return in
-- Recovered and a counterpart rating in Insights.
insert into public.successful_returns
  (id, lost_post_id, found_post_id, lost_owner_user_id, helper_user_id,
   external_helper, recovered_at, confirmed_by, created_at,
   lost_post_id_original, found_post_id_original)
values
  ('demo-2026-ret-01',
   'demo-2026-shk-01', 'demo-2026-snj-01',
   '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', '693aa159-ee7f-4f29-a95e-f56daca4d767',
   false, '2026-07-20T16:40:00.000Z', '693aa159-ee7f-4f29-a95e-f56daca4d767',
   '2026-07-20T16:40:00.000Z', 'demo-2026-shk-01', 'demo-2026-snj-01'),
  ('demo-2026-ret-02',
   'demo-2026-shk-03', 'demo-2026-snj-02',
   '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', '693aa159-ee7f-4f29-a95e-f56daca4d767',
   false, '2026-08-15T10:05:00.000Z', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c',
   '2026-08-15T10:05:00.000Z', 'demo-2026-shk-03', 'demo-2026-snj-02')
on conflict (id) do nothing;

-- Both directions rated, so each account has ratings received to average.
insert into public.return_ratings
  (id, successful_return_id, rater_user_id, rated_user_id, score, created_at, updated_at)
values
  ('demo-2026-rate-01',
   'demo-2026-ret-01',
   '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', '693aa159-ee7f-4f29-a95e-f56daca4d767',
   5, '2026-07-20T18:10:00.000Z', '2026-07-20T18:10:00.000Z'),
  ('demo-2026-rate-02',
   'demo-2026-ret-01',
   '693aa159-ee7f-4f29-a95e-f56daca4d767', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c',
   4, '2026-07-20T19:02:00.000Z', '2026-07-20T19:02:00.000Z'),
  ('demo-2026-rate-03',
   'demo-2026-ret-02',
   '646f3abc-bb2b-4809-bfc0-fc28f8daba3c', '693aa159-ee7f-4f29-a95e-f56daca4d767',
   5, '2026-08-15T12:30:00.000Z', '2026-08-15T12:30:00.000Z'),
  ('demo-2026-rate-04',
   'demo-2026-ret-02',
   '693aa159-ee7f-4f29-a95e-f56daca4d767', '646f3abc-bb2b-4809-bfc0-fc28f8daba3c',
   5, '2026-08-15T13:15:00.000Z', '2026-08-15T13:15:00.000Z')
on conflict (id) do nothing;

commit;

-- Removal (run only when the demo data is no longer wanted):
--
-- begin;
-- delete from public.return_ratings where id like 'demo-2026-%';
-- delete from public.successful_returns where id like 'demo-2026-%';
-- delete from public.item_posts where id like 'demo-2026-%';
-- commit;
