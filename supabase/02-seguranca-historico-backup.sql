-- STRADA H&G · 02 · edição sem perda, permissão no servidor, histórico com desfazer e backup diário.
-- Supabase > SQL Editor > New query > cole tudo > Run. Pode rodar de novo sem problema.
-- Rode DEPOIS do login-real.sql. Junto com este arquivo, suba o boot.js novo no GitHub
-- (o boot.js antigo grava direto na tabela, e isto fecha essa porta).
--
-- O que muda:
-- 1) Ninguém mais grava a logística inteira por cima. O app manda a versão dele e o banco junta
--    só o que a pessoa mudou com o que outros mudaram ao mesmo tempo, dia por dia e bloco por bloco
--    (voos, vans, hotel, roteiro...). Se duas pessoas mudarem o MESMO bloco do MESMO dia, vale o
--    que chegou primeiro e o segundo recebe "outra pessoa publicou antes".
-- 2) Editor que não é ADM só consegue mudar os dias, avisos, checklist, artístico e histórico.
--    Lista de pessoas, quem edita o quê, equipes, contatos e dados da turnê: só ADM.
-- 3) Cada publicação vira uma versão guardada (últimas 400). O ADM volta qualquer uma pelo app.
-- 4) Todo dia às 4h (Brasília) o banco guarda uma cópia de tudo (últimos 30 dias).

-- ============ 1) Versões (histórico com desfazer) ============
create table if not exists public.app_state_versoes (
  id          bigserial primary key,
  state_id    text not null,
  data        jsonb not null,
  updated_at  timestamptz not null,
  updated_by  text,
  usuario     text,
  resumo      text,
  criado_em   timestamptz not null default now()
);
create index if not exists app_state_versoes_busca on public.app_state_versoes (state_id, updated_at desc);
alter table public.app_state_versoes enable row level security;
revoke all on public.app_state_versoes from anon, authenticated;
grant select (id, state_id, updated_at, usuario, resumo, criado_em) on public.app_state_versoes to authenticated;
drop policy if exists versoes_adm on public.app_state_versoes;
create policy versoes_adm on public.app_state_versoes for select to authenticated using (public.sou_adm());

create or replace function public._guardar_versao() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.app_state_versoes (state_id, data, updated_at, updated_by, usuario, resumo)
  values (new.id, new.data, new.updated_at, new.updated_by,
          (select usuario from public.perfis where user_id = auth.uid()),
          nullif(current_setting('strada.resumo', true), ''));
  -- guarda só as 400 mais recentes
  delete from public.app_state_versoes
   where state_id = new.id
     and id < (select min(id) from (select id from public.app_state_versoes where state_id = new.id order by id desc limit 400) t);
  return new;
end $$;
drop trigger if exists guardar_versao on public.app_state;
create trigger guardar_versao after insert or update of data on public.app_state
  for each row execute function public._guardar_versao();

-- a versão que está no ar agora vira a primeira do histórico
insert into public.app_state_versoes (state_id, data, updated_at, updated_by, resumo)
select s.id, s.data, s.updated_at, s.updated_by, 'Versão inicial do histórico'
  from public.app_state s
 where not exists (select 1 from public.app_state_versoes v where v.state_id = s.id);

-- ============ 2) Junção (merge) de três vias ============
-- b = versão que a pessoa abriu, n = versão que ela quer publicar, c = versão que está no banco agora.
create or replace function public._mesclar_valor(b jsonb, n jsonb, c jsonb, onde text, inout conflitos text[], out v jsonb)
language plpgsql immutable as $$
begin
  if n is not distinct from b then v := c;          -- a pessoa não mexeu aqui
  elsif c is not distinct from b then v := n;       -- só a pessoa mexeu
  elsif c is not distinct from n then v := n;       -- as duas mudanças são iguais
  else v := c; conflitos := conflitos || onde;      -- as duas mexeram no mesmo bloco: vale o primeiro
  end if;
end $$;

create or replace function public._mesclar_dias(b jsonb, n jsonb, c jsonb, inout conflitos text[], out v jsonb)
language plpgsql immutable as $$
declare
  r record; f text; bd jsonb; nd jsonb; cd jsonb; md jsonb; fv jsonb;
  saida jsonb := '[]'::jsonb;
