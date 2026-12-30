begin;

-- Additive, member-scoped state. No changes to existing tasks, rewards or pickup jobs.
create table private.day_preferences (
  member_id uuid primary key references public.household_members on delete cascade,
  color text not null check (color in ('periwinkle','sea','lavender','coral')),
  alerts text[] not null default '{}' check (alerts <@ array['activity','chores','star','requests']::text[]),
  quiet_start smallint not null check (quiet_start between 0 and 23),
  quiet_end smallint not null check (quiet_end between 0 and 23),
  favorites text[] not null default '{}' check (cardinality(favorites)<=10),
  updated_at timestamptz not null default now()
);
create table private.day_requests (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households on delete cascade,
  member_id uuid not null references public.household_members on delete cascade,
  item_id uuid not null,
  version text not null,
  kind text not null check (kind in ('help','swap','change')),
  created_at timestamptz not null default now(),
  decision text check (decision in ('seen','declined','reassigned')),
  reviewer_id uuid references public.household_members on delete set null,
  assigned_id uuid references public.household_members on delete set null,
  reviewed_at timestamptz,
  unique (member_id,item_id,version)
);
create index day_requests_family_idx on private.day_requests(household_id,created_at) where decision is null;
create index day_requests_reviewer_idx on private.day_requests(reviewer_id);
create index day_requests_assignee_idx on private.day_requests(assigned_id);
create table private.day_push (
  session_id uuid not null references public.member_sessions(session_id) on delete cascade,
  notice text not null,
  id uuid unique not null default gen_random_uuid(),
  attempts int not null default 1,
  retry_at timestamptz not null default now()+interval '5 minutes',
  accepted_at timestamptz,
  primary key (session_id,notice)
);
alter table private.day_preferences enable row level security;
alter table private.day_requests enable row level security;
alter table private.day_push enable row level security;
revoke all on private.day_preferences,private.day_requests,private.day_push from public,anon,authenticated;

-- A change of ownership, visibility, date or status retires the original request.
create view private.day_open_requests with (security_invoker=true) as
select r.id,r.household_id,r.member_id,r.kind,r.item_id,r.created_at,m.display_name,
  coalesce(t.title,e.title) as title, coalesce(t.due_at,e.starts_at) as due
from private.day_requests r
join public.household_members m on m.id=r.member_id and m.household_id=r.household_id
  and m.active and m.removed_at is null and m.role in ('teen','child')
left join public.tasks t on r.kind<>'change' and t.id=r.item_id and t.household_id=r.household_id
  and t.owner_member_id=m.id and t.visibility='household' and t.deleted_at is null
  and t.status in ('open','in_progress') and t.updated_at::text=r.version
left join public.events e on r.kind='change' and e.id=r.item_id and e.household_id=r.household_id
  and e.visibility='household' and e.deleted_at is null and e.status in ('confirmed','tentative')
  and (e.person_slug=m.slug or (e.person_slug is null and e.owner_member_id=m.id))
  and e.revision::text=r.version and coalesce(e.ends_at,e.starts_at)>now()
where r.decision is null and (e.id is not null or t.id is not null);
revoke all on private.day_open_requests from public,anon,authenticated;
commit;
