-- NexusTeam Portal: security, login sessions, API functions and realtime.
-- Builds on the 6 existing public tables. Safe to run more than once.

create schema if not exists app_private;
revoke all on schema app_private from public, anon, authenticated;

create table if not exists app_private.sessions (
  token      text primary key,
  user_id    text not null references public.users(id) on delete cascade,
  log_id     text,
  last_seen  timestamptz not null default now(),
  away       boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists sessions_user_idx on app_private.sessions(user_id);
create unique index if not exists users_username_lower_idx on public.users (lower(username));
create index if not exists messages_time_idx on public.messages ("timestamp");
create index if not exists messages_chat_idx on public.messages (chat_type, target_id);

-- Lock the tables: the browser can only go through the functions below.
alter table public.users           enable row level security;
alter table public.groups          enable row level security;
alter table public.messages        enable row level security;
alter table public.announcements   enable row level security;
alter table public.activity_logs   enable row level security;
alter table public.portal_settings enable row level security;
revoke all on public.users, public.groups, public.messages, public.announcements,
  public.activity_logs, public.portal_settings from anon, authenticated;

insert into public.users (id, username, password, full_name, department, role)
select 'u_admin', 'admin', 'password123', 'Admin', 'Administration', 'admin'
where not exists (select 1 from public.users where role = 'admin');

insert into public.portal_settings (id, portal_name, department_tagline)
values ('main', 'Portal', '') on conflict (id) do nothing;

-- ---------------------------------------------------------------- helpers
create or replace function app_private.clean_username(v text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(regexp_replace(lower(btrim(coalesce(v, ''), E' \t\r\n')), '^@+', ''), '\s+', '.', 'g')
$$;

create or replace function app_private.auth(p_token text) returns public.users
language plpgsql security definer set search_path = '' as $$
declare u public.users;
begin
  select usr.* into u
  from app_private.sessions s join public.users usr on usr.id = s.user_id
  where s.token = p_token and usr.status = 'active' and s.last_seen > now() - interval '7 days';
  if u.id is null then raise exception 'SESSION_ENDED'; end if;
  return u;
end $$;

create or replace function app_private.require_admin(p_token text) returns public.users
language plpgsql security definer set search_path = '' as $$
declare u public.users := app_private.auth(p_token);
begin
  if u.role <> 'admin' then raise exception 'Only the Admin can do this.'; end if;
  return u;
end $$;

-- Online = has a session that sent a heartbeat in the last 2 minutes.
create or replace function app_private.refresh_presence() returns void
language plpgsql security definer set search_path = '' as $$
begin
  -- close attendance records of tabs that were closed without logging out
  update public.activity_logs l set logout_time = s.last_seen
  from app_private.sessions s
  where s.log_id = l.id and l.logout_time is null and s.last_seen < now() - interval '5 minutes';

  update public.users u set is_online = x.online, last_seen = now()
  from (
    select usr.id, exists (
      select 1 from app_private.sessions s
      where s.user_id = usr.id and not s.away and s.last_seen > now() - interval '2 minutes'
    ) as online
    from public.users usr
  ) x
  where x.id = u.id and u.is_online is distinct from x.online;
end $$;

create or replace function app_private.touch(p_token text) returns void
language plpgsql security definer set search_path = '' as $$
declare s app_private.sessions; u public.users; v_log text;
begin
  select * into s from app_private.sessions where token = p_token for update;
  update app_private.sessions set last_seen = now(), away = false where token = p_token;
  -- the person came back after their record was auto-closed: start a new one
  if s.log_id is not null and exists (
    select 1 from public.activity_logs where id = s.log_id and logout_time is not null
  ) then
    select * into u from public.users where id = s.user_id;
    v_log := 'log_' || gen_random_uuid();
    insert into public.activity_logs (id, user_id, username, full_name, role, login_time)
    values (v_log, u.id, u.username, u.full_name, u.role, now());
    update app_private.sessions set log_id = v_log where token = p_token;
  end if;
end $$;

-- ------------------------------------------------- realtime "something changed"
create or replace function app_private.ping() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(current_setting('app.pinged', true), '') <> '1' then
    perform set_config('app.pinged', '1', true);
    -- carries no data; each browser then re-reads what it is allowed to see
    perform realtime.send('{}'::jsonb, 'changed', 'portal-sync', false);
  end if;
  return null;
end $$;

do $$
declare t text;
begin
  foreach t in array array['users','groups','messages','announcements','activity_logs','portal_settings'] loop
    execute format('drop trigger if exists ping_ins_del on public.%I', t);
    execute format('create trigger ping_ins_del after insert or delete on public.%I for each row execute function app_private.ping()', t);
    execute format('drop trigger if exists ping_upd on public.%I', t);
    execute format('create trigger ping_upd after update on public.%I for each row when (old.* is distinct from new.*) execute function app_private.ping()', t);
  end loop;
end $$;

-- ---------------------------------------------------------------- API: session
create or replace function public.app_public_settings() returns json
language sql security definer set search_path = '' as $$
  select json_build_object('portalName', portal_name, 'departmentTagline', department_tagline)
  from public.portal_settings where id = 'main'
$$;

create or replace function public.app_login(p_username text, p_password text) returns json
language plpgsql security definer set search_path = '' as $$
declare u public.users; v_token text; v_log text;
begin
  select * into u from public.users
  where app_private.clean_username(username) = app_private.clean_username(p_username) limit 1;
  if u.id is null then
    return json_build_object('ok', false, 'error', 'Invalid username. Please contact your Administrator.');
  end if;
  if u.password is distinct from p_password then
    return json_build_object('ok', false, 'error', 'Incorrect password. Only Admin can reset passwords.');
  end if;
  if u.status = 'deactivated' then
    return json_build_object('ok', false, 'error', 'This account is deactivated. Contact your Administrator.');
  end if;

  delete from app_private.sessions where last_seen < now() - interval '7 days';
  v_token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  if u.role = 'member' then
    v_log := 'log_' || gen_random_uuid();
    insert into public.activity_logs (id, user_id, username, full_name, role, login_time)
    values (v_log, u.id, u.username, u.full_name, u.role, now());
  end if;
  insert into app_private.sessions (token, user_id, log_id) values (v_token, u.id, v_log);
  perform app_private.refresh_presence();
  return json_build_object('ok', true, 'token', v_token, 'userId', u.id, 'fullName', u.full_name);
end $$;

create or replace function public.app_logout(p_token text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.activity_logs l set logout_time = now()
  from app_private.sessions s where s.token = p_token and s.log_id = l.id and l.logout_time is null;
  delete from app_private.sessions where token = p_token;
  perform app_private.refresh_presence();
end $$;

create or replace function public.app_heartbeat(p_token text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.auth(p_token);
  perform app_private.touch(p_token);
  perform app_private.refresh_presence();
end $$;

-- tab closed or reloading
create or replace function public.app_go_away(p_token text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update app_private.sessions set away = true, last_seen = now() where token = p_token;
  perform app_private.refresh_presence();
end $$;

-- ---------------------------------------------------------------- API: read
create or replace function public.app_get_state(p_token text) returns json
language plpgsql security definer set search_path = '' as $$
declare me public.users := app_private.auth(p_token); adm boolean;
begin
  perform app_private.touch(p_token);
  perform app_private.refresh_presence();
  adm := me.role = 'admin';

  return json_build_object(
    'users', (select coalesce(json_agg(
        case when adm and u.role = 'member'
          then j.base || jsonb_build_object('password', u.password) else j.base end
        order by u.created_at), '[]'::json)
      from public.users u
      cross join lateral (select jsonb_build_object(
        'id', u.id, 'username', u.username, 'fullName', u.full_name, 'department', u.department,
        'role', u.role, 'status', u.status,
        'isOnline', case when adm or u.id = me.id then u.is_online else false end,
        'lastSeen', case when adm or u.id = me.id then u.last_seen end,
        'createdAt', u.created_at) as base) j
      where adm or u.id = me.id or u.role = 'admin'
        or exists (select 1 from public.groups g where g.member_ids ? me.id and g.member_ids ? u.id)
        or exists (select 1 from public.messages m join public.groups g
                   on m.chat_type = 'group' and m.target_id = g.id
                   where g.member_ids ? me.id and m.sender_id = u.id)),
    'groups', (select coalesce(json_agg(json_build_object(
        'id', g.id, 'name', g.name, 'description', g.description, 'memberIds', g.member_ids,
        'createdBy', g.created_by, 'createdAt', g.created_at) order by g.created_at desc), '[]'::json)
      from public.groups g where adm or g.member_ids ? me.id),
    'messages', (select coalesce(json_agg(json_build_object(
        'id', m.id, 'chatType', m.chat_type, 'targetId', m.target_id, 'senderId', m.sender_id,
        'text', m.text, 'attachment', m.attachment - 'dataUrl', 'timestamp', m."timestamp",
        'readBy', m.read_by) order by m."timestamp"), '[]'::json)
      from (
        select * from public.messages x
        where (x.chat_type = 'private' and (x.sender_id = me.id or x.target_id = me.id))
           or (x.chat_type = 'group' and exists (
                 select 1 from public.groups g where g.id = x.target_id and (adm or g.member_ids ? me.id)))
        order by x."timestamp" desc limit 2000
      ) m),
    'announcements', (select coalesce(json_agg(json_build_object(
        'id', a.id, 'title', a.title, 'priority', a.priority, 'content', a.content,
        'authorName', a.author_name, 'createdAt', a.created_at) order by a.created_at desc), '[]'::json)
      from public.announcements a),
    'activityLogs', (select coalesce(json_agg(json_build_object(
        'id', l.id, 'userId', l.user_id, 'username', l.username, 'fullName', l.full_name, 'role', l.role,
        'loginTime', l.login_time, 'logoutTime', l.logout_time) order by l.login_time desc), '[]'::json)
      from (select * from public.activity_logs where adm order by login_time desc limit 5000) l),
    'settings', public.app_public_settings()
  );
end $$;

create or replace function public.app_get_attachment(p_token text, p_message_id text) returns text
language plpgsql security definer set search_path = '' as $$
declare me public.users := app_private.auth(p_token); v text;
begin
  select m.attachment ->> 'dataUrl' into v from public.messages m
  where m.id = p_message_id and (
    (m.chat_type = 'private' and (m.sender_id = me.id or m.target_id = me.id))
    or (m.chat_type = 'group' and exists (select 1 from public.groups g
          where g.id = m.target_id and (me.role = 'admin' or g.member_ids ? me.id))));
  if v is null then raise exception 'File is no longer available.'; end if;
  return v;
end $$;

-- ---------------------------------------------------------------- API: chat
create or replace function public.app_send_message(
  p_token text, p_id text, p_chat_type text, p_target_id text, p_text text, p_attachment jsonb default null
) returns void
language plpgsql security definer set search_path = '' as $$
declare me public.users := app_private.auth(p_token);
begin
  if jsonb_typeof(p_attachment) = 'null' then p_attachment := null; end if;
  if btrim(coalesce(p_text, '')) = '' and p_attachment is null then
    raise exception 'Message is empty.';
  end if;
  if length(p_text) > 20000 then raise exception 'Message is too long.'; end if;
  if p_attachment is not null and (
       coalesce(p_attachment ->> 'dataUrl', '') not like 'data:%'
       or coalesce(p_attachment ->> 'name', '') = ''
       or length(p_attachment ->> 'dataUrl') > 14100000) then
    raise exception 'Invalid file, or larger than 10 MB.';
  end if;

  if p_chat_type = 'group' then
    if not exists (select 1 from public.groups g
                   where g.id = p_target_id and (me.role = 'admin' or g.member_ids ? me.id)) then
      raise exception 'You are not a member of this group.';
    end if;
  elsif p_chat_type = 'private' then
    if not exists (select 1 from public.users u where u.id = p_target_id and u.status = 'active'
                   and u.id <> me.id and (me.role = 'admin' or u.role = 'admin')) then
      raise exception 'You cannot message this user.';
    end if;
  else
    raise exception 'Invalid chat type.';
  end if;

  insert into public.messages (id, chat_type, target_id, sender_id, text, attachment, read_by)
  values (p_id, p_chat_type, p_target_id, me.id, btrim(coalesce(p_text, ''), E' \t\r\n'),
          p_attachment, jsonb_build_array(me.id))
  on conflict (id) do nothing;
end $$;

create or replace function public.app_mark_read(p_token text, p_ids text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare me public.users := app_private.auth(p_token);
begin
  update public.messages m set read_by = m.read_by || to_jsonb(me.id)
  where m.id = any(p_ids) and not m.read_by ? me.id and (
    (m.chat_type = 'private' and m.target_id = me.id)
    or (m.chat_type = 'group' and exists (select 1 from public.groups g
          where g.id = m.target_id and g.member_ids ? me.id)));
end $$;

-- ---------------------------------------------------------------- API: groups
create or replace function public.app_create_group(
  p_token text, p_id text, p_name text, p_description text, p_member_ids text[]
) returns void
language plpgsql security definer set search_path = '' as $$
declare me public.users := app_private.require_admin(p_token);
begin
  if btrim(coalesce(p_name, '')) = '' then raise exception 'Group name is required.'; end if;
  insert into public.groups (id, name, description, member_ids, created_by)
  values (p_id, btrim(p_name), btrim(coalesce(p_description, '')),
    jsonb_build_array(me.id) || (select coalesce(jsonb_agg(id), '[]'::jsonb) from public.users
                                 where id = any(p_member_ids) and id <> me.id and status = 'active'),
    me.id);
end $$;

create or replace function public.app_add_group_members(p_token text, p_group_id text, p_member_ids text[]) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require_admin(p_token);
  update public.groups g set member_ids = g.member_ids || (
    select coalesce(jsonb_agg(u.id), '[]'::jsonb) from public.users u
    where u.id = any(p_member_ids) and u.status = 'active' and not g.member_ids ? u.id)
  where g.id = p_group_id;
end $$;

create or replace function public.app_remove_group_member(p_token text, p_group_id text, p_member_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare me public.users := app_private.require_admin(p_token);
begin
  if p_member_id = me.id then return; end if;
  update public.groups set member_ids = member_ids - p_member_id where id = p_group_id;
end $$;

create or replace function public.app_delete_group(p_token text, p_group_id text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require_admin(p_token);
  delete from public.messages where chat_type = 'group' and target_id = p_group_id;
  delete from public.groups where id = p_group_id;
end $$;

-- ---------------------------------------------------------------- API: announcements
create or replace function public.app_publish_announcement(p_token text, p_title text, p_priority text, p_content text) returns void
language plpgsql security definer set search_path = '' as $$
declare me public.users := app_private.require_admin(p_token);
begin
  if btrim(coalesce(p_title, '')) = '' or btrim(coalesce(p_content, '')) = '' then
    raise exception 'Title and details are required.';
  end if;
  insert into public.announcements (id, title, priority, content, author_name)
  values ('ann_' || gen_random_uuid(), btrim(p_title), coalesce(p_priority, 'Info'),
          btrim(p_content, E' \t\r\n'), me.full_name || ' (Admin)');
end $$;

create or replace function public.app_delete_announcement(p_token text, p_id text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require_admin(p_token);
  delete from public.announcements where id = p_id;
end $$;

-- ---------------------------------------------------------------- API: members & settings
create or replace function public.app_create_member(
  p_token text, p_full_name text, p_username text, p_department text, p_password text
) returns void
language plpgsql security definer set search_path = '' as $$
declare v_user text := app_private.clean_username(p_username);
begin
  perform app_private.require_admin(p_token);
  if btrim(coalesce(p_full_name, '')) = '' or v_user = '' or btrim(coalesce(p_password, '')) = '' then
    raise exception 'Name, username and password are required.';
  end if;
  if exists (select 1 from public.users where app_private.clean_username(username) = v_user) then
    raise exception 'Username "@%" already exists.', v_user;
  end if;
  insert into public.users (id, username, password, full_name, department, role)
  values ('u_' || gen_random_uuid(), v_user, btrim(p_password), btrim(p_full_name),
          coalesce(nullif(btrim(p_department), ''), 'General'), 'member');
end $$;

create or replace function public.app_set_member_status(p_token text, p_user_id text, p_status text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require_admin(p_token);
  update public.users set status = p_status where id = p_user_id and role = 'member';
  if p_status = 'deactivated' then
    update public.activity_logs l set logout_time = now()
    from app_private.sessions s where s.user_id = p_user_id and s.log_id = l.id and l.logout_time is null;
    delete from app_private.sessions where user_id = p_user_id;
    perform app_private.refresh_presence();
  end if;
end $$;

create or replace function public.app_delete_member(p_token text, p_user_id text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require_admin(p_token);
  if not exists (select 1 from public.users where id = p_user_id and role = 'member' and status = 'deactivated') then
    raise exception 'Deactivate the account before deleting it.';
  end if;
  update public.groups set member_ids = member_ids - p_user_id where member_ids ? p_user_id;
  delete from public.users where id = p_user_id;
end $$;

create or replace function public.app_reset_password(p_token text, p_user_id text, p_password text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require_admin(p_token);
  if length(btrim(coalesce(p_password, ''))) < 4 then
    raise exception 'Password must be at least 4 characters.';
  end if;
  update public.users set password = btrim(p_password) where id = p_user_id and role = 'member';
end $$;

create or replace function public.app_update_admin_profile(p_token text, p_full_name text, p_username text) returns void
language plpgsql security definer set search_path = '' as $$
declare me public.users := app_private.require_admin(p_token);
        v_user text := app_private.clean_username(p_username);
begin
  if btrim(coalesce(p_full_name, '')) = '' or v_user = '' then
    raise exception 'Name and username cannot be empty.';
  end if;
  if exists (select 1 from public.users where id <> me.id and app_private.clean_username(username) = v_user) then
    raise exception 'Username "@%" is already taken.', v_user;
  end if;
  update public.users set full_name = btrim(p_full_name), username = v_user where id = me.id;
end $$;

create or replace function public.app_change_admin_password(p_token text, p_password text) returns void
language plpgsql security definer set search_path = '' as $$
declare me public.users := app_private.require_admin(p_token);
begin
  if length(coalesce(p_password, '')) < 4 then
    raise exception 'Password must be at least 4 characters.';
  end if;
  update public.users set password = p_password where id = me.id;
  delete from app_private.sessions where user_id = me.id and token <> p_token;
end $$;

create or replace function public.app_set_portal_name(p_token text, p_name text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require_admin(p_token);
  if btrim(coalesce(p_name, '')) = '' then raise exception 'Portal name is required.'; end if;
  update public.portal_settings set portal_name = btrim(p_name) where id = 'main';
end $$;

revoke all on all functions in schema app_private from public, anon, authenticated;
