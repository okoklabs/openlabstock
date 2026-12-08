-- OpenLabStock shared PostgreSQL prototype schema.
-- This is an isolated contract fixture, not an automatic production migration.
-- Apply only in a disposable Supabase/PostgreSQL test project after the
-- OKK Lab control-plane migrations 0099-0102 are present.

begin;

create extension if not exists pgcrypto;
create schema if not exists okklab_shared;

create or replace function okklab_shared.current_tenant_id()
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, okklab_shared
as $$
  select nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

create or replace function okklab_shared.current_actor_id()
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, okklab_shared
as $$
  select nullif(current_setting('app.actor_user_id', true), '')::uuid
$$;

create or replace function okklab_shared.current_team_role(p_team_id uuid, p_roles text[])
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, okklab_shared, private
set row_security = off
as $$
  select p_team_id is not null
    and p_team_id = okklab_shared.current_tenant_id()
    and exists (
      select 1
      from private.okklab_team_members member
      join private.okklab_teams team on team.id = member.team_id
      join auth.users account on account.id = member.user_id
      where member.team_id = p_team_id
        and member.user_id = okklab_shared.current_actor_id()
        and member.role = any (p_roles)
        and member.status = 'active'
        and team.status = 'active'
        and account.deleted_at is null
        and account.email_confirmed_at is not null
        and (account.banned_until is null or account.banned_until <= statement_timestamp())
    )
$$;

