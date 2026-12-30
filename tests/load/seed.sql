-- A year of traffic in one city: 50k users, 5k open tasks, 195k closed ones, 300k messages.
-- Run on an empty, migrated database. Ids are derived from numbers so load-test.js can guess them.
CREATE FUNCTION pg_temp.uid(seed text) RETURNS uuid LANGUAGE sql IMMUTABLE AS
$$ SELECT overlay(overlay(md5(seed) placing '4' from 13) placing '8' from 17)::uuid $$; -- a valid v4 id

INSERT INTO users (id, email, password, name, "emailVerified", balance, "stripeAccountId", "stripePayoutsEnabled",
                   "lastLatitude", "lastLongitude", "lastLocationUpdatedAt", "createdAt")
SELECT pg_temp.uid('user' || i), 'load' || i || '@test.com', 'x', 'Load ' || i, true, 1000000, 'acct_load_' || i, true,
       40.55 + random() * 0.35, -74.15 + random() * 0.4, now() - random() * interval '30 days', now() - interval '1 day'
FROM generate_series(1, 50000) i;

INSERT INTO orders (id, title, description, "rewardAmount", status, "paymentStatus", latitude, longitude,
                    "requesterId", "helperId", "acceptedAt", "completedAt", "createdAt")
SELECT pg_temp.uid('order' || i), 'Task ' || i, 'Pick up a parcel and bring it to the front desk.', 10 + i % 190,
       CASE WHEN i <= 5000 THEN 'PENDING' WHEN i <= 7000 THEN 'ACCEPTED' ELSE 'COMPLETED' END::orders_status_enum,
       CASE WHEN i <= 7000 THEN 'PAID' ELSE 'PAID_OUT' END,
       40.55 + random() * 0.35, -74.15 + random() * 0.4,
       pg_temp.uid('user' || (1 + i % 25000)),
       CASE WHEN i > 5000 THEN pg_temp.uid('user' || (25001 + i % 25000)) END,
       CASE WHEN i > 5000 THEN now() - interval '2 days' END,
       CASE WHEN i > 7000 THEN now() - interval '1 day' END,
       now() - random() * interval '365 days'
FROM generate_series(1, 200000) i;

INSERT INTO chat_messages ("orderId", "senderId", message, "createdAt")
SELECT pg_temp.uid('order' || n), pg_temp.uid('user' || (1 + n % 25000)), 'On my way, five minutes.', now() - interval '1 day'
FROM (SELECT 5001 + i % 195000 AS n FROM generate_series(1, 300000) i) x;
-- One chat that went on and on, older than most of the others (load-test.js longchat)
INSERT INTO chat_messages ("orderId", "senderId", message, "createdAt")
SELECT pg_temp.uid('order6999'), pg_temp.uid('user7000'), 'Are you there?', now() - interval '300 days' + i * interval '1 second'
FROM generate_series(1, 20000) i;
ANALYZE;
