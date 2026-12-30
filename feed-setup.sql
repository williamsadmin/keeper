-- Feed tracking for Keeper. Safe to run more than once. (Also at the end of db-setup.sql.)

-- ---------- Feed ----------
-- Each feed you buy (e.g. Layers pellets, Sheep nuts), and a log of what
-- happens to it: bags bought, a new bag opened, or a count of the full bags
-- in store. From the openings Keeper works out how long a bag lasts, so it
-- can say when you'll run out and how much to buy before the shops close
-- (e.g. over Christmas). Shared like the rest of the smallholding.
create table if not exists keeper_feeds (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  category text not null default 'poultry' check (category in ('poultry','livestock')),
  unit text not null default 'bag',
  bag_kg numeric,
  days_per_bag numeric,          -- your own estimate, used until Keeper has worked it out
  warn_days integer not null default 7,
  notes text,
  created_at timestamptz not null default now()
);
create index if not exists keeper_feeds_owner on keeper_feeds (owner_id);

create table if not exists keeper_feed_log (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  feed_id uuid not null references keeper_feeds(id) on delete cascade,
  date date not null,
  kind text not null check (kind in ('bought','opened','stock')),
  quantity numeric not null default 1,
  cost numeric,
  purchase_id uuid references purchases(id) on delete set null,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists keeper_feed_log_owner on keeper_feed_log (owner_id);
create index if not exists keeper_feed_log_feed on keeper_feed_log (feed_id, date);

alter table keeper_feeds enable row level security;
alter table keeper_feed_log enable row level security;
drop policy if exists "keeper_feeds read" on keeper_feeds;
create policy "keeper_feeds read" on keeper_feeds for select using (has_flock_access(owner_id));
drop policy if exists "keeper_feeds write" on keeper_feeds;
create policy "keeper_feeds write" on keeper_feeds for insert with check (has_flock_access(owner_id, 'editor'));
drop policy if exists "keeper_feeds update" on keeper_feeds;
create policy "keeper_feeds update" on keeper_feeds for update using (has_flock_access(owner_id, 'editor'));
drop policy if exists "keeper_feeds delete" on keeper_feeds;
create policy "keeper_feeds delete" on keeper_feeds for delete using (has_flock_access(owner_id, 'editor'));
drop policy if exists "keeper_feed_log read" on keeper_feed_log;
create policy "keeper_feed_log read" on keeper_feed_log for select using (has_flock_access(owner_id));
drop policy if exists "keeper_feed_log write" on keeper_feed_log;
create policy "keeper_feed_log write" on keeper_feed_log for insert with check (has_flock_access(owner_id, 'editor'));
drop policy if exists "keeper_feed_log update" on keeper_feed_log;
create policy "keeper_feed_log update" on keeper_feed_log for update using (has_flock_access(owner_id, 'editor'));
drop policy if exists "keeper_feed_log delete" on keeper_feed_log;
create policy "keeper_feed_log delete" on keeper_feed_log for delete using (has_flock_access(owner_id, 'editor'));

notify pgrst, 'reload schema';