create or replace function okklab_shared.current_team_member(p_team_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, okklab_shared
as $$
  select okklab_shared.current_team_role(
    p_team_id,
    array['owner', 'admin', 'inventory', 'member', 'viewer']::text[]
  )
$$;

create table okklab_shared.settings (
  team_id uuid not null primary key references private.okklab_teams(id) on delete cascade,
  app_name text not null default 'OpenLabStock' check (char_length(app_name) between 1 and 120),
  lab_name text not null default '' check (char_length(lab_name) <= 200),
  brand_icon_path text check (brand_icon_path is null or char_length(brand_icon_path) <= 500),
  brand_icon_data text,
  brand_icon_version text,
  show_out_of_stock_alerts boolean not null default true,
  show_low_stock_alerts boolean not null default true,
  show_expiry_alerts boolean not null default true,
  constraint okklab_shared_settings_brand_icon_valid check (
    (brand_icon_data is null and brand_icon_version is null)
    or (brand_icon_data is not null
      and brand_icon_version is not null
      and octet_length(brand_icon_data) <= 699075
      and brand_icon_data ~ '^data:image/(png|jpeg|webp);base64,'
      and brand_icon_version ~ '^[0-9a-f]{16}$')
  ),
  updated_at timestamptz not null default now()
);

create table okklab_shared.materials (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references private.okklab_teams(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 200),
  category text not null default '' check (char_length(category) <= 120),
  quantity numeric(18,3) not null default 0 check (quantity >= 0),
  safety_stock numeric(18,3) not null default 0 check (safety_stock >= 0),
  expiry_warning_days integer not null default 30 check (expiry_warning_days between 0 and 3650),
  unit text not null default 'unit' check (char_length(unit) between 1 and 40),
  spec text not null default '' check (char_length(spec) <= 200),
  tracking_mode text not null default 'quantity' check (tracking_mode in ('quantity', 'stateful', 'tracked')),
  position_code_help text not null default '' check (char_length(position_code_help) <= 200),
  usage_context_help text not null default '' check (char_length(usage_context_help) <= 200),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (team_id, id)
);

create unique index okklab_shared_material_name_idx
  on okklab_shared.materials(team_id, lower(btrim(name)))
  where active;
create index okklab_shared_material_team_idx
  on okklab_shared.materials(team_id, active, lower(name));

create table okklab_shared.inventory_statuses (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references private.okklab_teams(id) on delete cascade,
  material_id uuid not null,
  code text not null check (char_length(btrim(code)) between 1 and 80),
  name text not null check (char_length(btrim(name)) between 1 and 120),
  usable boolean not null,
  terminal boolean not null,
  active boolean not null default true,
  sort_order integer not null default 0,
  unique (team_id, id),
  unique (team_id, material_id, code),
  unique (team_id, material_id, name),
  foreign key (team_id, material_id)
    references okklab_shared.materials(team_id, id)
    on delete cascade
);

create index okklab_shared_inventory_status_material_idx
  on okklab_shared.inventory_statuses(team_id, material_id, active, sort_order, name);

create table okklab_shared.inventory_units (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references private.okklab_teams(id) on delete cascade,
  material_id uuid not null,
  unit_type text not null check (unit_type in ('aggregate', 'lot', 'container', 'position')),
  label text not null default '' check (char_length(label) <= 200),
  position_code text not null default '' check (char_length(position_code) <= 120),
  capacity numeric(18,3) not null default 0 check (capacity >= 0),
  expiry_date date,
  note text not null default '' check (char_length(note) <= 2_000),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (team_id, id),
  unique (team_id, material_id, label, position_code),
  foreign key (team_id, material_id)
    references okklab_shared.materials(team_id, id)
    on delete cascade
);

create index okklab_shared_inventory_units_material_idx
  on okklab_shared.inventory_units(team_id, material_id, active, label, position_code);

create table okklab_shared.inventory_unit_balances (
  team_id uuid not null references private.okklab_teams(id) on delete cascade,
  inventory_unit_id uuid not null,
  status_id uuid not null,
  access_scope text not null check (access_scope in ('shared', 'user')),
  owner_user_id text not null default '',
  position_code text not null default '' check (char_length(position_code) <= 120),
  quantity numeric(18,3) not null check (quantity > 0),
  primary key (team_id, inventory_unit_id, status_id, access_scope, owner_user_id, position_code),
  foreign key (team_id, inventory_unit_id)
    references okklab_shared.inventory_units(team_id, id)
    on delete cascade,
  foreign key (team_id, status_id)
    references okklab_shared.inventory_statuses(team_id, id)
    on delete restrict,
  check ((access_scope = 'shared' and owner_user_id = '')
    or (access_scope = 'user' and owner_user_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'))
);

create index okklab_shared_inventory_balances_status_idx
  on okklab_shared.inventory_unit_balances(team_id, status_id);

create table okklab_shared.inventory_events (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references private.okklab_teams(id) on delete cascade,
  material_id uuid not null,
  material_name text not null,
  inventory_unit_id uuid not null,
  inventory_unit_label text not null default '',
  quantity numeric(18,3) not null check (quantity > 0),
  event_type text not null check (event_type in ('use', 'use_correction', 'state_change', 'access_change', 'transfer', 'dispose', 'adjustment')),
  from_status_id uuid,
  from_status_name text not null default '',
  to_status_id uuid,
  to_status_name text not null default '',
  from_access_scope text not null default '',
  from_owner_user_id uuid,
  from_owner_name text not null default '',
  from_position_code text not null default '',
  to_access_scope text not null default '',
  to_owner_user_id uuid,
  to_owner_name text not null default '',
  to_position_code text not null default '',
  actor_user_id uuid,
  counterparty text not null default '',
  note text not null default '',
  correction_of_id uuid,
  occurred_at timestamptz not null default now(),
  unique (team_id, id),
  foreign key (team_id, material_id)
    references okklab_shared.materials(team_id, id)
    on delete restrict,
  foreign key (team_id, inventory_unit_id)
    references okklab_shared.inventory_units(team_id, id)
    on delete restrict,
  foreign key (team_id, from_status_id)
    references okklab_shared.inventory_statuses(team_id, id)
    on delete restrict,
  foreign key (team_id, to_status_id)
    references okklab_shared.inventory_statuses(team_id, id)
    on delete restrict,
  foreign key (team_id, correction_of_id)
    references okklab_shared.inventory_events(team_id, id)
    on delete restrict
);

create index okklab_shared_inventory_events_page_idx
  on okklab_shared.inventory_events(team_id, occurred_at desc, id desc);
create index okklab_shared_inventory_events_unit_idx
  on okklab_shared.inventory_events(team_id, inventory_unit_id, occurred_at desc, id desc);

create table okklab_shared.transactions (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references private.okklab_teams(id) on delete cascade,
  type text not null check (type in ('in', 'out')),
  material_id uuid not null,
  material_name text not null,
  quantity numeric(18,3) not null check (quantity > 0),
  unit text not null,
  actor_user_id uuid,
  actor_name text not null default '',
  group_id text not null default '',
  group_name text not null default '',
  counterparty text not null default '',
  note text not null default '',
  source_type text not null default 'manual' check (source_type in ('manual', 'inventory_adjustment')),
  operation text not null default 'stock' check (operation in ('stock', 'dispose')),
  inventory_unit_id uuid,
  inventory_unit_label text not null default '',
  status_id uuid,
  status_name text not null default '',
  access_scope text not null default '' check (access_scope in ('', 'shared', 'user')),
  owner_user_id uuid,
  owner_name text not null default '',
  position_code text not null default '',
  occurred_at timestamptz not null default now(),
  correction_of_id uuid,
  created_at timestamptz not null default now(),
  unique (team_id, id),
  foreign key (team_id, material_id)
    references okklab_shared.materials(team_id, id)
    on delete restrict,
  foreign key (team_id, inventory_unit_id)
    references okklab_shared.inventory_units(team_id, id)
    on delete restrict,
  foreign key (team_id, status_id)
    references okklab_shared.inventory_statuses(team_id, id)
    on delete restrict,
  foreign key (owner_user_id)
    references auth.users(id)
    on delete set null,
  foreign key (team_id, correction_of_id)
    references okklab_shared.transactions(team_id, id)
    on delete restrict
);

create index okklab_shared_transactions_page_idx
  on okklab_shared.transactions(team_id, occurred_at desc, id desc);
create index okklab_shared_transactions_material_idx
  on okklab_shared.transactions(team_id, material_id, occurred_at desc, id desc);
create index okklab_shared_transactions_unit_idx
  on okklab_shared.transactions(team_id, inventory_unit_id, occurred_at desc, id desc)
  where inventory_unit_id is not null;
create index okklab_shared_transactions_owner_idx
  on okklab_shared.transactions(team_id, owner_user_id, occurred_at desc, id desc)
  where owner_user_id is not null;

create table okklab_shared.stocktakes (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references private.okklab_teams(id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 200),
  status text not null check (status in ('open', 'completed', 'cancelled')),
  created_by_user_id uuid not null,
  created_by_name text not null default '',
  created_at timestamptz not null default now(),
  completed_by_user_id uuid,
  completed_by_name text not null default '',
  completed_at timestamptz,
  cancelled_by_user_id uuid,
  cancelled_by_name text not null default '',
  cancelled_at timestamptz,
  cancellation_reason text not null default '',
  unique (team_id, id)
);

create index okklab_shared_stocktakes_created_idx
  on okklab_shared.stocktakes(team_id, created_at desc, id desc);

create table okklab_shared.stocktake_items (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references private.okklab_teams(id) on delete cascade,
  stocktake_id uuid not null,
  scope_type text not null check (scope_type in ('material', 'inventory_unit')),
  material_id uuid not null,
  material_name text not null,
  material_unit text not null,
  tracking_mode text not null check (tracking_mode in ('quantity', 'stateful', 'tracked')),
  inventory_unit_id uuid,
  inventory_unit_label text not null default '',
  expected_quantity numeric(18,3) not null check (expected_quantity >= 0),
  counted_quantity numeric(18,3) check (counted_quantity is null or counted_quantity >= 0),
  reason text not null default '',
  resolution_note text not null default '',
  counted_by_user_id uuid,
  counted_by_name text not null default '',
  counted_at timestamptz,
  adjustment_transaction_id uuid,
  resolved_at timestamptz,
  unique (team_id, id),
  unique (team_id, stocktake_id, scope_type, material_id, inventory_unit_id),
  foreign key (team_id, stocktake_id)
    references okklab_shared.stocktakes(team_id, id)
    on delete cascade,
  foreign key (team_id, material_id)
    references okklab_shared.materials(team_id, id)
    on delete restrict,
  foreign key (team_id, inventory_unit_id)
    references okklab_shared.inventory_units(team_id, id)
    on delete restrict
);

create index okklab_shared_stocktake_items_lookup_idx
  on okklab_shared.stocktake_items(team_id, stocktake_id, material_name, inventory_unit_label);

create table okklab_shared.audit_logs (
  id bigint generated always as identity primary key,
  team_id uuid not null references private.okklab_teams(id) on delete cascade,
  actor_user_id uuid,
  request_id uuid not null,
  action text not null check (char_length(action) between 1 and 120),
  object_type text not null check (char_length(object_type) between 1 and 120),
  object_id text,
  detail jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now()
);

create index okklab_shared_audit_team_idx
  on okklab_shared.audit_logs(team_id, occurred_at desc, id desc);
create unique index okklab_shared_audit_request_idx
  on okklab_shared.audit_logs(team_id, request_id);

alter table okklab_shared.settings enable row level security;
alter table okklab_shared.settings force row level security;
create policy okklab_shared_settings_select on okklab_shared.settings
  for select using (okklab_shared.current_team_member(team_id));
create policy okklab_shared_settings_insert on okklab_shared.settings
  for insert with check (okklab_shared.current_team_role(team_id, array['owner', 'admin']::text[]));
create policy okklab_shared_settings_update on okklab_shared.settings
  for update using (okklab_shared.current_team_role(team_id, array['owner', 'admin']::text[]))
  with check (okklab_shared.current_team_role(team_id, array['owner', 'admin']::text[]));
create policy okklab_shared_settings_delete on okklab_shared.settings
  for delete using (okklab_shared.current_team_role(team_id, array['owner', 'admin']::text[]));

alter table okklab_shared.materials enable row level security;
alter table okklab_shared.materials force row level security;
create policy okklab_shared_materials_select on okklab_shared.materials
  for select using (okklab_shared.current_team_member(team_id));
create policy okklab_shared_materials_insert on okklab_shared.materials
  for insert with check (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]));
create policy okklab_shared_materials_update on okklab_shared.materials
  for update using (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]))
  with check (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]));
