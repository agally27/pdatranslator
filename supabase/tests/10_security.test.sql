-- Security tests for the migrations: grants, Row Level Security and
-- cross-owner guards, using two users (A and B) and the anon role.
-- Every check raises an exception on failure; psql runs with ON_ERROR_STOP.

\set a '00000000-0000-4000-8000-00000000000a'
\set b '00000000-0000-4000-8000-00000000000b'

-- ── Setup (as the database owner) ─────────────────────────────────────────
insert into auth.users (id, email, raw_user_meta_data) values
  (:'a', 'a@example.test', '{"display_name":"Parent A"}'),
  (:'b', 'b@example.test', '{}');

insert into public.knowledge_articles (slug, category, title, summary, evidence, review_date, status, embedding) values
  ('published-one', 'communication', 'Published', 'Summary', 'general_guidance', current_date, 'published', array_fill(0.1::real, array[1536])::extensions.vector),
  ('draft-one', 'communication', 'Draft', 'Summary', 'general_guidance', current_date, 'draft', null);

do $$
begin
  assert (select count(*) from public.profiles) = 2, 'new-user trigger should create a profile per user';
  assert (select count(*) from public.user_settings where share_profile_with_ai = false) = 2, 'settings rows should exist with sharing off';
  assert (select display_name from public.profiles where id = '00000000-0000-4000-8000-00000000000a') = 'Parent A', 'display name copied from sign-up metadata';
end $$;

-- ── User A creates data through the API role ──────────────────────────────
begin;
set local request.jwt.claim.sub = :'a';
set local role authenticated;
insert into public.child_profiles (id, user_id, preferred_name, interests)
  values ('10000000-0000-4000-8000-00000000000a', :'a', 'Robin', 'trains');
insert into public.communication_preferences (user_id, child_profile_id, key, statement, category, source)
  values (:'a', '10000000-0000-4000-8000-00000000000a', 'humour_helps', 'Humour can be helpful.', 'confirmed', 'parent');
insert into public.translations (id, user_id, child_profile_id, original, result)
  values ('20000000-0000-4000-8000-00000000000a', :'a', '10000000-0000-4000-8000-00000000000a', 'Put your shoes on.', '{}');
insert into public.translation_feedback (user_id, translation_id, alternative_id, style, feedback)
  values (:'a', '20000000-0000-4000-8000-00000000000a', 'alt_1', 'playful', 'worked');
insert into public.saved_translations (user_id, translation_id, alternative_id, style, text, original)
  values (:'a', '20000000-0000-4000-8000-00000000000a', 'alt_1', 'playful', 'The shoes are waiting.', 'Put your shoes on.');
insert into public.conversations (id, user_id, title)
  values ('30000000-0000-4000-8000-00000000000a', :'a', 'Mornings');
insert into public.messages (user_id, conversation_id, role, content)
  values (:'a', '30000000-0000-4000-8000-00000000000a', 'user', 'Hello');
update public.user_settings set selected_child_profile_id = '10000000-0000-4000-8000-00000000000a', share_profile_with_ai = true where user_id = :'a';
update public.profiles set display_name = 'A again' where id = :'a';
do $$
begin
  assert (select count(*) from public.child_profiles) = 1, 'A sees own child profile';
  assert (select count(*) from public.messages) = 1, 'A sees own message';
  assert (select count(*) from public.profiles) = 1, 'A sees only own profile';
end $$;
commit;

-- ── User B cannot see or change A's data ──────────────────────────────────
begin;
set local request.jwt.claim.sub = :'b';
set local role authenticated;
do $$
declare
  n integer;
  t text;