begin
  for r in
    with bb as (select e->>'id' id, e from jsonb_array_elements(coalesce(b, '[]')) e),
         nn as (select e->>'id' id, e, o from jsonb_array_elements(coalesce(n, '[]')) with ordinality x(e, o)),
         cc as (select e->>'id' id, e, o from jsonb_array_elements(coalesce(c, '[]')) with ordinality x(e, o)),
         ids as (select id from bb union select id from nn union select id from cc)
    select ids.id, bb.e be, nn.e ne, cc.e ce, nn.o no_, cc.o co
      from ids left join bb using (id) left join nn using (id) left join cc using (id)
     order by coalesce(nn.o, cc.o), cc.o
  loop
    bd := r.be; nd := r.ne; cd := r.ce;
    if nd is distinct from bd and cd is distinct from bd and nd is distinct from cd then
      if nd is null then md := cd;                  -- a pessoa apagou o dia, outro mexeu nele: fica o dia
      elsif cd is null then md := nd;               -- outro apagou, a pessoa mexeu: fica o dia
      else                                          -- as duas mexeram no dia: junta campo por campo
        md := '{}'::jsonb;
        for f in select k from jsonb_object_keys(coalesce(bd, '{}')) k union select k from jsonb_object_keys(nd) k union select k from jsonb_object_keys(cd) k loop
          select m.conflitos, m.v into conflitos, fv
            from public._mesclar_valor(bd -> f, nd -> f, cd -> f, 'dia ' || coalesce(cd->>'dd', '?') || '/' || coalesce(cd->>'mm', '?') || ' · ' || f, conflitos) m;
          if fv is not null then md := md || jsonb_build_object(f, fv); end if;
        end loop;
      end if;
    else
      select m.conflitos, m.v into conflitos, md from public._mesclar_valor(bd, nd, cd, 'dia ' || r.id, conflitos) m;
    end if;
    if md is not null and jsonb_typeof(md) <> 'null' then saida := saida || jsonb_build_array(md); end if;
  end loop;
  v := saida;
end $$;

-- histórico de ações do app: soma as entradas novas dos dois lados (não é conflito)
create or replace function public._mesclar_hist(b jsonb, n jsonb, c jsonb) returns jsonb
language sql immutable as $$
  with todos as (
    select e, 1 pri from jsonb_array_elements(coalesce(n, '[]')) e
    union all
    select e, 2 from jsonb_array_elements(coalesce(c, '[]')) e
     where not exists (select 1 from jsonb_array_elements(coalesce(b, '[]')) x where x - 'pub' = e - 'pub')
  ), unicos as (
    select distinct on (e - 'pub') e from todos order by e - 'pub', pri
  )
  select coalesce(jsonb_agg(e order by e->>'at' desc), '[]'::jsonb)
    from (select e from unicos order by e->>'at' desc limit 300) t
$$;

-- campos que um editor (não ADM) pode mudar; o resto é só ADM
create or replace function public._campo_de_editor(k text) returns boolean
language sql immutable as $$
  select k in ('days', 'history', 'notices', 'checklist', 'artists', 'updatedAt', 'version') or left(k, 1) = '_'
$$;