create policy okklab_shared_materials_delete on okklab_shared.materials
  for delete using (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]));

alter table okklab_shared.inventory_statuses enable row level security;
alter table okklab_shared.inventory_statuses force row level security;
create policy okklab_shared_inventory_statuses_select on okklab_shared.inventory_statuses
  for select using (okklab_shared.current_team_member(team_id));
create policy okklab_shared_inventory_statuses_write on okklab_shared.inventory_statuses
  for all using (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]))
  with check (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]));

alter table okklab_shared.inventory_units enable row level security;
alter table okklab_shared.inventory_units force row level security;
create policy okklab_shared_inventory_units_select on okklab_shared.inventory_units
  for select using (okklab_shared.current_team_member(team_id));
create policy okklab_shared_inventory_units_write on okklab_shared.inventory_units
  for all using (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]))
  with check (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]));

alter table okklab_shared.inventory_unit_balances enable row level security;
alter table okklab_shared.inventory_unit_balances force row level security;
create policy okklab_shared_inventory_balances_select on okklab_shared.inventory_unit_balances
  for select using (okklab_shared.current_team_member(team_id));
create policy okklab_shared_inventory_balances_write on okklab_shared.inventory_unit_balances
  for all using (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]))
  with check (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]));

alter table okklab_shared.inventory_events enable row level security;
alter table okklab_shared.inventory_events force row level security;
create policy okklab_shared_inventory_events_select on okklab_shared.inventory_events
  for select using (okklab_shared.current_team_member(team_id));
