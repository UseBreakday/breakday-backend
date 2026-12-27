create table founding (
  address text primary key references owners(address) on delete cascade,
  joined_at timestamptz not null default now(),
  code text not null unique,
  invited_by text references founding(address) on delete set null,
  check (address <> invited_by),
  rating smallint check (rating between 1 and 5),
  comment_sealed text,
  answered_at timestamptz
);

-- Count only new, owner-funded vaults. Third-party gifts and pre-enrolment activity don't qualify.
create view founding_activity as
with funded as (
  select f.address, e.vault_id,
    count(*) filter (where e.type='deposited' and e.amount>0) as deposits,
    bool_or(e.type='early_asked') as asked,
    bool_or(e.type='early_cancelled') as cancelled,
    bool_or(e.type='opened' and e.at >= v.open_at) as finished
  from founding f join events e on e.owner=f.address
  left join vaults v on v.owner=e.owner and v.id=e.vault_id
  where e.at >= floor(extract(epoch from f.joined_at))
  group by f.address,e.vault_id
  having bool_or(e.type='created') and bool_or(e.type='deposited' and e.amount>0)
)
select f.address,f.invited_by,f.rating,
  count(x.vault_id)::int as vaults,
  bool_or(x.deposits>1) as topped,
  bool_or(x.asked) as asked,bool_or(x.cancelled) as cancelled,
  bool_or(x.finished) as finished,
  exists(select 1 from friends where owner=f.address and created_at>=f.joined_at) as invited
from founding f left join funded x on f.address=x.address
group by f.address;
