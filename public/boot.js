/* STRADA H&G · boot
   Liga o app (app.js, o mesmo código do artifact) ao Supabase.
   O app pede window.claude.use('db' | 'assets' | 'artifact' | 'sample'); aqui cada um
   desses recursos é atendido pelo Supabase:
   - artifact.publish  -> tabela app_state (linha "main"): a logística que os ADM editam
   - db                -> tabela docs (ao vivo, chat, reações, reconhecimento, recebidos)
   - assets            -> Storage, bucket "recon" (fotos do reconhecimento)
   - sample            -> Edge Function "leitor" (supabase/functions/leitor), que chama a API da Anthropic
*/
(function () {
  'use strict';
  // trava de zoom no iPhone (o Safari ignora user-scalable=no): bloqueia pinça e toque duplo
  ['gesturestart', 'gesturechange'].forEach(function (ev) { document.addEventListener(ev, function (e) { e.preventDefault(); }, { passive: false }); });
  document.addEventListener('touchmove', function (e) { if (e.touches && e.touches.length > 1) e.preventDefault(); }, { passive: false });
  var lastTap = 0;
  document.addEventListener('touchend', function (e) { var t = Date.now(); if (t - lastTap < 300 && !(e.target.closest && e.target.closest('input,textarea,select'))) e.preventDefault(); lastTap = t; }, { passive: false });
  var CFG = window.STRADA_CONFIG || {};
  var CLIENT = 'c' + Math.random().toString(36).slice(2, 10);
  var CACHE_KEY = 'strada:cache:state';
  var sb = null, loadedAt = null;

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function bootMsg(t, sub) {
    var b = document.getElementById('boot');
    if (b) b.innerHTML = '<img src="/icons/icon-192.png" alt=""><div>' + t + '</div>' + (sub ? '<p>' + sub + '</p>' : '');
  }
  function errCode(e) {
    var s = e && (e.status || e.statusCode), c = e && e.code;
    if (s === 401 || s === 403 || c === '42501' || c === 'PGRST301') return 'not_granted';
    return c || 'error';
  }
  function fail(e) { var x = new Error((e && e.message) || 'erro'); x.code = errCode(e); return x; }

  /* ---------- estado da turnê (app_state) ---------- */
  function seed() { return fetch('/seed-state.json', { cache: 'no-cache' }).then(function (r) { return r.json(); }); }

  function loadState() {
    if (!sb) return seed();
    // Sinal fraco: se o banco não responde em 7 s, abre com a última cópia salva no celular.
    var slow = new Promise(function (_, no) { setTimeout(function () { no(new Error('timeout')); }, 7000); });
    return Promise.race([fetchState(), slow]).catch(function () {
      var c = lsGet(CACHE_KEY);
      if (c) { try { return JSON.parse(c); } catch (e) {} }
      return seed();
    });
  }
  function fetchState() {
    return sb.from('app_state').select('data,updated_at').eq('id', 'main').maybeSingle().then(function (r) {
      if (r.error) throw r.error;
      if (r.data) { loadedAt = r.data.updated_at; markHist(r.data.data); lsSet(CACHE_KEY, JSON.stringify(r.data.data)); return r.data.data; }
      // Primeira vez: o banco está vazio, sobe a logística atual do protótipo.
      return seed().then(function (s) {
        return sb.rpc('publicar_estado', { p_novo: s, p_base_at: null, p_client: 'seed' })
          .then(function (r2) { if (r2.error) return s; return fetchState(); });
      });
    });
  }

  function publish(html) {
    var m = /id="state">([\s\S]*?)<\/script>/.exec(String(html || ''));
    if (!m) return Promise.reject(fail({ message: 'estado não encontrado' }));
    var data = JSON.parse(m[1]);
    // Abriu sem sinal (cópia do celular): não sobrescreve o banco, recarrega a versão atual primeiro.
    if (!loadedAt) { var c0 = new Error('conflict'); c0.code = 'conflict'; setTimeout(function () { location.reload(); }, 2500); return Promise.reject(c0); }
    // O banco junta só o que esta pessoa mudou com o que outras pessoas publicaram enquanto isso
    // (dia por dia, bloco por bloco). Se as duas mexeram no MESMO bloco, vale quem publicou primeiro.
    return sb.rpc('publicar_estado', { p_novo: data, p_base_at: loadedAt, p_client: CLIENT }).then(function (r) {
      if (r.error) throw fail(r.error);
      var res = r.data || {};
      var conflito = !res.ok || (res.conflitos && res.conflitos.length);
      if (res.ok) loadedAt = res.updated_at;
      if (res.ok) { var nws = histNews(data); if (nws.length) pushSend('state', null, nws.slice(0, 3).join('\n')); }
      if (conflito) {
        var x = new Error('conflict'); x.code = 'conflict';
        setTimeout(function () { location.reload(); }, 2500);
        throw x;
      }
      if (res.mesclado) {
        // gravou, e entrou junto o que outra pessoa publicou: recarrega para mostrar tudo
        setTimeout(function () { location.reload(); }, 1800);
      } else {
        lsSet(CACHE_KEY, JSON.stringify(data)); markHist(data);
        // "Descartar" passa a voltar para esta versão publicada, não para a que abriu
        var stEl = document.getElementById('state'); if (stEl) stEl.textContent = JSON.stringify(data).replace(/</g, '\\u003c');
      }
      return { ok: true };
    });
  }

  function dirty() { try { return !!(window.STRADA_DIRTY && window.STRADA_DIRTY()); } catch (e) { return false; } }
  /* ---------- pop-ups de atualização ---------- */
  var seenHist = {};
  function markHist(data) { ((data && data.history) || []).forEach(function (h) { if (h && h.at) seenHist[h.at] = 1; }); }
  function histNews(data) {
    var out = [];
    ((data && data.history) || []).forEach(function (h) {
      if (!h || !h.at || seenHist[h.at] || h.action === 'Publicou') return;
      out.push((h.by ? h.by + ' · ' : '') + [h.action, h.what].filter(Boolean).join(': ') + (h.day ? ' (' + h.day + ')' : ''));
    });
    return out;
  }
  function popBox() {
    var c = document.getElementById('strada-pops');
    if (!c) { c = document.createElement('div'); c.id = 'strada-pops'; c.setAttribute('role', 'status'); c.setAttribute('aria-live', 'polite'); document.body.appendChild(c); }
    return c;
  }
  // kind: upd | live | chat · onTap: função opcional · ms: tempo na tela (0 = fica até tocar)
  function pop(kind, title, body, onTap, ms, key) {
    var c = popBox();
    if (key) { var old = c.querySelector('[data-key="' + key + '"]'); if (old) old.remove(); }
    var b = document.createElement('button'); b.type = 'button'; b.className = 'spop spop-' + (kind || 'upd'); if (key) b.setAttribute('data-key', key);
    var lab = { upd: 'Atualização', live: 'Ao vivo', chat: 'Chat' }[kind] || 'Aviso';
    b.innerHTML = '<span class="spop-k">' + lab + '</span><b></b><span class="spop-b"></span><i aria-hidden="true">×</i>';
    b.querySelector('b').textContent = title || '';
    b.querySelector('.spop-b').textContent = body || '';
    if (!body) b.querySelector('.spop-b').remove();
    b.onclick = function (e) { b.remove(); if (e.target.tagName !== 'I' && onTap) onTap(); };
    c.insertBefore(b, c.firstChild);
    while (c.children.length > 3) c.lastChild.remove();
    try { if (navigator.vibrate) navigator.vibrate(kind === 'chat' ? 60 : [80, 60, 80]); } catch (e) {}
    if (ms !== 0) setTimeout(function () { if (b.parentNode) { b.classList.add('out'); setTimeout(function () { b.remove(); }, 300); } }, ms || 7000);
    return b;
  }
  window.STRADA_POP = pop;
  function showUpd(txt, canReload, body) {
    pop('upd', txt, body || '', function () { if (canReload && !dirty()) location.reload(); }, 0, 'state');
  }
  function watchState() {
    sb.channel('state').on('postgres_changes', { event: '*', schema: 'public', table: 'app_state' }, function (p) {
      var n = p.new || {};
      if (n.updated_by === CLIENT || !n.updated_at || n.updated_at === loadedAt) return;
      var news = histNews(n.data), body = news.slice(0, 3).join('\n') + (news.length > 3 ? '\n+' + (news.length - 3) + ' alterações' : '');
      // quem está editando não perde nada: as mudanças dele são juntadas no banco quando publicar
      if (dirty()) { showUpd('Outra pessoa publicou', false, (body ? body + '\n' : '') + 'Suas mudanças serão juntadas ao publicar.'); return; }
      if (document.hidden) { try { sessionStorage.setItem('strada:pop', JSON.stringify({ t: 'Atualizado enquanto você estava fora', b: body })); } catch (e) {} location.reload(); return; }
      showUpd('Logística atualizada · toque para ver', true, body);
    }).subscribe();
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && document.querySelector('#strada-pops [data-key="state"]') && !dirty()) {
        try { var el = document.querySelector('#strada-pops [data-key="state"] .spop-b'); sessionStorage.setItem('strada:pop', JSON.stringify({ t: 'Atualizado enquanto você estava fora', b: el ? el.textContent : '' })); } catch (e) {}
        location.reload();
      }
    });
    try { var sp = JSON.parse(sessionStorage.getItem('strada:pop') || 'null'); sessionStorage.removeItem('strada:pop'); if (sp) setTimeout(function () { pop('upd', sp.t, sp.b, null, 9000); }, 900); } catch (e) {}
  }


  /* ---------- push (aviso com o app fechado) ---------- */
  var VAPID = 'BLHhSQV0N1LYVMJxZVrOrOMm60vW1zZBVMfVOhxP5X4ORfIHbWz7iVjo8asJ7nLK--PYjdCe6nlnBcYdvG_vAUU';
  var lastStatePush = 0;
  function pushSend(kind, id, summary) {
    if (!sb) return;
    if (kind === 'state') { if (Date.now() - lastStatePush < 90000) return; lastStatePush = Date.now(); }
    try { sb.functions.invoke('push', { body: { kind: kind, id: id, summary: summary || '' } }).catch(function () {}); } catch (e) {}
  }
  window.STRADA_PUSH = pushSend;
  function b64u(s) { var p = '='.repeat((4 - s.length % 4) % 4), r = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')), a = new Uint8Array(r.length); for (var i = 0; i < r.length; i++) a[i] = r.charCodeAt(i); return a; }
  function pushOk() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
  function isIOS() { return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
  function standalone() { return (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true; }
  function subscribePush() {
    return navigator.serviceWorker.ready.then(function (reg) {
      return reg.pushManager.getSubscription().then(function (s) { return s || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u(VAPID) }); });
    }).then(function (s) {
      var j = s.toJSON();
      return sb.rpc('inscrever_push', { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_ua: navigator.userAgent });
    });
  }
  function setupPush() {
    if (!sb || location.protocol !== 'https:') return;
    if (!pushOk()) {
      if (isIOS() && !standalone() && !lsGet('strada:iosdica')) {
        lsSet('strada:iosdica', '1');
        setTimeout(function () { pop('upd', 'Receba avisos no iPhone', 'No Safari, toque em Compartilhar e depois em "Adicionar à Tela de Início". Abra o STRADA pelo ícone.', null, 15000); }, 2500);
      }
      return;
    }
    if (Notification.permission === 'granted') { subscribePush().catch(function () {}); return; }
    if (Notification.permission === 'denied') return;
    var last = +(lsGet('strada:pushask') || 0);
    if (Date.now() - last < 6 * 3600 * 1000) return;
    lsSet('strada:pushask', String(Date.now()));
    setTimeout(function () {
      pop('upd', 'Ativar notificações', 'Toque aqui para receber as atualizações mesmo com o celular bloqueado.', function () {
        lsSet('strada:pushask', String(Date.now()));
        Notification.requestPermission().then(function (r) {
          if (r === 'granted') subscribePush().then(function () { pop('upd', 'Notificações ativadas', '', null, 4000); }).catch(function () { pop('upd', 'Não deu para ativar agora', 'Tente de novo mais tarde.', null, 5000); });
        });
      }, 0, 'pushask');
    }, 2500);
  }

  /* ---------- coleções (docs) ---------- */
  var listeners = [];
  function toSnap(rows) {
    return { docs: rows.map(function (r) { return { id: r.id, data: function () { return r.data || {}; } }; }) };
  }
  function runQuery(L) {
    sb.from('docs').select('id,data').eq('collection', L.col).order('at', { ascending: L.asc, nullsFirst: false }).limit(L.lim)
      .then(function (r) { if (r.error) { if (L.err) L.err(fail(r.error)); return; } if (!L.off) L.cb(toSnap(r.data || [])); });
  }
  var pend = {}, pendT = 0;
  function refresh(col) {
    pend[col || '*'] = 1; clearTimeout(pendT);
    pendT = setTimeout(function () {
      var all = pend['*']; var cols = pend; pend = {};
      listeners.forEach(function (L) { if (!L.off && (all || cols[L.col])) runQuery(L); });
    }, 150);
  }
  function watchDocs() {
    sb.channel('docs').on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, function (p) {
      refresh((p.new && p.new.collection) || (p.old && p.old.collection) || '*');
    }).subscribe(function (status) { if (status === 'SUBSCRIBED') refresh('*'); });
    // celular volta do bolso, sinal volta: recarrega tudo
    document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh('*'); });
    window.addEventListener('online', function () { refresh('*'); });
    setInterval(function () { if (!document.hidden) refresh('*'); }, 45000);
  }
  function query(col, field, dir, lim) {
    return {
      limit: function (n) { return query(col, field, dir, n); },
      onSnapshot: function (cb, err) {
        var L = { col: col, asc: dir !== 'desc', lim: lim || 500, cb: cb, err: err };
        listeners.push(L); runQuery(L);
        return function () { L.off = true; };
      }
    };
  }
  function docRef(col, id) {
    return {
      set: function (data) { return sb.from('docs').upsert({ collection: col, id: id, data: data }).then(function (r) { if (r.error) throw fail(r.error); refresh(col); }); },
      delete: function () { return sb.from('docs').delete().eq('collection', col).eq('id', id).then(function (r) { if (r.error) throw fail(r.error); refresh(col); }); },
      get: function () { return sb.from('docs').select('data').eq('collection', col).eq('id', id).maybeSingle().then(function (r) { if (r.error) throw fail(r.error); var d = r.data && r.data.data; return { id: id, exists: !!d, data: function () { return d; } }; }); }
    };
  }
  var db = {
    collection: function (col) {
      return {
        add: function (data) {
          return sb.from('docs').insert({ collection: col, data: data }).select('id').single()
            .then(function (r) { if (r.error) throw fail(r.error); refresh(col); return { id: r.data.id }; });
        },
        doc: function (id) { return docRef(col, id); },
        orderBy: function (field, dir) { return query(col, field, dir); }
      };
    }
  };

  /* ---------- fotos (Storage) ---------- */
  var assets = {
    upload: function (blob) {
      var ty = blob.type || '', ext = /png/.test(ty) ? 'png' : /quicktime/.test(ty) ? 'mov' : /webm/.test(ty) ? 'webm' : /^video\//.test(ty) ? 'mp4' : 'jpg';
      var path = Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
      return sb.storage.from('recon').upload(path, blob, { contentType: blob.type || 'image/jpeg' }).then(function (r) {
        if (r.error) throw fail(r.error);
        return { id: path, url: sb.storage.from('recon').getPublicUrl(path).data.publicUrl };
      });
    },
    delete: function (id) { return sb.storage.from('recon').remove([id]).then(function (r) { if (r.error) throw fail(r.error); }); }
  };

  /* ---------- leitor automático (Edge Function "leitor" no Supabase) ---------- */
  var sample = {
    json: function (prompt, opt) {
      var imgs = (opt && opt.images) || [];
      return sb.functions.invoke('leitor', { body: { prompt: String(prompt || ''), images: imgs.slice(0, 4) } }).then(function (r) {
        if (!r.error) {
          if (r.data && r.data.json) return r.data.json;
          throw new Error((r.data && r.data.error) || 'resposta vazia');
        }
        var ctx = r.error.context;
        if (ctx && typeof ctx.json === 'function') {
          return ctx.json().then(function (b) { throw new Error((b && b.error) || r.error.message); }, function () { throw new Error(r.error.message); });
        }
        throw new Error(r.error.message || 'leitor indisponível');
      });
    }
  };


  /* ---------- LOGIN (usuário + senha de 4 números, Supabase Auth) ---------- */
  var PAD = 'strada#';                 // a senha enviada ao Supabase é PAD + os 4 números (o Supabase exige 6+ caracteres)
  var DOMAIN = '@strada-hg.app';       // e-mail interno fictício: ninguém recebe e-mail, só serve de "usuário"
  var PERFIL_KEY = 'strada:perfil';
  var perfil = null;

  function norm(u) { return String(u || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function setKeep(v) { try { localStorage.setItem('strada:keep', v ? '1' : '0'); } catch (e) {} }
  function wantKeep() { return lsGet('strada:keep') !== '0'; }

  // "Manter conectado": marcado = sessão fica no aparelho; desmarcado = some ao fechar o navegador.
  var authStore = {
    getItem: function (k) { try { return localStorage.getItem(k) || sessionStorage.getItem(k); } catch (e) { return null; } },
    setItem: function (k, v) { try { if (wantKeep()) { localStorage.setItem(k, v); sessionStorage.removeItem(k); } else { sessionStorage.setItem(k, v); localStorage.removeItem(k); } } catch (e) {} },
    removeItem: function (k) { try { localStorage.removeItem(k); sessionStorage.removeItem(k); } catch (e) {} }
  };

  var css = document.createElement('style');
  css.textContent =
    '#sl{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px 20px;background:#1a0a0a;color:#fdf8e4;font:15px/1.4 system-ui,sans-serif;text-align:center}' +
    '#sl img{width:84px;height:84px;border-radius:20px}' +
    '#sl h1{margin:4px 0 0;font:900 44px/.9 "Big Shoulders Display","Arial Narrow",Impact,sans-serif;letter-spacing:.03em;color:#fefda6;text-transform:uppercase}' +
    '#sl p{margin:0;max-width:320px;color:#c9b8ae;font-size:14px}' +
    '#sl form{width:100%;max-width:320px;display:grid;gap:12px;text-align:left;margin-top:8px}' +
    '#sl label{font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#8a7480;display:grid;gap:6px}' +
    '#sl input[type=text],#sl input[type=password]{width:100%;background:#211420;border:1px solid #3d2738;border-radius:10px;padding:13px 14px;font-size:18px;color:#fdf8e4}' +
    '#sl #slu{text-transform:uppercase;letter-spacing:.06em;font-weight:700}' +
    '#sl input.pin{letter-spacing:.5em;text-align:center;font-weight:700}' +
    '#sl .keep{display:flex;align-items:center;gap:10px;text-transform:none;letter-spacing:0;font-size:14px;color:#c9b8ae;font-weight:500}' +
    '#sl .keep input{width:20px;height:20px;accent-color:#d96f3e}' +
    '#sl button.go{border:0;border-radius:10px;padding:14px;font-size:16px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#fff;background:linear-gradient(160deg,#a81300,#d96f3e)}' +
    '#sl button.go[disabled]{opacity:.6}' +
    '#sl button.lnk{background:none;border:0;color:#c9b8ae;text-decoration:underline;font-size:13px;padding:6px}' +
    '#sl .err{color:#ff4a2e;font-size:14px;min-height:18px;text-align:center}' +
    '#sl .ok{color:#7fd1a8}';
  document.head.appendChild(css);

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function root() {
    var b = document.getElementById('boot');
    if (!b) { b = document.createElement('div'); b.id = 'boot'; document.body.appendChild(b); }
    return b;
  }
  function authErr(e) {
    var m = String((e && e.message) || ''), s = e && e.status;
    if (s === 429 || /rate limit|too many/i.test(m)) return 'Muitas tentativas. Espere alguns minutos e tente de novo.';
    if (/Invalid login|invalid_credentials/i.test(m) || s === 400) return 'Usuário ou senha incorretos.';
    if (/fetch|network|Failed/i.test(m)) return 'Sem conexão. Verifique a internet.';
    return 'Não foi possível entrar. Tente de novo.';
  }
  function pinOk(p) {
    if (!/^\d{4}$/.test(p)) return 'A senha precisa ter exatamente 4 números.';
    if (/^(\d)\1{3}$/.test(p) || p === '1234' || p === '4321' || p === '0123') return 'Escolha uma senha menos óbvia (não use 1111, 1234 etc.).';
    return '';
  }

  function fetchPerfil(uid) {
    return sb.from('perfis').select('usuario,pessoa_id,adm,pode_editar,trocar_senha').eq('user_id', uid).maybeSingle()
      .then(function (r) { if (r.error) throw r.error; return r.data; });
  }

  function showLogin(msg) {
    return new Promise(function (resolve) {
      var b = root();
      b.id = 'boot'; b.innerHTML = '<div id="sl"><img src="/icons/icon-192.png" alt=""><h1>Strada</h1><p>Logística da turnê. Entre com o seu usuário e a sua senha de 4 números.</p><p><b>Primeiro acesso:</b> use a senha 0000. Logo depois o app pede para você criar a sua.</p>' +
        '<form id="slf" autocomplete="on"><label>Usuário<input type="text" id="slu" name="username" autocomplete="username" autocapitalize="characters" autocorrect="off" spellcheck="false" required></label>' +
        '<label>Senha (4 números)<input type="password" id="slp" name="password" class="pin" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="current-password" required></label>' +
        '<label class="keep"><input type="checkbox" id="slk"' + (wantKeep() ? ' checked' : '') + '> Manter conectado</label>' +
        '<div class="err" id="sle" role="alert">' + esc(msg || '') + '</div>' +
        '<button class="go" type="submit" id="slb">Entrar</button></form>' +
        '<p>Esqueceu a senha? Fale com a produção (Dandan ou Julia).</p></div>';
      var f = document.getElementById('slf'), u = document.getElementById('slu'), p = document.getElementById('slp'),
          k = document.getElementById('slk'), e = document.getElementById('sle'), btn = document.getElementById('slb');
      try { var last = lsGet('strada:user'); if (last) { u.value = String(last).toUpperCase(); p.focus(); } else { u.focus(); } } catch (x) {}
      u.addEventListener('input', function () { var a = u.selectionStart, b = u.selectionEnd, up = u.value.toUpperCase(); if (up !== u.value) { u.value = up; try { u.setSelectionRange(a, b); } catch (x) {} } });
      f.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var user = norm(u.value), pin = p.value.trim();
        if (!user) { e.textContent = 'Digite o seu usuário.'; return; }
        if (!/^\d{4}$/.test(pin)) { e.textContent = 'A senha tem 4 números.'; return; }
        e.textContent = ''; btn.disabled = true; btn.textContent = 'Entrando…';
        setKeep(k.checked);
        sb.auth.signInWithPassword({ email: user + DOMAIN, password: PAD + pin }).then(function (r) {
          if (r.error) throw r.error;
          lsSet('strada:user', user);
          resolve(r.data.session);
        }).catch(function (err) {
          btn.disabled = false; btn.textContent = 'Entrar'; p.value = ''; e.textContent = authErr(err); p.focus();
        });
      });
    });
  }

  // Tela de senha: obrigatória no primeiro acesso (force) ou aberta pelo botão "Senha".
  function showPinChange(force, uid, usuario) {
    return new Promise(function (resolve) {
      var old = document.getElementById('slchg'); if (old) old.remove();
      var w = document.createElement('div'); w.id = 'slchg';
      w.style.cssText = 'position:fixed;inset:0;z-index:10000;overflow:auto';
      w.innerHTML = '<div id="sl" style="background:rgba(26,10,10,.97)"><img src="/icons/icon-192.png" alt=""><h1>' + (force ? 'Crie a sua senha' : 'Trocar senha') + '</h1>' +
        '<p>' + (force ? 'É o seu primeiro acesso. Escolha uma senha de 4 números que só você saiba.' : 'Digite a senha atual e escolha a nova, com 4 números.') + '</p>' +
        '<form id="slc" autocomplete="off">' +
        (force ? '' : '<label>Senha atual<input type="password" id="sco" class="pin" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="current-password" required></label>') +
        '<label>Nova senha<input type="password" id="scn" class="pin" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="new-password" required></label>' +
        '<label>Repita a nova senha<input type="password" id="scr" class="pin" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="new-password" required></label>' +
        '<div class="err" id="sce" role="alert"></div><button class="go" type="submit" id="scb">Salvar senha</button>' +
        (force ? '' : '<button class="lnk" type="button" id="scx">Cancelar</button>') + '</form></div>';
      document.body.appendChild(w);
      var e = document.getElementById('sce'), btn = document.getElementById('scb');
      var x = document.getElementById('scx'); if (x) x.onclick = function () { w.remove(); resolve(false); };
      document.getElementById('slc').addEventListener('submit', function (ev) {
        ev.preventDefault();
        var cur = force ? '' : document.getElementById('sco').value.trim();
        var n1 = document.getElementById('scn').value.trim(), n2 = document.getElementById('scr').value.trim();
        var bad = pinOk(n1); if (bad) { e.textContent = bad; return; }
        if (n1 !== n2) { e.textContent = 'As duas senhas não são iguais.'; return; }
        e.textContent = ''; btn.disabled = true; btn.textContent = 'Salvando…';
        var chk = force ? Promise.resolve() : sb.auth.signInWithPassword({ email: usuario + DOMAIN, password: PAD + cur }).then(function (r) { if (r.error) throw new Error('atual'); });
        chk.then(function () { return sb.auth.updateUser({ password: PAD + n1 }); })
          .then(function (r) { if (r.error) throw r.error; return sb.from('perfis').update({ trocar_senha: false }).eq('user_id', uid); })
          .then(function () { w.remove(); resolve(true); if (!force) flashMsg('Senha trocada.'); })
          .catch(function (err) {
            btn.disabled = false; btn.textContent = 'Salvar senha';
            e.textContent = (err && err.message === 'atual') ? 'A senha atual não confere.' : 'Não foi possível salvar. Tente de novo.';
          });
      });
    });
  }
  function flashMsg(t) {
    var d = document.createElement('div'); d.textContent = t;
    d.style.cssText = 'position:fixed;left:50%;bottom:90px;transform:translateX(-50%);z-index:10001;background:#7fd1a8;color:#10261b;padding:10px 16px;border-radius:99px;font:700 14px system-ui';
    document.body.appendChild(d); setTimeout(function () { d.remove(); }, 2600);
  }

  function signOut() {
    var done = function () {
      try { localStorage.removeItem('strada:me'); localStorage.removeItem(CACHE_KEY); localStorage.removeItem(PERFIL_KEY); localStorage.removeItem('strada:mode'); localStorage.removeItem('strada:tab'); } catch (e) {}
      location.reload();
    };
    try { sb.auth.signOut().then(done, done); } catch (e) { done(); }
  }

  // Descobre quem é a pessoa logada (ou pede o login).
  function gate() {
    return sb.auth.getSession().then(function (r) {
      if (r.error) throw r.error;
      return r.data.session ? r.data.session : showLogin();
    }).catch(function (err) {
      // sem sinal: abre com a última cópia, se esta pessoa já entrou antes neste aparelho
      var c = lsGet(PERFIL_KEY);
      if (c) { try { return { offline: true, perfil: JSON.parse(c) }; } catch (e) {} }
      return showLogin('Sem conexão. Conecte-se à internet para entrar.');
    }).then(function (ses) {
      if (ses && ses.offline) return ses.perfil;
      return fetchPerfil(ses.user.id).then(function (p) {
        if (!p) { return sb.auth.signOut().then(function () { return showLogin('Esta conta ainda não está liberada. Fale com a produção.'); }).then(function () { return gate(); }); }
        p.uid = ses.user.id;
        lsSet(PERFIL_KEY, JSON.stringify(p));
        return p.trocar_senha ? showPinChange(true, p.uid, p.usuario).then(function () { p.trocar_senha = false; lsSet(PERFIL_KEY, JSON.stringify(p)); return p; }) : p;
      });
    });
  }

  window.STRADA_AUTH = {
    signOut: signOut,
    versoes: function () { if (perfil && perfil.adm && sb) showVersions(); },
    hiddenAdm: function (id) { return !!(perfil && perfil.adm && perfil.pessoa_id === id); },
    revisar: function (at) { return sb.rpc('revisar_entrada', { p_at: String(at) }).then(function (r) { if (r.error) throw r.error; return r.data; }); },
    desfazer: function (at) { return sb.rpc('desfazer_entrada', { p_at: String(at), p_client: CLIENT }).then(function (r) { if (r.error) throw r.error; return r.data; }); },
    changePin: function () { if (perfil && perfil.uid) showPinChange(false, perfil.uid, perfil.usuario); }
  };

  // Botão "Senha" ao lado do chip do usuário (o app redesenha o topo, então o botão é recolocado quando some).
  function addPinButton() {
    var lo = document.querySelector('[data-act="logout"]');
    if (!lo || document.querySelector('[data-strada-pin]')) return;
    lo.insertAdjacentHTML('afterend', '<button type="button" class="admin-link" data-strada-pin="1" style="margin-left:6px">Senha</button>');
  }
  document.addEventListener('click', function (ev) {
    var t = ev.target && ev.target.closest && ev.target.closest('[data-strada-pin]');
    if (t) { ev.preventDefault(); window.STRADA_AUTH.changePin(); }
  });
  new MutationObserver(function () { addPinButton(); }).observe(document.documentElement, { childList: true, subtree: true });

  /* ---------- Versões (só ADM): voltar uma publicação e baixar uma cópia ---------- */
  function addVerButton() {
    if (!perfil || !perfil.adm || perfil.offline) return;
    var pin = document.querySelector('[data-strada-pin]');
    if (!pin || document.querySelector('[data-strada-ver]')) return;
    pin.insertAdjacentHTML('afterend', '<button type="button" class="admin-link" data-strada-ver="1" style="margin-left:6px">Versões</button>');
  }
  function fmtQuando(iso) {
    try { return new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch (e) { return iso; }
  }
  function showVersions() {
    var w = document.createElement('div');
    w.id = 'strada-ver';
    w.style.cssText = 'position:fixed;inset:0;z-index:10000;overflow:auto;background:rgba(26,10,10,.97);color:#fdf8e4;font:15px/1.4 system-ui,sans-serif';
    w.innerHTML = '<div style="max-width:560px;margin:0 auto;padding:22px 18px 40px"><div style="display:flex;align-items:center;gap:10px;margin-bottom:6px"><h2 style="margin:0;flex:1;font:900 30px/1 \'Big Shoulders Display\',Impact,sans-serif;text-transform:uppercase;color:#fefda6">Versões</h2>' +
      '<button type="button" data-v="baixar" style="background:#211420;border:1px solid #3d2738;color:#fdf8e4;border-radius:10px;padding:9px 12px">Baixar cópia</button>' +
      '<button type="button" data-v="fechar" style="background:#211420;border:1px solid #3d2738;color:#fdf8e4;border-radius:10px;padding:9px 12px">Fechar</button></div>' +
      '<p style="color:#c9b8ae;font-size:13px;margin:0 0 14px">Cada publicação fica guardada. Toque duas vezes em "Voltar" para a logística de todos voltar àquela versão (a atual também fica guardada).</p><div id="vlist">Carregando…</div></div>';
    document.body.appendChild(w);
    var list = w.querySelector('#vlist');
    sb.from('app_state_versoes').select('id,updated_at,usuario,resumo').eq('state_id', 'main').order('id', { ascending: false }).limit(60).then(function (r) {
      if (r.error) { list.textContent = 'Não foi possível carregar as versões.'; return; }
      var rows = r.data || [];
      list.innerHTML = rows.map(function (v, i) {
        return '<div style="display:flex;gap:10px;align-items:center;padding:11px 0;border-top:1px solid #3d2738"><div style="flex:1;min-width:0"><b>' + esc(fmtQuando(v.updated_at)) + '</b> · ' + esc(String(v.usuario || '—').toUpperCase()) +
          '<br><small style="color:#c9b8ae">' + esc(v.resumo || '') + '</small></div>' +
          (i === 0 ? '<small style="color:#7fd1a8">no ar</small>' : '<button type="button" data-v="voltar" data-id="' + v.id + '" style="border:0;border-radius:10px;padding:9px 12px;font-weight:700;color:#fff;background:linear-gradient(160deg,#a81300,#d96f3e)">Voltar</button>') + '</div>';
      }).join('') || 'Nenhuma versão guardada ainda.';
    });
    w.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('[data-v]'); if (!b) return;
      var a = b.getAttribute('data-v');
      if (a === 'fechar') { w.remove(); return; }
      if (a === 'baixar') {
        sb.from('app_state').select('data,updated_at').eq('id', 'main').maybeSingle().then(function (r) {
          if (r.error || !r.data) return;
          var blob = new Blob([JSON.stringify(r.data.data, null, 1)], { type: 'application/json' });
          var el = document.createElement('a'); el.href = URL.createObjectURL(blob);
          el.download = 'strada-logistica-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.json';
          document.body.appendChild(el); el.click(); el.remove();
        });
        return;
      }
      if (a === 'voltar') {
        if (!b.dataset.ok) { b.dataset.ok = '1'; b.textContent = 'Confirmar?'; return; }
        b.disabled = true; b.textContent = 'Voltando…';
        sb.rpc('restaurar_versao', { p_id: Number(b.getAttribute('data-id')), p_client: CLIENT }).then(function (r) {
          if (r.error) { b.disabled = false; b.textContent = 'Não deu'; return; }
          location.reload();
        });
      }
    });
  }
  document.addEventListener('click', function (ev) {
    var t = ev.target && ev.target.closest && ev.target.closest('[data-strada-ver]');
    if (t) { ev.preventDefault(); showVersions(); }
  });

  /* ---------- liga tudo ---------- */
  if (CFG.supabaseUrl && CFG.supabaseAnonKey && window.supabase) {
    sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storage: authStore } });
    window.claude = {
      use: function (cap) {
        if (cap === 'db') return Promise.resolve(db);
        if (cap === 'assets') return Promise.resolve(assets);
        if (cap === 'artifact') return Promise.resolve({ publish: publish });
        if (cap === 'sample') return Promise.resolve(sample);
        return Promise.resolve(null);
      }
    };
  }

  function startApp() {
    loadState().then(function (state) {
      document.getElementById('state').textContent = JSON.stringify(state).replace(/</g, '\\u003c');
      var b = document.getElementById('boot'); if (b) b.remove();
      var s = document.createElement('script');
      s.src = '/app.js';
      s.onload = function () { if (sb) { watchState(); watchDocs(); setupPush(); } };
      document.body.appendChild(s);
    }).catch(function () {
      bootMsg('Não foi possível abrir', 'Verifique a internet e abra de novo.');
    });
  }

  if (sb) {
    gate().then(function (p) {
      perfil = p;
      // a pessoa que o app mostra é sempre a da conta que entrou
      var prev = null; try { prev = JSON.parse(localStorage.getItem('strada:me')); } catch (e) {}
      if (prev !== p.pessoa_id) {
        try { localStorage.setItem('strada:me', JSON.stringify(p.pessoa_id)); localStorage.setItem('strada:mode', JSON.stringify(p.adm ? 'admin' : 'team')); localStorage.setItem('strada:tab', JSON.stringify('inicio')); } catch (e) {}
      }
      startApp();
    }).catch(function () { bootMsg('Não foi possível abrir', 'Verifique a internet e abra de novo.'); });
  } else {
    startApp();
  }

  if (!sb) console.warn('STRADA: sem Supabase configurado (config.js). Rodando só com os dados de exemplo, sem salvar.');

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
  }
})();