create policy okklab_shared_inventory_events_insert on okklab_shared.inventory_events
  for insert with check (okklab_shared.current_team_member(team_id));

alter table okklab_shared.transactions enable row level security;
alter table okklab_shared.transactions force row level security;
create policy okklab_shared_transactions_select on okklab_shared.transactions
  for select using (okklab_shared.current_team_member(team_id));
create policy okklab_shared_transactions_insert on okklab_shared.transactions
  for insert with check (okklab_shared.current_team_member(team_id));

alter table okklab_shared.stocktakes enable row level security;
alter table okklab_shared.stocktakes force row level security;
create policy okklab_shared_stocktakes_select on okklab_shared.stocktakes
  for select using (okklab_shared.current_team_member(team_id));
create policy okklab_shared_stocktakes_write on okklab_shared.stocktakes
  for all using (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]))
  with check (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]));

alter table okklab_shared.stocktake_items enable row level security;
alter table okklab_shared.stocktake_items force row level security;
create policy okklab_shared_stocktake_items_select on okklab_shared.stocktake_items
  for select using (okklab_shared.current_team_member(team_id));
create policy okklab_shared_stocktake_items_write on okklab_shared.stocktake_items
  for all using (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]))
  with check (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]));

alter table okklab_shared.audit_logs enable row level security;
alter table okklab_shared.audit_logs force row level security;
create policy okklab_shared_audit_select on okklab_shared.audit_logs
  for select using (okklab_shared.current_team_role(team_id, array['owner', 'admin', 'inventory']::text[]));
create policy okklab_shared_audit_insert on okklab_shared.audit_logs
  for insert with check (okklab_shared.current_team_member(team_id));

revoke all on schema okklab_shared from public;
revoke all on all tables in schema okklab_shared from public, anon, authenticated;
revoke all on all sequences in schema okklab_shared from public, anon, authenticated;

comment on schema okklab_shared is 'Prototype shared tenant schema. Requires a dedicated non-BYPASSRLS runtime role.';
comment on table okklab_shared.transactions is 'Historical inventory facts. Business writes must update material balance and this table in one transaction.';

commit;

