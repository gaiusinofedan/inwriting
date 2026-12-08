-- Public, read-only note links. Run once in the Supabase SQL editor.
-- Tokens are random UUIDs and only reveal title/text for the single linked note.

create table if not exists public.public_note_shares (
  note_id text primary key references public.notes(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  token text not null unique,
  created_at timestamptz not null default now()
);

alter table public.public_note_shares enable row level security;
revoke all on public.public_note_shares from anon, authenticated;

create or replace function public.get_public_note(p_token text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'title', coalesce(n.title, ''),
    'text', coalesce(n.text, '')
  )
  from public.public_note_shares s
  join public.notes n on n.id = s.note_id
  where s.token = p_token and n.type = 'doc'
  limit 1;
$$;

create or replace function public.get_public_note_share_token(p_note_id text)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  return (
    select s.token
    from public.public_note_shares s
    where s.note_id = p_note_id and s.owner_id = auth.uid()
  );
end;
$$;

create or replace function public.create_public_note_share(p_note_id text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_token text;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  select token into v_token
  from public.public_note_shares
  where note_id = p_note_id and owner_id = auth.uid();
  if found then
    return v_token;
  end if;

  insert into public.public_note_shares (note_id, owner_id, token)
  select n.id, n.user_id, gen_random_uuid()::text
  from public.notes n
  where n.id = p_note_id and n.user_id = auth.uid() and n.type = 'doc'
  on conflict (note_id) do update set token = excluded.token
  returning token into v_token;

  if v_token is null then
    raise exception 'Note not found or not owned by current user';
  end if;
  return v_token;
end;
$$;

create or replace function public.revoke_public_note_share(p_note_id text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  deleted_count integer;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  delete from public.public_note_shares
  where note_id = p_note_id and owner_id = auth.uid();
  get diagnostics deleted_count = row_count;
  return deleted_count > 0;
end;
$$;

revoke all on function public.get_public_note(text) from public;
revoke all on function public.get_public_note_share_token(text) from public;
revoke all on function public.create_public_note_share(text) from public;
revoke all on function public.revoke_public_note_share(text) from public;
grant execute on function public.get_public_note(text) to anon, authenticated;
grant execute on function public.get_public_note_share_token(text) to authenticated;
grant execute on function public.create_public_note_share(text) to authenticated;
grant execute on function public.revoke_public_note_share(text) to authenticated;

notify pgrst, 'reload schema';
