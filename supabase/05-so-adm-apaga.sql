-- STRADA H&G · 05 · só ADM apaga ou muda o que outra pessoa postou (Ao vivo, fotos do reconhecimento, chat).
-- Supabase > SQL Editor > New query > cole tudo > Run. Pode rodar de novo sem problema.
-- Continua valendo: cada pessoa posta normalmente e tira a própria reação (emoji) do chat.

create or replace function public.minha_pessoa() returns text
language sql stable security definer set search_path = public as
$$ select pessoa_id from public.perfis where user_id = auth.uid() $$;
grant execute on function public.minha_pessoa() to authenticated;

drop policy if exists logado_apagar on public.docs;
drop policy if exists logado_editar on public.docs;
drop policy if exists adm_apagar on public.docs;
drop policy if exists dono_editar on public.docs;

-- apagar: ADM apaga tudo; cada um tira a própria reação; editores limpam a caixa do leitor
create policy adm_apagar on public.docs for delete to authenticated using (
  public.sou_adm()
  or (collection = 'chatr' and id like 'r\_%' and right(id, length(coalesce(public.minha_pessoa(), '')) + 1) = '_' || public.minha_pessoa())
  or (collection = 'inbox' and public.posso_editar())
);

-- mudar um post existente: ADM, ou o próprio autor (sem trocar o autor)
create policy dono_editar on public.docs for update to authenticated
  using (
    public.sou_adm()
    or (collection = 'chatr' and id like 'r\_%' and right(id, length(coalesce(public.minha_pessoa(), '')) + 1) = '_' || public.minha_pessoa())
    or (data->>'by') = public.minha_pessoa()
  )
  with check (
    public.sou_adm()
    or (collection = 'chatr' and id like 'r\_%' and right(id, length(coalesce(public.minha_pessoa(), '')) + 1) = '_' || public.minha_pessoa())
    or (data->>'by') = public.minha_pessoa()
  );

-- arquivos das fotos: só ADM apaga
drop policy if exists recon_apagar on storage.objects;
create policy recon_apagar on storage.objects for delete to authenticated using (bucket_id = 'recon' and public.sou_adm());
