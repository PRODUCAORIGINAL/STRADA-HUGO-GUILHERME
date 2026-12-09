-- STRADA H&G · 03 · revisar e desfazer uma atualização a partir de "Últimas alterações" (só ADM).
-- Supabase > SQL Editor > New query > cole tudo > Run. Pode rodar de novo sem problema.
-- Rode DEPOIS do 02-seguranca-historico-backup.sql.

-- versão em que uma entrada do histórico do app (pelo horário "at") foi publicada
create or replace function public._versao_da_entrada(p_at text) returns bigint
language sql stable security definer set search_path = public as $$
  select min(id) from public.app_state_versoes
   where state_id = 'main' and data->'history' @> jsonb_build_array(jsonb_build_object('at', p_at))
$$;

-- o que aquela publicação mudou (dia por dia, bloco por bloco)
create or replace function public.revisar_entrada(p_at text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare vid bigint; pid bigint; a jsonb; b jsonb; vat timestamptz; vus text; mud jsonb := '[]'::jsonb; ent jsonb; k text;
begin
  if not public.sou_adm() then raise exception 'só ADM' using errcode = '42501'; end if;
  vid := public._versao_da_entrada(p_at);
  if vid is null then return jsonb_build_object('ok', false, 'motivo', 'versão não encontrada'); end if;
  select data, updated_at, usuario into a, vat, vus from public.app_state_versoes where id = vid;
  select data into b from public.app_state_versoes where state_id = 'main' and id < vid order by id desc limit 1;
  if b is null then return jsonb_build_object('ok', false, 'motivo', 'é a primeira versão guardada'); end if;

  select coalesce(jsonb_agg(e->>'what'), '[]'::jsonb) into ent
    from jsonb_array_elements(coalesce(a->'history', '[]')) e
   where e->>'action' <> 'Publicou'
     and not exists (select 1 from jsonb_array_elements(coalesce(b->'history', '[]')) x where x->>'at' = e->>'at' and x->>'what' = e->>'what');

  -- dias
  select coalesce(jsonb_agg(m), '[]'::jsonb) into mud from (
    select jsonb_build_object('onde', coalesce(nd->>'dd', bd->>'dd') || '/' || coalesce(nd->>'mm', bd->>'mm') ||
             coalesce(' · ' || (nd->>'city'), ''), 'dia', coalesce(nd->>'id', bd->>'id'), 'campo', f, 'antes', bd -> f, 'depois', nd -> f) m
      from jsonb_array_elements(coalesce(b->'days', '[]')) bd
      full join jsonb_array_elements(coalesce(a->'days', '[]')) nd on nd->>'id' = bd->>'id',
      lateral (select x f from jsonb_object_keys(coalesce(bd, '{}')) x union select x from jsonb_object_keys(coalesce(nd, '{}')) x) ff
     where (bd -> f) is distinct from (nd -> f)
     limit 40) t;
  -- o resto (avisos, artístico...)
  for k in select x from jsonb_object_keys(a) x union select x from jsonb_object_keys(b) x loop
    if k not in ('days', 'history', 'updatedAt', 'version') and (a -> k) is distinct from (b -> k) then
      mud := mud || jsonb_build_array(jsonb_build_object('onde', k, 'campo', k, 'antes', b -> k, 'depois', a -> k));
    end if;
  end loop;

  return jsonb_build_object('ok', true, 'id', vid, 'updated_at', vat, 'usuario', vus, 'entradas', ent, 'mudancas', mud);
end $$;

-- desfaz só o que aquela publicação mudou; o que outras pessoas mudaram depois continua
create or replace function public.desfazer_entrada(p_at text, p_client text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare vid bigint; a jsonb; b jsonb; cur record; res jsonb := '{}'::jsonb; k text; v jsonb;
        conflitos text[] := '{}'; quando timestamptz := clock_timestamp(); quem text; vat timestamptz;
begin
  if not public.sou_adm() then raise exception 'só ADM pode desfazer' using errcode = '42501'; end if;
  vid := public._versao_da_entrada(p_at);
  if vid is null then return jsonb_build_object('ok', false, 'motivo', 'versão não encontrada'); end if;
  select data, updated_at into a, vat from public.app_state_versoes where id = vid;
  select data into b from public.app_state_versoes where state_id = 'main' and id < vid order by id desc limit 1;
  if b is null then return jsonb_build_object('ok', false, 'motivo', 'é a primeira versão guardada'); end if;
  if exists (select 1 from public.app_state s, jsonb_array_elements(coalesce(s.data->'history', '[]')) e
              where s.id = 'main' and e->>'action' = 'Desfez' and e->>'ref' = p_at) then
    return jsonb_build_object('ok', false, 'motivo', 'já foi desfeita');
  end if;

  select data, updated_at into cur from public.app_state where id = 'main' for update;
  -- base = depois da publicação, novo = antes dela, atual = como está agora
  for k in select x from jsonb_object_keys(a) x union select x from jsonb_object_keys(b) x union select x from jsonb_object_keys(cur.data) x loop
    if k in ('history', 'updatedAt', 'version') then
      v := cur.data -> k;
    elsif k = 'days' then
      select m.conflitos, m.v into conflitos, v from public._mesclar_dias(a->k, b->k, cur.data->k, conflitos) m;
    else
      select m.conflitos, m.v into conflitos, v from public._mesclar_valor(a->k, b->k, cur.data->k, k, conflitos) m;
    end if;
    if v is not null then res := res || jsonb_build_object(k, v); end if;
  end loop;

  select coalesce((select pe->>'name' from jsonb_array_elements(coalesce(cur.data->'people', '[]')) pe where pe->>'id' = p.pessoa_id), p.usuario)
    into quem from public.perfis p where p.user_id = auth.uid();
  res := jsonb_set(res, '{history}', jsonb_build_array(jsonb_build_object(
           'at', to_char(quando at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'by', coalesce(quem, 'Produção'),
           'action', 'Desfez', 'what', 'Atualização de ' || to_char(vat at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI'),
           'day', '', 'pub', true, 'ref', p_at)) || coalesce(res->'history', '[]'::jsonb));
  res := jsonb_set(res, '{updatedAt}', to_jsonb(to_char(quando at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));

  perform set_config('strada.resumo', 'Desfez a atualização de ' || to_char(vat at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI'), true);
  update public.app_state set data = res, updated_at = quando, updated_by = p_client where id = 'main';
  return jsonb_build_object('ok', true, 'updated_at', quando, 'conflitos', to_jsonb(conflitos));
end $$;

revoke all on function public._versao_da_entrada(text) from public, anon, authenticated;
revoke all on function public.revisar_entrada(text) from public, anon;
revoke all on function public.desfazer_entrada(text, text) from public, anon;
grant execute on function public.revisar_entrada(text) to authenticated;
grant execute on function public.desfazer_entrada(text, text) to authenticated;