-- ============ 3) Publicar (o app chama isto em vez de gravar na tabela) ============
create or replace function public.publicar_estado(p_novo jsonb, p_base_at timestamptz, p_client text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  eu public.perfis%rowtype;
  cur record; base jsonb; res jsonb := '{}'::jsonb; k text; v jsonb;
  conflitos text[] := '{}'; negado text[] := '{}'; mudou text[] := '{}';
  quando timestamptz := clock_timestamp();
begin
  select * into eu from public.perfis where user_id = auth.uid();
  if not found or not (eu.adm or eu.pode_editar) then
    raise exception 'sem permissão para editar' using errcode = '42501';
  end if;
  if p_novo is null or jsonb_typeof(p_novo) <> 'object' then
    raise exception 'logística inválida';
  end if;

  select data, updated_at into cur from public.app_state where id = 'main' for update;
  if not found then                                  -- banco vazio: primeira gravação
    perform set_config('strada.resumo', 'Primeira versão', true);
    insert into public.app_state (id, data, updated_at, updated_by) values ('main', p_novo, quando, p_client);
    return jsonb_build_object('ok', true, 'updated_at', quando, 'mesclado', false, 'conflitos', '[]'::jsonb);
  end if;

  if p_base_at is not null and cur.updated_at = p_base_at then
    base := cur.data;
  elsif p_base_at is not null then
    select data into base from public.app_state_versoes
     where state_id = 'main' and updated_at = p_base_at order by id desc limit 1;
  end if;
  if base is null then                               -- não sabemos de qual versão a pessoa partiu
    return jsonb_build_object('ok', false, 'motivo', 'conflict');
  end if;

  -- o que a pessoa mudou, e se ela pode
  for k in select x from jsonb_object_keys(base) x union select x from jsonb_object_keys(p_novo) x loop
    if (base -> k) is distinct from (p_novo -> k) then
      if k = 'days' then
        mudou := mudou || coalesce((
          select array_agg(coalesce(nd->>'dd', bd->>'dd') || '/' || coalesce(nd->>'mm', bd->>'mm') || ' (' ||
                   case when bd is null then 'dia novo' when nd is null then 'dia apagado' else coalesce((
                     select string_agg(f, ' ') from (select x f from jsonb_object_keys(bd) x union select x from jsonb_object_keys(nd) x) ff
                      where (bd -> f) is distinct from (nd -> f)), '') end || ')')
            from jsonb_array_elements(coalesce(base->'days', '[]')) bd
            full join jsonb_array_elements(coalesce(p_novo->'days', '[]')) nd on nd->>'id' = bd->>'id'
           where nd is distinct from bd), '{}');
      elsif k not in ('history', 'updatedAt', 'version') then
        mudou := mudou || k;
      end if;
      if not eu.adm and not public._campo_de_editor(k) then negado := negado || k; end if;
    end if;
  end loop;
  if array_length(negado, 1) > 0 then
    raise exception 'só ADM pode mudar: %', array_to_string(negado, ', ') using errcode = '42501';
  end if;

  -- junta com o que está no banco
  for k in select x from jsonb_object_keys(base) x union select x from jsonb_object_keys(p_novo) x union select x from jsonb_object_keys(cur.data) x loop
    if k = 'days' then
      select m.conflitos, m.v into conflitos, v from public._mesclar_dias(base->k, p_novo->k, cur.data->k, conflitos) m;
    elsif k = 'history' then
      v := public._mesclar_hist(base->k, p_novo->k, cur.data->k);
    else
      select m.conflitos, m.v into conflitos, v from public._mesclar_valor(base->k, p_novo->k, cur.data->k, k, conflitos) m;
    end if;
    if v is not null then res := res || jsonb_build_object(k, v); end if;
  end loop;

  if res is distinct from cur.data then
    perform set_config('strada.resumo', left(coalesce(nullif(array_to_string(mudou, ', '), ''), 'ajustes'), 300), true);
    update public.app_state set data = res, updated_at = quando, updated_by = p_client where id = 'main';
  else
    quando := cur.updated_at;
  end if;

  return jsonb_build_object('ok', true, 'updated_at', quando,
    'mesclado', res is distinct from p_novo, 'conflitos', to_jsonb(conflitos));
end $$;

-- ============ 4) Voltar uma versão (só ADM) ============
create or replace function public.restaurar_versao(p_id bigint, p_client text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare d jsonb; quando timestamptz; q timestamptz := clock_timestamp();
begin
  if not public.sou_adm() then raise exception 'só ADM pode voltar versões' using errcode = '42501'; end if;
  select data, updated_at into d, quando from public.app_state_versoes where id = p_id and state_id = 'main';
  if d is null then raise exception 'versão não encontrada'; end if;
  perform set_config('strada.resumo', 'Voltou para a versão de ' || to_char(quando at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI'), true);
  update public.app_state set data = d, updated_at = q, updated_by = coalesce(p_client, 'restaurar') where id = 'main';
  return jsonb_build_object('ok', true, 'updated_at', q);
end $$;

-- ============ 5) Ninguém grava direto na tabela (só pelas funções acima) ============
drop policy if exists editor_criar on public.app_state;
drop policy if exists editor_editar on public.app_state;
revoke insert, update, delete on public.app_state from anon, authenticated;
grant select on public.app_state to authenticated;

revoke all on function public.publicar_estado(jsonb, timestamptz, text) from public, anon;
revoke all on function public.restaurar_versao(bigint, text) from public, anon;
grant execute on function public.publicar_estado(jsonb, timestamptz, text) to authenticated;
grant execute on function public.restaurar_versao(bigint, text) to authenticated;
revoke all on function public._guardar_versao() from public, anon, authenticated;
revoke all on function public._mesclar_valor(jsonb, jsonb, jsonb, text, text[]) from public, anon, authenticated;
revoke all on function public._mesclar_dias(jsonb, jsonb, jsonb, text[]) from public, anon, authenticated;
revoke all on function public._mesclar_hist(jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public._campo_de_editor(text) from public, anon, authenticated;

-- ============ 6) Backup diário (04:00 de Brasília = 07:00 UTC), últimos 30 dias ============
create extension if not exists pg_cron;
create table if not exists public.backup_diario (
  dia        date primary key,
  app_state  jsonb,
  docs       jsonb,
  perfis     jsonb,
  criado_em  timestamptz not null default now()
);
alter table public.backup_diario enable row level security;
revoke all on public.backup_diario from anon, authenticated;

create or replace function public.fazer_backup() returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into public.backup_diario (dia, app_state, docs, perfis)
  values ((now() at time zone 'America/Sao_Paulo')::date,
          (select jsonb_agg(to_jsonb(s)) from public.app_state s),
          (select jsonb_agg(to_jsonb(d)) from public.docs d),
          (select jsonb_agg(to_jsonb(p)) from public.perfis p))
  on conflict (dia) do update set app_state = excluded.app_state, docs = excluded.docs, perfis = excluded.perfis, criado_em = now();
  delete from public.backup_diario where dia < (now() at time zone 'America/Sao_Paulo')::date - 30;
end $$;
revoke all on function public.fazer_backup() from public, anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'strada-backup-diario';
select cron.schedule('strada-backup-diario', '0 7 * * *', 'select public.fazer_backup()');
select public.fazer_backup();   -- primeira cópia agora