begin
  foreach t in array array['child_profiles','communication_preferences','translations','translation_feedback','saved_translations','conversations','messages'] loop
    execute format('select count(*) from public.%I', t) into n;
    assert n = 0, format('B must not see rows in %s (saw %s)', t, n);
  end loop;
  assert (select count(*) from public.profiles) = 1, 'B sees only own profile';
  assert (select count(*) from public.user_settings) = 1, 'B sees only own settings';

  update public.child_profiles set notes = 'tampered' where id = '10000000-0000-4000-8000-00000000000a';
  get diagnostics n = row_count; assert n = 0, 'B must not update A''s child profile';
  delete from public.translations where id = '20000000-0000-4000-8000-00000000000a';
  get diagnostics n = row_count; assert n = 0, 'B must not delete A''s translation';
  update public.profiles set display_name = 'tampered' where id = '00000000-0000-4000-8000-00000000000a';
  get diagnostics n = row_count; assert n = 0, 'B must not update A''s profile';

  begin
    insert into public.child_profiles (user_id, preferred_name) values ('00000000-0000-4000-8000-00000000000a', 'Impostor');
    raise exception 'B inserted a row owned by A';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.child_profiles set user_id = '00000000-0000-4000-8000-00000000000a' where user_id = '00000000-0000-4000-8000-00000000000b';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.translations (user_id, child_profile_id, original, result)
      values ('00000000-0000-4000-8000-00000000000b', '10000000-0000-4000-8000-00000000000a', 'x', '{}');
    raise exception 'B linked a translation to A''s child profile';
  exception when raise_exception then
    if sqlerrm not like '%does not belong%' then raise; end if;
  end;
  begin
    insert into public.messages (user_id, conversation_id, role, content)
      values ('00000000-0000-4000-8000-00000000000b', '30000000-0000-4000-8000-00000000000a', 'user', 'x');
    raise exception 'B wrote into A''s conversation';
  exception when raise_exception then
    if sqlerrm not like '%does not belong%' then raise; end if;
  end;
  begin
    insert into public.translation_feedback (user_id, translation_id, alternative_id, style, feedback)
      values ('00000000-0000-4000-8000-00000000000b', '20000000-0000-4000-8000-00000000000a', 'alt_1', 'playful', 'worked');
    raise exception 'B left feedback on A''s translation';
  exception when raise_exception then
    if sqlerrm not like '%does not belong%' then raise; end if;
  end;
  begin
    update public.user_settings set selected_child_profile_id = '10000000-0000-4000-8000-00000000000a';
    raise exception 'B selected A''s child profile';
  exception when raise_exception then
    if sqlerrm not like '%does not belong%' then raise; end if;
  end;
end $$;
commit;

-- ── Constraints hold even for direct API writes ───────────────────────────
begin;
set local request.jwt.claim.sub = :'b';
set local role authenticated;
do $$
begin
  begin
    insert into public.child_profiles (user_id, preferred_name) values ('00000000-0000-4000-8000-00000000000b', repeat('x', 61));
    raise exception 'over-long name accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.communication_preferences (user_id, key, statement, category, source)
      values ('00000000-0000-4000-8000-00000000000b', 'humour_helps', 'x', 'certain', 'ai');
    raise exception 'unknown preference category accepted';
  exception when check_violation then null;
  end;
end $$;
commit;

-- ── Knowledge base: readable, never writable through the API ──────────────
begin;
set local request.jwt.claim.sub = :'b';
set local role authenticated;
do $$
begin
  assert (select count(*) from public.knowledge_articles) = 1, 'signed-in users see published articles only';
  begin
    insert into public.knowledge_articles (slug, category, title, summary, evidence, review_date) values ('x', 'c', 't', 's', 'general_guidance', current_date);
    raise exception 'authenticated user wrote to the knowledge base';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.knowledge_articles set title = 'tampered';
    raise exception 'authenticated user updated the knowledge base';
  exception when insufficient_privilege then null;
  end;
end $$;
commit;

-- ── Anonymous visitors ────────────────────────────────────────────────────
begin;
set local role anon;
do $$
declare t text;
begin
  assert (select count(*) from public.knowledge_articles) = 1, 'anon sees published articles';
  assert (select count(*) from public.match_knowledge_articles(array_fill(0.1::real, array[1536])::extensions.vector, 3)) = 1, 'anon can run vector search';
  foreach t in array array['profiles','user_settings','child_profiles','communication_preferences','translations','translation_feedback','saved_translations','conversations','messages'] loop
    begin
      execute format('select count(*) from public.%I', t);
      raise exception 'anon could read %', t;
    exception when insufficient_privilege then null;
    end;
  end loop;
  begin
    insert into public.child_profiles (user_id) values ('00000000-0000-4000-8000-00000000000a');
    raise exception 'anon could insert a child profile';
  exception when insufficient_privilege then null;
  end;
end $$;
commit;

-- ── Deletion behaviour ────────────────────────────────────────────────────
begin;
set local request.jwt.claim.sub = :'a';
set local role authenticated;
delete from public.child_profiles where id = '10000000-0000-4000-8000-00000000000a';
do $$
begin
  assert (select count(*) from public.communication_preferences) = 0, 'deleting a child removes its preferences';
  assert (select count(*) from public.translations where child_profile_id is null) = 1, 'history is kept but unlinked';
  assert (select selected_child_profile_id from public.user_settings) is null, 'selection is cleared';
end $$;
commit;

-- Account deletion: removing the auth user removes everything they own.
delete from auth.users where id = :'a';
do $$
declare n integer; t text;
begin
  foreach t in array array['profiles','user_settings','child_profiles','communication_preferences','translations','translation_feedback','saved_translations','conversations','messages'] loop
    execute format('select count(*) from public.%I where %s = %L', t, case when t = 'profiles' then 'id' else 'user_id' end, '00000000-0000-4000-8000-00000000000a') into n;
    assert n = 0, format('%s still has rows for a deleted user', t);
  end loop;
  assert (select count(*) from public.profiles where id = '00000000-0000-4000-8000-00000000000b') = 1, 'other users are untouched';
end $$;

\echo 'All database security tests passed'
