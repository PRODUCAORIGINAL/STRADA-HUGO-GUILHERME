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
      if (r.data) { loadedAt = r.data.updated_at; lsSet(CACHE_KEY, JSON.stringify(r.data.data)); return r.data.data; }
      // Primeira vez: o banco está vazio, sobe a logística atual do protótipo.
      return seed().then(function (s) {
        return sb.from('app_state').upsert({ id: 'main', data: s, updated_by: 'seed' }, { onConflict: 'id', ignoreDuplicates: true })
          .select('updated_at').then(function () { return fetchState(); });
      });
    });
  }

  function publish(html) {
    var m = /id="state">([\s\S]*?)<\/script>/.exec(String(html || ''));
    if (!m) return Promise.reject(fail({ message: 'estado não encontrado' }));
    var data = JSON.parse(m[1]);
    var now = new Date().toISOString();
    // Abriu sem sinal (cópia do celular): não sobrescreve o banco, recarrega a versão atual primeiro.
    if (!loadedAt) { var c0 = new Error('conflict'); c0.code = 'conflict'; setTimeout(function () { location.reload(); }, 2500); return Promise.reject(c0); }
    var q = sb.from('app_state').update({ data: data, updated_at: now, updated_by: CLIENT }).eq('id', 'main').eq('updated_at', loadedAt);
    return q.select('updated_at').then(function (r) {
      if (r.error) throw fail(r.error);
      if (!r.data || !r.data.length) {
        var x = new Error('conflict'); x.code = 'conflict';
        setTimeout(function () { location.reload(); }, 2500);
        throw x;
      }
      loadedAt = r.data[0].updated_at; lsSet(CACHE_KEY, JSON.stringify(data));
      return { ok: true };
    });
  }

  function watchState() {
    sb.channel('state').on('postgres_changes', { event: '*', schema: 'public', table: 'app_state' }, function (p) {
      var n = p.new || {};
      if (n.updated_by === CLIENT || !n.updated_at || n.updated_at === loadedAt) return;
      if (document.hidden) { location.reload(); return; }
      if (document.getElementById('strada-upd')) return;
      var b = document.createElement('button');
      b.id = 'strada-upd'; b.type = 'button'; b.textContent = 'Logística atualizada · toque para ver';
      b.onclick = function () { location.reload(); };
      document.body.appendChild(b);
    }).subscribe();
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && document.getElementById('strada-upd')) location.reload();
    });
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
      var ext = /png/.test(blob.type) ? 'png' : 'jpg';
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
    json: function (prompt) {
      return sb.functions.invoke('leitor', { body: { prompt: String(prompt || '') } }).then(function (r) {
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
      b.id = 'boot'; b.innerHTML = '<div id="sl"><img src="/icons/icon-192.png" alt=""><h1>Strada</h1><p>Logística da turnê. Entre com o seu usuário e a sua senha de 4 números.</p>' +
        '<form id="slf" autocomplete="on"><label>Usuário<input type="text" id="slu" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required></label>' +
        '<label>Senha (4 números)<input type="password" id="slp" name="password" class="pin" inputmode="numeric" pattern="[0-9]*" maxlength="4" autocomplete="current-password" required></label>' +
        '<label class="keep"><input type="checkbox" id="slk"' + (wantKeep() ? ' checked' : '') + '> Manter conectado</label>' +
        '<div class="err" id="sle" role="alert">' + esc(msg || '') + '</div>' +
        '<button class="go" type="submit" id="slb">Entrar</button></form>' +
        '<p>Esqueceu a senha? Fale com a produção (Dandan ou Julia).</p></div>';
      var f = document.getElementById('slf'), u = document.getElementById('slu'), p = document.getElementById('slp'),
          k = document.getElementById('slk'), e = document.getElementById('sle'), btn = document.getElementById('slb');
      try { var last = lsGet('strada:user'); if (last) { u.value = last; p.focus(); } else { u.focus(); } } catch (x) {}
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
      s.onload = function () { if (sb) { watchState(); watchDocs(); } };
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
