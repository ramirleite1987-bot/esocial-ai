/* Deck de threads: interface. A lógica pura fica em deck-core.js. */
(function () {
  "use strict";
  var Core = window.DeckCore;
  var SERVER = Core.SERVER;
  var QUICK_DELAY = 5000;
  var SYNC_TIMEOUT = 15 * 60e3;
  var LAYOUT_WAIT = 12e3;
  var SENT_KEEP_MS = 14 * 86400e3;
  var SENT_SHOW_MS = 12 * 3600e3;
  var SYNC_SETTLE = 30e3; /* só neste começo da visita a tela pode mostrar uma cópia em cache que o servidor ainda vai trocar */
  var SYNC_LATE = 120e3; /* nenhuma primeira leitura demora isso depois do clique; uma sincronização demora mais */
  var PRESS_SLOP = 6; /* px: até aqui o ponteiro não saiu do lugar entre apertar e soltar */

  var S = {
    sessions: [],
    byId: Object.create(null),
    snap: { loaded: false, syncedAt: 0, missing: false, slow: false, error: "", server: false },
    example: false,
    exampleWhy: "",
    layout: Core.defaultLayout(),
    layoutReady: false,
    layoutRev: 0,
    layoutSaved: 0,
    layoutGen: 0,
    recipients: [],
    rcptState: Object.create(null),
    draft: "",
    query: "",
    sent: [] /* sentStored + o que ainda está só em sentLocal */,
    sentStored: [],
    sentLocal: [],
    sentShown: 0,
    db: null,
    dbSince: 0,
    mcp: null,
    caps: { mcp: null, tools: null },
    syncTriggerId: "",
    sync: { state: "idle", since: 0, baseline: 0, provisional: false, timer: 0, ticker: 0 },
    sending: false,
    sendCancel: null,
    restore: null,
    configLoaded: false,
    dbWait: true,
  };

  var $ = function (id) {
    return document.getElementById(id);
  };

  /* ---------- DOM ---------- */

  var ICONS = {
    inbox: '<path d="M4 13l2.5-7h11L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/><path d="M4 13h4.5a3.5 3.5 0 0 0 7 0H20"/>',
    pulse: '<path d="M3 12h4l2.5-6 4 12 2.5-6h5"/>',
    check: '<path d="M4.5 12.5l5 5L19.5 7"/>',
    archive: '<rect x="3.5" y="4.5" width="17" height="4" rx="1"/><path d="M5.5 8.5v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-9M10 12.5h4"/>',
    alert: '<path d="M12 4.5l8.5 15h-17z"/><path d="M12 10v4.5M12 17v.4"/>',
    pin: '<path d="M9 4h6l-1 6 3 3H7l3-3z"/><path d="M12 13v7"/>',
    cloud: '<path d="M7 18a4 4 0 0 1-.5-7.97A5.5 5.5 0 0 1 17.2 9.1 4.5 4.5 0 0 1 17 18z"/>',
    laptop: '<rect x="5" y="5" width="14" height="10" rx="1.5"/><path d="M3 18.5h18"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
    columns: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M9.5 4.5v15M14.5 4.5v15"/>',
    open: '<path d="M8 16l8-8M9.5 8H16v6.5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    more: '<path d="M6 12h.01M12 12h.01M18 12h.01" stroke-width="2.8"/>',
    reply: '<path d="M10 8l-5 4.5 5 4.5"/><path d="M5 12.5h9a5 5 0 0 1 5 5V19"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    hourglass: '<path d="M7 4h10M7 20h10M8 4c0 4 4 5 4 8s-4 4-4 8M16 4c0 4-4 5-4 8s4 4 4 8"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 7.8v.4"/>',
    left: '<path d="M14.5 6l-6 6 6 6"/>',
    right: '<path d="M9.5 6l6 6-6 6"/>',
    trash: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
  };

  function icon(name, size) {
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    var px = String(size || 16);
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", px);
    svg.setAttribute("height", px);
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = ICONS[name] || ""; /* constantes desta página, nunca dados */
    return svg;
  }

  function add(el, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) child.forEach(function (c) { add(el, c); });
    else el.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }

  /* Cria um elemento. Todo texto entra por textContent: nada de dados em innerHTML. */
  function h(tag, props) {
    var el = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : String(v));
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }

  function setAttr(el, name, value) {
    if (value == null || value === false) {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else if (el.getAttribute(name) !== String(value)) el.setAttribute(name, String(value));
  }

  /* Põe `nodes` como filhos de `parent` mexendo só no que mudou. Um nó que continua na lista não sai do documento:
     o clique que começou nele termina nele, e o foco fica onde estava. */
  function syncChildren(parent, nodes) {
    Array.prototype.slice.call(parent.childNodes).forEach(function (node) {
      if (nodes.indexOf(node) === -1) parent.removeChild(node);
    });
    nodes.forEach(function (node, i) {
      if (parent.childNodes[i] !== node) parent.insertBefore(node, parent.childNodes[i] || null);
    });
  }

  function clip(text, n) {
    text = String(text || "").replace(/\s+/g, " ").trim();
    return text.length > n ? text.slice(0, n - 1) + "…" : text;
  }

  /* ---------- avisos rápidos ---------- */

  function toast(text, tone, opts) {
    opts = opts || {};
    var done = false;
    var el = h("div", { class: "toast", "data-tone": tone || null, role: tone === "crit" ? "alert" : null }, h("span", { text: text }));
    var close = function () {
      if (done) return false;
      done = true;
      clearTimeout(timer);
      el.remove();
      return true;
    };
    if (opts.action) {
      el.appendChild(
        h("button", {
          type: "button",
          text: opts.action,
          onclick: function () {
            if (close() && opts.onAction) opts.onAction();
          },
        }),
      );
    }
    var timer = setTimeout(function () {
      if (close() && opts.onTimeout) opts.onTimeout();
    }, opts.ms || (tone === "crit" ? 9000 : 5000));
    $("toasts").appendChild(el);
    return { close: close };
  }

  /* ---------- menu flutuante ---------- */

  var popAnchor = null;
  function closePop(refocus) {
    var pop = $("pop");
    if (pop.hidden) return;
    pop.hidden = true;
    pop.replaceChildren();
    if (refocus && popAnchor && document.contains(popAnchor)) popAnchor.focus();
    popAnchor = null;
  }
  function openPop(anchor, children) {
    var pop = $("pop");
    if (!pop.hidden && popAnchor === anchor) return closePop(true);
    closePop(false);
    popAnchor = anchor;
    pop.replaceChildren();
    add(pop, children);
    pop.hidden = false;
    var r = anchor.getBoundingClientRect();
    var w = pop.offsetWidth;
    var ht = pop.offsetHeight;
    pop.style.left = Math.max(12, Math.min(r.left, window.innerWidth - w - 12)) + "px";
    pop.style.top = (r.bottom + 6 + ht > window.innerHeight - 8 ? Math.max(8, r.top - ht - 6) : r.bottom + 6) + "px";
    var first = pop.querySelector("button, input");
    if (first) first.focus();
  }
  function popItem(iconName, label, sub, fn) {
    return h(
      "button",
      {
        class: "item",
        type: "button",
        role: "menuitem",
        onclick: function () {
          closePop(true);
          fn();
        },
      },
      icon(iconName, 16),
      h("span", null, sub ? h("small", { text: sub }) : null, label),
    );
  }

  /* ---------- estado ---------- */

  function setSessions(list) {
    S.sessions = list;
    S.byId = Object.create(null);
    list.forEach(function (s) {
      S.byId[s.id] = s;
    });
    S.recipients = S.recipients.filter(function (id) {
      return S.byId[id];
    });
  }

  function setLayout(next) {
    if (next === S.layout) return;
    S.layout = next;
    S.layoutRev++;
    renderBoard();
    renderSnips();
    saveLayoutSoon();
    warnLayoutUnsaved();
  }

  /* Avisa, uma vez, que há mudança de arranjo que não está sendo salva porque o arranjo salvo não pôde ser lido. */
  function warnLayoutUnsaved() {
    if (!S.db || !S.layoutBroken || S.layoutWarned || S.layoutRev === S.layoutSaved) return;
    S.layoutWarned = true;
    toast("Não consegui ler o arranjo salvo, então esta mudança vale só nesta visita.", "crit");
  }
  function layoutUnreadable() {
    S.layoutBroken = true;
    warnLayoutUnsaved(); /* a mudança pode ter sido feita antes de se saber que a leitura falhou */
  }

  var saveTimer = 0;
  var saving = false;
  function saveLayoutSoon() {
    if (!S.db || !S.layoutReady) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushLayout, 500);
  }
  function flushLayout() {
    if (saving || S.layoutRev === S.layoutSaved) return;
    var rev = S.layoutRev;
    saving = true;
    S.db
      .doc("deck/layout")
      .set(JSON.parse(JSON.stringify(S.layout)))
      .then(
        function () {
          S.layoutSaved = rev;
          saving = false;
          if (S.layoutRev !== rev) saveLayoutSoon();
        },
        function (e) {
          saving = false;
          toast("Não consegui salvar o arranjo das colunas (" + ((e && e.code) || "erro") + "). Ele vale só nesta visita.", "crit");
        },
      );
  }

  function sendState() {
    if (S.example) return "example";
    if (S.caps.mcp === null) return "checking";
    if (S.caps.mcp === false) return "off";
    if (S.caps.tools && S.caps.tools.indexOf("create_trigger") === -1) return "missing";
    return "ready";
  }
  var SEND_HINT = {
    example: "Envio desligado nos dados de exemplo.",
    checking: "Verificando o conector Claude Code Remote…",
    off: "Esta visualização não tem acesso a conectores. Use a seta do cartão para abrir a thread no Claude.",
    missing: "O Claude Code Remote não está disponível para esta página (confira em claude.ai → Configurações → Conectores). Use a seta do cartão para abrir a thread no Claude.",
    ready: "Chega em 1 a 2 min como tarefa agendada: boa para pedir e orientar. Para aprovar ação sensível, abra a thread pela seta do cartão. Ctrl+Enter envia.",
  };

  /* ---------- topo ---------- */

  function setText(el, value) {
    if (el.textContent !== value) el.textContent = value;
  }

  function renderLive() {
    var live = $("live");
    var text = $("live-text");
    var age = $("live-age");
    if (S.example) {
      live.dataset.level = "example";
      setText(text, "exemplo · dados fictícios");
      setText(age, "");
      return;
    }
    if (!S.snap.loaded) {
      live.dataset.level = "none";
      setText(text, S.snap.slow ? "ainda sem resposta do banco" : "lendo suas threads…");
      setText(age, "");
      return;
    }
    var f = Core.freshness(Date.now(), S.snap.syncedAt);
    var c = Core.counts(S.sessions);
    var parts = [];
    if (S.snap.syncedAt) {
      parts.push(c.working + " trabalhando");
      parts.push(c.needs + (c.needs === 1 ? " pede você" : " pedem você"));
      if (c.failed) parts.push(c.failed + " com erro");
    }
    /* O tempo relativo muda a cada minuto: fica fora da região anunciada, para o leitor de tela só ouvir mudança real. */
    var syncing = S.sync.state !== "idle";
    if (syncing) parts.push("sincronizando…");
    live.dataset.level = f.level;
    setText(text, parts.join(" · "));
    setText(age, syncing ? "" : (parts.length ? " · " : "") + f.label);
  }

  function renderNotice() {
    var box = $("notice");
    var msg = "";
    var tone = "info";
    if (S.example) msg = S.exampleWhy;
    else if (S.snap.error) {
      msg = "O banco deste painel parou de responder (" + S.snap.error + "). Recarregue a página para tentar de novo.";
      tone = "warn";
    } else if (!S.snap.loaded && S.snap.slow) msg = "O banco deste painel ainda não respondeu. Continuo tentando: nada foi perdido.";
    else if (S.snap.loaded && S.snap.missing) msg = "Ainda não há snapshot das suas threads. Clique em Sincronizar, ou peça “atualiza o deck” na conversa com o Claude.";
    else if (S.snap.loaded) {
      var f = Core.freshness(Date.now(), S.snap.syncedAt);
      if (f.level === "stale") {
        msg = f.future
          ? "O horário do snapshot está adiantado em relação ao relógio deste dispositivo, então não dá para saber a idade dele. Sincronize para atualizar."
          : "O snapshot tem mais de 3 horas: o estado das threads pode ter mudado. Sincronize para atualizar.";
        tone = "warn";
      }
    }
    if (box.dataset.msg === msg && box.dataset.tone === tone && box.hidden === !msg) return; /* nada mudou: não reanuncia */
    box.hidden = !msg;
    box.dataset.tone = tone;
    box.dataset.msg = msg;
    box.replaceChildren();
    if (msg) add(box, [icon(tone === "warn" ? "alert" : "info", 16), h("p", { text: msg })]);
  }

  function renderSync() {
    var btn = $("btn-sync");
    var st = S.sync.state;
    btn.disabled = st !== "idle";
    if (st === "idle") btn.textContent = "Sincronizar";
    else if (st === "firing") btn.textContent = "Pedindo…";
    else {
      var sec = Math.max(0, Math.floor((Date.now() - S.sync.since) / 1000));
      btn.textContent = "Sincronizando " + Math.floor(sec / 60) + ":" + (sec % 60 < 10 ? "0" : "") + (sec % 60);
    }
  }

  /* ---------- quadro ---------- */

  var STATE_LABEL = { working: "Trabalhando", blocked: "Esperando você", review: "Pronta para revisar", done: "Concluída", failed: "Com erro" };
  function stateLabel(s) {
    if (s.disconnected) return "Desconectada";
    if (s.bucket === "done" && s.archived) return "Arquivada";
    return STATE_LABEL[s.bucket] || s.bucket;
  }

  function latestSent(sid, now) {
    var best = null;
    S.sent.forEach(function (m) {
      if (m.sid === sid && now - m.at < SENT_SHOW_MS && (!best || m.at > best.at)) best = m;
    });
    return best;
  }

  function sentLine(s, now) {
    var m = latestSent(s.id, now);
    if (!m) return null;
    var head = m.status === "scheduled" ? "Você · agendada para " + Core.clock(m.runAt) : m.status === "unknown" ? "Você · envio incerto às " + Core.clock(m.ts || m.at) : "Você · não enviada às " + Core.clock(m.ts || m.at);
    return h("div", { class: "sent", "data-status": m.status }, h("b", { text: head }), clip(m.text, 160));
  }

  function cardEl(s) {
    var now = Date.now();
    var url = Core.sessionUrl(s.id);
    var picked = S.recipients.indexOf(s.id) !== -1;
    var pinned = S.layout.pins.indexOf(s.id) !== -1;
    var why = Core.sendBlockReason(s);
    var asks = Core.needsYou(s);
    return h(
      "article",
      { class: "card" + (s.unread ? " unread" : "") + (picked ? " picked" : ""), draggable: "true", role: "listitem", "data-sid": s.id },
      h("div", { class: "ava", "aria-hidden": "true", text: Core.initials(s.title) }),
      h("div", { class: "card-top" }, h("span", { class: "who", text: s.originLabel }), h("span", { class: "handle", text: [s.envLabel, s.machine].filter(Boolean).join(" · ") })),
      h(
        "p",
        { class: "meta" },
        h("time", { "data-ts": String(s.updatedAt), text: Core.relTime(now, s.updatedAt) }),
        h("span", { "aria-hidden": "true", text: "·" }),
        h("span", { class: "state", "data-b": s.disconnected ? "failed" : s.bucket, text: stateLabel(s) }),
        s.unread ? h("span", { text: "· não lida" }) : null,
      ),
      h("h3", { class: "card-title", text: s.title }),
      s.summary ? h("p", { class: "card-text", text: s.summary }) : null,
      s.needsAction ? h("div", { class: "ask" + (asks ? "" : " old") }, h("p", { class: "eyebrow", text: asks ? "Pede você" : "Ficou pendente" }), h("p", { text: s.needsAction })) : null,
      sentLine(s, now),
      h(
        "div",
        { class: "acts" },
        h("button", { class: "chip-btn", type: "button", "data-act": "reply", disabled: !!why, title: why || "Escrever só para esta thread" }, icon("reply", 14), "Responder"),
        h("button", { class: "chip-btn", type: "button", "data-act": "pick", "aria-pressed": String(picked), disabled: !!why, title: why || (picked ? "Tirar do envio" : "Juntar aos destinatários") }, icon(picked ? "check" : "plus", 14), picked ? "No envio" : "Juntar"),
        h("button", { class: "chip-btn", type: "button", "data-act": "pin", "aria-pressed": String(pinned), title: pinned ? "Tirar das fixadas" : "Fixar na coluna Fixadas" }, icon("pin", 14), pinned ? "Fixada" : "Fixar"),
      ),
      url ? h("a", { class: "icon-btn open", href: url, target: "_blank", rel: "noopener", draggable: "false", title: "Abrir no Claude", "aria-label": "Abrir “" + s.title + "” no Claude" }, icon("open", 17)) : null,
    );
  }

  /* Tudo de que o desenho do cartão depende, fora o tempo relativo (esse é atualizado no próprio nó). */
  function cardSig(s, now) {
    var m = latestSent(s.id, now);
    return JSON.stringify([s, S.recipients.indexOf(s.id) !== -1, S.layout.pins.indexOf(s.id) !== -1, m ? [m.status, m.at, m.ts, m.runAt, m.text] : 0]);
  }

  function stateBlock(iconName, title, text) {
    return h("div", { class: "empty" }, h("div", { class: "tile" }, icon(iconName, 24)), h("h3", { text: title }), h("p", { text: text }));
  }

  var colEls = Object.create(null); /* ids de coluna vêm do banco: "constructor" não pode achar Object.prototype */
  function buildColumn(col) {
    var meta = Core.columnMeta(col);
    var count = h("span", { class: "col-count", title: "Threads nesta coluna" });
    var body = h("div", { class: "col-body", role: "list" });
    var menu = h(
      "button",
      {
        class: "icon-btn",
        type: "button",
        "aria-haspopup": "true",
        "aria-label": "Opções da coluna " + meta.title,
        onclick: function (e) {
          openColumnMenu(col.id, e.currentTarget);
        },
      },
      icon("more", 18),
    );
    var head = h(
      "header",
      { class: "col-head", draggable: "true", title: "Arraste para reordenar as colunas" },
      h("div", { class: "col-icon" }, icon(meta.icon, 19)),
      h("div", { class: "col-names" }, h("p", { class: "eyebrow", text: meta.eyebrow }), h("h2", { class: "col-title", text: meta.title })),
      count,
      menu,
    );
    var root = h("section", { class: "col", "data-col": col.id, "data-type": col.type, "aria-label": meta.title }, head, body);
    return { root: root, body: body, count: count, meta: meta, key: Core.columnKey(col) };
  }

  function fillColumn(ce, col) {
    if (!S.example && !S.snap.loaded) {
      ce.count.textContent = "";
      ce.body.replaceChildren(
        S.snap.slow
          ? stateBlock("hourglass", "Ainda esperando o banco", "O banco deste painel ainda não respondeu. Continuo tentando.")
          : stateBlock("hourglass", "Lendo suas threads", "Elas aparecem aqui assim que o snapshot carregar."),
      );
      return;
    }
    var list = Core.columnSessions(col, S.sessions, S.layout, S.query);
    ce.count.textContent = String(list.length);
    if (!list.length) {
      ce.body.replaceChildren(S.query.trim() ? stateBlock("search", "Nada com esse filtro", "Nenhuma thread desta coluna combina com “" + clip(S.query, 40) + "”.") : stateBlock(ce.meta.icon, ce.meta.emptyTitle, ce.meta.emptyText));
      return;
    }
    var now = Date.now();
    var old = Object.create(null);
    Array.prototype.forEach.call(ce.body.children, function (el) {
      if (el.cardSig) old[el.dataset.sid] = el;
    });
    var top = ce.body.scrollTop;
    syncChildren(
      ce.body,
      list.map(function (s) {
        var sig = cardSig(s, now);
        var el = old[s.id];
        if (el && el.cardSig === sig) {
          var t = el.querySelector("time[data-ts]");
          if (t) setText(t, Core.relTime(now, s.updatedAt));
          return el;
        }
        el = cardEl(s);
        el.cardSig = sig;
        return el;
      }),
    );
    ce.body.scrollTop = top;
  }

  function focusKey() {
    var ae = document.activeElement;
    var board = $("board");
    if (!ae || !board.contains(ae)) return null;
    var card = ae.closest(".card");
    var col = ae.closest(".col");
    return col ? { col: col.dataset.col, sid: card ? card.dataset.sid : "", act: ae.dataset.act || "" } : null;
  }
  function restoreFocus(key) {
    if (!key || !colEls[key.col]) return;
    var root = colEls[key.col].root;
    var target = null;
    if (key.sid) {
      var card = root.querySelector('.card[data-sid="' + key.sid + '"]');
      if (card) target = key.act ? card.querySelector('[data-act="' + key.act + '"]') : card.querySelector(".open");
    } else target = root.querySelector(".col-head .icon-btn");
    if (target && !target.disabled) target.focus();
  }

  function renderBoard() {
    var board = $("board");
    var key = focusKey();
    var cols = S.layout.columns;
    Object.keys(colEls).forEach(function (id) {
      var keep = cols.some(function (c) {
        return c.id === id && Core.columnKey(c) === colEls[id].key;
      });
      if (!keep) {
        colEls[id].root.remove();
        delete colEls[id];
      }
    });
    var placeholder = board.querySelector(".board-empty");
    if (!cols.length) {
      if (!placeholder) board.replaceChildren(h("div", { class: "board-empty" }, stateBlock("columns", "Nenhuma coluna", "Use o botão Coluna, no topo, para montar o seu deck.")));
      return;
    }
    if (placeholder) placeholder.remove();
    cols.forEach(function (col, i) {
      var ce = colEls[col.id] || (colEls[col.id] = buildColumn(col));
      if (board.children[i] !== ce.root) board.insertBefore(ce.root, board.children[i] || null);
      fillColumn(ce, col);
    });
    restoreFocus(key);
  }

  function tickTimes() {
    var now = Date.now();
    document.querySelectorAll("time[data-ts]").forEach(function (t) {
      var txt = Core.relTime(now, Number(t.dataset.ts));
      if (t.textContent !== txt) t.textContent = txt;
    });
    renderLive();
    renderNotice();
    /* Um envio deixa de aparecer 12 horas depois. Com a página parada, é este relógio que tira a linha do cartão
       e a marca do destinatário. */
    var shown = countShown(now);
    if (shown !== S.sentShown) {
      S.sentShown = shown;
      if (S.snap.loaded) {
        renderBoard();
        renderRecipients();
      }
    }
  }

  function openColumnMenu(colId, anchor) {
    var idx = -1;
    S.layout.columns.forEach(function (c, i) {
      if (c.id === colId) idx = i;
    });
    if (idx === -1) return;
    var refocus = function () {
      var ce = colEls[colId];
      if (ce) ce.root.querySelector(".col-head .icon-btn").focus();
    };
    openPop(anchor, [
      idx > 0
        ? popItem("left", "Mover para a esquerda", "", function () {
            setLayout(Core.moveColumnBy(S.layout, colId, -1));
            refocus();
          })
        : null,
      idx < S.layout.columns.length - 1
        ? popItem("right", "Mover para a direita", "", function () {
            setLayout(Core.moveColumnBy(S.layout, colId, 1));
            refocus();
          })
        : null,
      popItem("trash", "Remover coluna", "", function () {
        var before = S.layout;
        var neighbor = (S.layout.columns[idx + 1] || S.layout.columns[idx - 1] || {}).id;
        setLayout(Core.removeColumn(S.layout, colId));
        var next = neighbor && colEls[neighbor] ? colEls[neighbor].root.querySelector(".col-head .icon-btn") : null;
        (next || $("btn-addcol")).focus();
        var gen = S.layoutGen;
        toast("Coluna removida.", null, {
          action: "Desfazer",
          onAction: function () {
            /* Se o arranjo foi trocado por um vindo do banco, as colunas de antes já não são as salvas. */
            if (gen !== S.layoutGen) return toast("O arranjo mudou depois disso, então não dá mais para desfazer.");
            setLayout(Core.sanitizeLayout({ columns: before.columns, pins: S.layout.pins, snippets: S.layout.snippets }));
          },
        });
      }),
    ]);
  }

  function openAddColumn(anchor) {
    var full = S.layout.columns.length >= Core.MAX_COLUMNS;
    var input = h("input", { id: "new-search", type: "text", maxlength: "80", placeholder: "Busca salva, ex.: deploy", "aria-label": "Texto da busca salva", autocomplete: "off" });
    var createSearch = function () {
      var q = input.value.trim();
      if (!q) return input.focus();
      closePop(true);
      addColumnAndShow({ type: "search", arg: q });
    };
    input.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return; /* 229: Enter que confirma a composição (Safari) */
      e.preventDefault();
      createSearch();
    });
    var items = Core.availableColumns(S.layout).map(function (spec) {
      var m = Core.columnMeta(spec);
      return popItem(m.icon, m.title, m.eyebrow, function () {
        addColumnAndShow(spec);
      });
    });
    openPop(
      anchor,
      full
        ? h("p", { class: "hint", text: "O deck já tem " + Core.MAX_COLUMNS + " colunas. Remova uma para criar outra." })
        : [
            items,
            items.length ? h("div", { class: "sep" }) : null,
            /* Sem <form>: num iframe sem allow-forms o envio de formulário é bloqueado antes do evento. */
            h("div", { class: "form" }, input, h("button", { class: "btn", type: "button", text: "Criar", onclick: createSearch })),
          ],
    );
  }

  function addColumnAndShow(spec) {
    var next = Core.addColumn(S.layout, spec);
    if (next === S.layout) return toast("Essa coluna já está no deck.");
    setLayout(next);
    var ce = colEls[next.columns[next.columns.length - 1].id];
    if (ce) ce.root.scrollIntoView({ inline: "end", block: "nearest" });
  }

  /* ---------- compositor ---------- */

  function renderSnips() {
    var box = $("snips");
    var old = box.querySelector(".snips-strip");
    var scroll = old ? old.scrollLeft : 0;
    var nodes = [];
    S.layout.snippets.forEach(function (text) {
      nodes.push(
        h(
          "span",
          { class: "snip", draggable: "true", "data-snip": text },
          h("span", { class: "snip-text", role: "button", tabindex: "0", "data-act": "snip-insert", title: "Clique para pôr na mensagem, ou arraste até uma thread para enviar", text: text }),
          h("button", { class: "snip-x", type: "button", "data-act": "snip-del", "aria-label": "Remover atalho “" + clip(text, 30) + "”" }, icon("x", 12)),
        ),
      );
    });
    var draft = S.draft.trim().replace(/\s+/g, " ");
    var canSave = draft && draft.length <= Core.MAX_SNIPPET_LEN && S.layout.snippets.indexOf(draft) === -1;
    var strip = h("div", { class: "snips-strip" }, nodes);
    box.replaceChildren(
      h("span", { class: "label", text: "Atalhos" }),
      strip,
      h("button", { class: "chip-btn", id: "btn-save-snip", type: "button", "data-act": "snip-save", disabled: !canSave, title: canSave ? "Guardar o texto atual como atalho" : "Escreva até " + Core.MAX_SNIPPET_LEN + " caracteres para guardar como atalho" }, icon("plus", 13), "Guardar mensagem"),
    );
    strip.scrollLeft = scroll;
  }

  /* O último envio para a thread que não foi uma falha definitiva ficou incerto? Vale por 12 horas. */
  function uncertainSent(sid, now) {
    var best = null;
    S.sent.forEach(function (m) {
      if (m.sid === sid && m.status !== "failed" && now - m.at < SENT_SHOW_MS && (!best || m.at > best.at)) best = m;
    });
    return !!best && best.status === "unknown";
  }

  /* Estado do destinatário. pending, sending e ok são o andamento do envio em curso; fail é a falha definitiva do
     último envio pelo compositor. A marca de envio incerto vem só do registro de envios (que inclui o que esta
     página acabou de enviar): continua depois de trocar a lista ou recarregar, e termina quando um envio seguinte
     para a thread é confirmado, ou em 12 horas. Ela passa na frente de "não enviada": uma nova tentativa que
     falha não diz se a anterior chegou. */
  function rcptStateOf(id) {
    var mem = S.rcptState[id];
    if (mem === "pending" || mem === "sending" || mem === "ok") return mem;
    return uncertainSent(id, Date.now()) ? "unknown" : mem || null;
  }

  var RCPT_NOTE = {
    pending: " · na fila deste envio",
    sending: " · enviando agora",
    ok: " · mensagem agendada",
    fail: " · não enviada",
    unknown: " · envio incerto: confira a thread antes de repetir",
  };

  function rcptEl(id) {
    /* Um botão só por destinatário: X enquanto dá para tirar; durante o envio vira o sinal de "enviando" ou "enviada". */
    var btn = h("button", { type: "button", "data-act": "rcpt-del", "data-sid": id }, h("span", { class: "g-x" }, icon("x", 12)), h("span", { class: "g-ok" }, icon("check", 12)), h("i", { class: "g-spin" }));
    return h("span", { class: "rcpt", "data-sid": id }, h("span", { class: "rcpt-name" }), btn);
  }

  /* Atualiza cada destinatário no próprio nó. Recriar os nós a cada passo do envio engolia o clique no X que
     estivesse no meio do caminho (o botão apertado sumia antes de ser solto) e tirava o foco do teclado. */
  function renderRecipients() {
    var box = $("rcpts");
    if (!S.recipients.length) {
      if (!box.classList.contains("none") || !box.firstChild) {
        box.className = "rcpts none";
        box.replaceChildren(document.createTextNode("Arraste threads para cá, ou use Responder num cartão"));
      }
      return;
    }
    var old = Object.create(null);
    Array.prototype.forEach.call(box.children, function (el) {
      old[el.dataset.sid] = el;
    });
    box.className = "rcpts";
    syncChildren(
      box,
      S.recipients.map(function (id) {
        var s = S.byId[id];
        var title = s ? s.title : id;
        var state = rcptStateOf(id);
        /* Sendo enviada ou já enviada neste envio: não dá mais para tirar. */
        var locked = state === "sending" || (S.sending && state === "ok");
        var el = old[id] || rcptEl(id);
        var btn = el.lastChild;
        setAttr(el, "class", locked ? "rcpt locked" : "rcpt");
        setAttr(el, "data-state", state);
        setAttr(el, "title", title + (RCPT_NOTE[state] || ""));
        setText(el.firstChild, title);
        setAttr(btn, "aria-disabled", locked ? "true" : null);
        setAttr(btn, "aria-label", locked ? "“" + clip(title, 40) + "”" + RCPT_NOTE[state] : "Tirar “" + clip(title, 40) + "” do envio");
        return el;
      }),
    );
  }

  function updateSendUi() {
    var st = sendState();
    var n = S.recipients.length;
    var btn = $("btn-send");
    btn.textContent = S.sending ? "Enviando…" : n > 1 ? "Enviar para " + n : "Enviar";
    btn.disabled = S.sending || st !== "ready" || !n || !S.draft.trim();
    var hint = $("dock-hint");
    hint.textContent = SEND_HINT[st];
    hint.dataset.tone = st === "off" || st === "missing" ? "warn" : "";
    var save = $("btn-save-snip");
    if (save) {
      var draft = S.draft.trim().replace(/\s+/g, " ");
      save.disabled = !(draft && draft.length <= Core.MAX_SNIPPET_LEN && S.layout.snippets.indexOf(draft) === -1);
    }
  }

  function renderDock() {
    renderSnips();
    renderRecipients();
    updateSendUi();
  }

  function setDraft(text, focus) {
    S.draft = text;
    var ta = $("draft");
    if (ta.value !== text) ta.value = text;
    updateSendUi();
    if (focus) {
      ta.focus();
      ta.setSelectionRange(text.length, text.length);
    }
  }

  function addRecipient(sid, only) {
    /* Durante um envio a lista só encolhe: trocar ou somar destinatários no meio mudaria quem recebe, sem aviso. */
    if (S.sendCancel) return toast("Espere o envio em andamento terminar.");
    var why = Core.sendBlockReason(S.byId[sid]);
    if (why) return toast(why, "crit");
    S.rcptState = Object.create(null);
    if (only) S.recipients = [sid];
    else if (S.recipients.indexOf(sid) === -1) S.recipients.push(sid);
    renderRecipients();
    updateSendUi();
    renderBoard();
  }
  /* Devolve false quando não tirou. */
  function removeRecipient(sid) {
    if (S.sendCancel) {
      if (S.rcptState[sid] === "sending" || S.rcptState[sid] === "ok") {
        toast("Essa thread já recebeu ou está recebendo a mensagem: não dá mais para tirar deste envio.");
        return false;
      }
      S.sendCancel[sid] = true; /* tirada pelo usuário no meio do envio: se ainda não foi, não vai */
    }
    S.recipients = S.recipients.filter(function (id) {
      return id !== sid;
    });
    delete S.rcptState[sid];
    renderRecipients();
    updateSendUi();
    renderBoard();
    return true;
  }

  /* ---------- envio ---------- */

  function sentKey(m) {
    return m.sid + "|" + m.at + "|" + m.status;
  }

  function countShown(now) {
    var k = 0;
    S.sent.forEach(function (m) {
      if (now - m.at < SENT_SHOW_MS) k++;
    });
    return k;
  }

  /* S.sent = o que o banco guarda + o que esta página registrou e o banco ainda não devolveu (gravação em curso
     ou recusada). Um registro só sai da parte local quando a gravação foi aceita e a cópia do banco chegou: uma
     gravação recusada não faz o envio sumir na próxima leitura da coleção. */
  function mergeSent() {
    var stored = Object.create(null);
    S.sentStored.forEach(function (m) {
      stored[sentKey(m)] = true;
    });
    S.sentLocal = S.sentLocal.filter(function (m) {
      return !(m.saved && stored[sentKey(m)]);
    });
    S.sent = S.sentStored.concat(
      S.sentLocal.filter(function (m) {
        return !stored[sentKey(m)];
      }),
    );
  }

  /* A contagem do que está à vista só é anotada aqui, junto com o desenho: é por ela que o relógio de 20 s sabe
     que um envio passou das 12 horas e precisa sair da tela. */
  function showSent() {
    S.sentShown = countShown(Date.now());
    if (!S.snap.loaded) return;
    renderBoard();
    renderRecipients(); /* a marca de envio incerto depende do registro */
  }

  /* O envio aparece na hora, sem esperar o banco devolver o registro. */
  function logSent(m) {
    /* `at` é a chave de ordem: nunca fica atrás do último envio conhecido para a mesma thread (relógio corrigido
       para trás, ou outro aparelho adiantado), porque é a ordem que diz qual foi o último. O horário de verdade,
       que o cartão mostra, fica em `ts`. */
    m.ts = m.at;
    S.sent.forEach(function (x) {
      if (x.sid === m.sid && x.at >= m.at) m.at = x.at + 1;
    });
    S.sentLocal.push(m);
    mergeSent();
    showSent();
    if (!S.db) return;
    var doc = { sid: m.sid, title: clip(m.title, 200), text: String(m.text).slice(0, 1000), at: new Date(m.at).toISOString(), sent_at: new Date(m.ts).toISOString(), run_at: new Date(m.runAt).toISOString(), status: m.status };
    if (m.triggerId) doc.trigger_id = m.triggerId;
    if (m.error) doc.error = clip(m.error, 300);
    S.db
      .collection("sent")
      .add(doc)
      .then(
        function () {
          m.saved = true;
          mergeSent();
        },
        function () {}, /* recusada: o registro continua valendo nesta visita */
      );
  }

  /* Agenda `text` em cada thread, uma chamada por vez. Nunca repete sozinho: criar tarefa é escrita. */
  function send(ids, text, fromComposer) {
    var st = sendState();
    if (st !== "ready") {
      toast(SEND_HINT[st], "crit");
      return Promise.resolve(false);
    }
    if (S.sending) {
      toast("Espere o envio em andamento terminar.");
      return Promise.resolve(false);
    }
    S.sending = true;
    if (fromComposer) {
      S.sendCancel = Object.create(null);
      S.rcptState = Object.create(null);
      ids.forEach(function (id) {
        S.rcptState[id] = "pending";
      });
      renderRecipients();
    }
    updateSendUi();
    var ok = [];
    var failures = [];
    var skipped = 0;
    var runAt = 0;
    var mark = function (id, state) {
      if (!fromComposer) return;
      if (state) S.rcptState[id] = state;
      else delete S.rcptState[id];
      renderRecipients();
    };
    var chain = ids.reduce(function (p, id) {
      return p.then(function () {
        /* Só pula quem o usuário tirou. Quem saiu da lista por outro motivo (snapshot novo) segue e falha com aviso. */
        if (fromComposer && S.sendCancel[id]) return void skipped++;
        var s = S.byId[id];
        var req;
        try {
          req = Core.buildSendRequest(s, text, Date.now());
        } catch (e) {
          failures.push(Core.errorInfo(e));
          mark(id, "fail");
          return;
        }
        mark(id, "sending");
        return S.mcp.callTool(SERVER, "create_trigger", req.input).then(
          function (res) {
            ok.push(id);
            runAt = req.runAt;
            mark(id, "ok");
            logSent({ sid: id, title: s.title, text: text, at: Date.now(), runAt: req.runAt, status: "scheduled", triggerId: Core.triggerIdOf(Core.payloadOf(res)) });
          },
          function (e) {
            var info = Core.errorInfo(e);
            failures.push(info);
            /* O envio incerto não fica no estado deste envio: quem marca o destinatário é o registro, gravado antes. */
            logSent({ sid: id, title: s.title, text: text, at: Date.now(), runAt: req.runAt, status: info.ambiguous ? "unknown" : "failed", error: info.text });
            mark(id, info.ambiguous ? null : "fail");
          },
        );
      });
    }, Promise.resolve());
    return chain.then(function () {
      S.sending = false;
      if (fromComposer) {
        S.sendCancel = null;
        S.recipients = S.recipients.filter(function (id) {
          return ok.indexOf(id) === -1;
        });
        if (!failures.length) {
          S.rcptState = Object.create(null);
          if (ok.length && S.draft === text) setDraft("", false); /* só limpa o que foi enviado; o que foi digitado durante o envio fica */
        }
      }
      var left = !skipped ? "" : skipped === 1 ? " 1 thread tirada da lista não recebeu." : " " + skipped + " threads tiradas da lista não receberam.";
      if (ok.length) toast((ok.length === 1 ? "Mensagem agendada" : "Mensagem agendada em " + ok.length + " threads") + " · entra às " + Core.clock(runAt) + "." + left);
      else if (skipped && !failures.length) toast("Nada enviado: os destinatários saíram da lista.");
      if (failures.length) {
        var unsure = failures.filter(function (f) {
          return f.ambiguous;
        });
        var lead = unsure[0] || failures[0];
        var hard = failures.length - unsure.length;
        var head = "";
        if (failures.length > 1) head = unsure.length ? (hard ? (hard === 1 ? "1 envio falhou e " : hard + " envios falharam e ") : "") + (unsure.length === 1 ? "1 ficou incerto. " : unsure.length + " ficaram incertos. ") : failures.length + " envios falharam. ";
        var body = (head + lead.text).replace(/\s+$/, "");
        /* Sem envio confirmado, é este aviso que conta quem ficou de fora. A mensagem do conector nem sempre termina em ponto. */
        if (left && !ok.length) body += (/[.!?…]$/.test(body) ? "" : ".") + left;
        toast(body, "crit");
      }
      renderDock();
      renderBoard();
      return !failures.length;
    });
  }

  function quickSend(sid, text) {
    var s = S.byId[sid];
    var st = sendState();
    var why = Core.sendBlockReason(s) || (st !== "ready" ? SEND_HINT[st] : "");
    if (why) return toast(why, "crit");
    toast("Enviando “" + clip(text, 44) + "” para “" + clip(s.title, 40) + "” em 5 s.", null, {
      action: "Desfazer",
      ms: QUICK_DELAY,
      onAction: function () {
        toast("Envio cancelado.");
      },
      onTimeout: function go() {
        if (S.sending) return void setTimeout(go, 400);
        send([sid], text, false);
      },
    });
  }

  /* ---------- sincronização ---------- */

  function stopSync() {
    clearTimeout(S.sync.timer);
    clearInterval(S.sync.ticker);
    S.sync = { state: "idle", since: 0, baseline: 0, provisional: false, blind: false, timer: 0, ticker: 0 };
    renderSync();
    renderLive();
  }

  function requestSync() {
    if (S.sync.state !== "idle") return;
    var ask = "Peça “atualiza o deck” na conversa com o Claude.";
    if (S.example) return toast("Sincronização desligada nos dados de exemplo.");
    if (S.snap.error) return toast("O banco deste painel parou de responder. Recarregue a página antes de sincronizar.", "crit");
    if (!S.syncTriggerId && (S.dbWait || (S.db && !S.configLoaded))) return toast("Ainda lendo a configuração da sincronização. Tente de novo em instantes.");
    if (!S.syncTriggerId) return toast(S.configError ? "Não consegui ler a configuração da sincronização. Recarregue o painel." : "A sincronização ainda não foi ligada a este painel. " + ask, S.configError ? "crit" : null);
    if (!S.mcp) return toast(S.caps.mcp === null ? "Ainda verificando o conector. Tente de novo em instantes." : "Esta visualização não tem acesso a conectores. " + ask, "crit");
    if (S.caps.tools && S.caps.tools.indexOf("fire_trigger") === -1) return toast("Esta página não consegue disparar a sincronização. " + ask, "crit");
    S.sync = { state: "firing", since: Date.now(), baseline: S.snap.syncedAt, provisional: !S.snap.server && (!S.snap.loaded || Date.now() - S.dbSince < SYNC_SETTLE), blind: false, timer: 0, ticker: 0 };
    renderSync();
    S.mcp.callTool(SERVER, "fire_trigger", { trigger_id: S.syncTriggerId }).then(
      function () {
        if (S.sync.state !== "firing") return;
        S.sync.state = "waiting";
        S.sync.ticker = setInterval(renderSync, 1000);
        S.sync.timer = setTimeout(function () {
          var blind = S.sync.blind;
          stopSync();
          if (blind) toast("Nenhum snapshot mais novo chegou em 15 minutos. Se o quadro estiver desatualizado, peça “atualiza o deck” na conversa com o Claude.");
          else toast("A sincronização não respondeu em 15 minutos. " + ask, "crit");
        }, SYNC_TIMEOUT);
        renderSync();
        renderLive();
        toast("Sincronização pedida. Um agente relê todas as suas threads: leva de 5 a 8 minutos.");
      },
      function (e) {
        stopSync();
        toast(Core.errorInfo(e).text, "crit");
      },
    );
  }

  /* ---------- dados ---------- */

  function useExamples(why) {
    var snap = Core.parseSnapshot(Core.exampleSnapshot(Date.now()));
    S.example = true;
    S.exampleWhy = why;
    S.snap = { loaded: true, syncedAt: snap.syncedAt, missing: false, slow: false, error: "", server: false };
    setSessions(snap.sessions);
    renderAll();
  }

  /* Destinatários guardados numa recarga voltam uma vez só, quando as threads carregam, e só se nada foi escolhido
     antes: restaurar depois sobrescreveria um Responder que o usuário acabou de clicar. */
  function restoreRecipients() {
    var keep = S.restore;
    if (!keep || !S.sessions.length) return;
    S.restore = null;
    if (S.recipients.length) return;
    S.recipients = keep.filter(function (id) {
      return S.byId[id] && !Core.sendBlockReason(S.byId[id]);
    });
  }

  function applySnapshot(data, cached) {
    var snap = Core.parseSnapshot(data);
    var waiting = S.sync.state !== "idle";
    var first = !S.snap.loaded;
    if (waiting && S.sync.provisional && (!cached || first)) {
      /* A sincronização foi pedida antes de a leitura do servidor chegar (na tela havia só a cópia em cache, ou
         nada). Esta leitura é o ponto de partida da espera, a não ser que o snapshot dela tenha sido gravado depois
         do clique: aí ela já é o resultado, e segue para a regra normal logo abaixo.
         Essa comparação junta dois relógios (o de quem gravou e o deste aparelho). Por isso, com uma cópia na tela,
         uma leitura que chega mais de 2 minutos depois do clique também segue para a regra normal: a primeira
         leitura não demora isso, e é assim que o resultado termina a espera num aparelho de relógio adiantado.
         A primeira leitura de todas, vinda do cache, ainda não é a do servidor: a espera por ela continua. */
      if (!cached) S.sync.provisional = false;
      var late = !first && Date.now() - S.sync.since >= SYNC_LATE;
      if (!(snap.syncedAt > S.sync.since) && !late) {
        S.sync.baseline = snap.syncedAt;
        /* Sem nada na tela antes, não dá para saber se esta leitura é velha ou se já é o resultado, visto por um
           relógio adiantado. Se nada mais novo chegar, o aviso dos 15 minutos não acusa falha. */
        if (first) S.sync.blind = true;
        waiting = false;
      }
    }
    /* A sincronização terminou quando o horário do snapshot anda para a frente. Se o anterior já estava adiantado
       em relação a este relógio, basta ele mudar: um horário correto viria "antes" do errado. */
    var prev = S.sync.baseline;
    var fresh = waiting && snap.syncedAt > 0 && snap.syncedAt !== prev && (snap.syncedAt > prev || prev > S.sync.since);
    S.snap = { loaded: true, syncedAt: snap.syncedAt, missing: !data, slow: false, error: "", server: !cached || S.snap.server };
    setSessions(snap.sessions);
    restoreRecipients();
    if (fresh) {
      stopSync();
      toast("Snapshot atualizado: " + snap.sessions.length + " threads.");
    }
    renderAll();
  }

  function connectDb() {
    var slowTimer = setTimeout(function () {
      if (S.snap.loaded) return;
      S.snap.slow = true;
      renderAll();
    }, 10000);
    var settle = function () {
      clearTimeout(slowTimer);
    };
    window.claude.use("db").then(
      function (db) {
        S.dbWait = false;
        if (!db) {
          settle();
          return useExamples("Não consegui abrir o banco deste painel nesta visualização, então estes são dados de exemplo. Abra o painel no Claude para ver suas threads.");
        }
        S.db = db;
        S.dbSince = Date.now();
        db.doc("deck/snapshot").onSnapshot(
          function (snap) {
            var cached = !!(snap.metadata && snap.metadata.fromCache);
            if (!snap.exists && cached) return; /* ainda não é definitivo */
            settle();
            applySnapshot(snap.exists ? snap.data() : null, cached);
          },
          function (e) {
            settle();
            S.snap.loaded = true;
            S.snap.error = (e && e.code) || "erro";
            if (S.sync.state !== "idle") {
              /* Sem a leitura do snapshot não há como saber quando a sincronização termina. */
              stopSync();
              toast("Parei de esperar a sincronização: o banco deste painel parou de responder.", "crit");
            }
            renderAll();
          },
        );
        var layoutBase = ""; /* último arranjo vindo do banco que foi posto na tela (cache ou servidor) */
        db.doc("deck/layout").onSnapshot(
          function (snap) {
            var md = snap.metadata || {};
            if (md.hasPendingWrites) return;
            var dirty = S.layoutRev !== S.layoutSaved;
            var stored = snap.exists ? Core.sanitizeLayout(snap.data()) : null;
            var storedKey = stored ? JSON.stringify(stored) : "";
            if (stored && dirty && !S.layoutReady && !md.fromCache && storedKey !== layoutBase) {
              /* Havia um arranjo salvo que ainda não tinha chegado: ele vale, a mudança precoce não.
                 (Mudança feita sobre uma cópia em cache igual a esta não cai aqui: ela é mantida e salva.) */
              S.layoutSaved = S.layoutRev;
              dirty = false;
              toast("Seu arranjo salvo acabou de carregar. A mudança feita antes disso não foi mantida.");
            }
            if (stored && !dirty) {
              layoutBase = storedKey;
              if (storedKey !== JSON.stringify(Core.sanitizeLayout(S.layout))) {
                S.layout = stored;
                S.layoutGen++; /* invalida um "Desfazer" pendente, que regravaria colunas de antes desta carga */
                renderBoard();
                renderSnips();
              }
            }
            if (!md.fromCache && !S.layoutReady) {
              S.layoutReady = true;
              S.layoutBroken = false;
              S.layoutWarned = false;
              if (dirty) saveLayoutSoon();
            }
          },
          function () {
            if (!S.layoutReady) layoutUnreadable(); /* depois de carregado, gravar continua funcionando */
          },
        );
        /* Sem resposta definitiva em 12 s, as mudanças de arranjo passam a avisar que não estão sendo salvas. */
        setTimeout(function () {
          if (!S.layoutReady) layoutUnreadable();
        }, LAYOUT_WAIT);
        db.doc("deck/config").onSnapshot(
          function (snap) {
            if (!snap.exists && snap.metadata && snap.metadata.fromCache) return; /* ainda não é definitivo */
            var id = snap.exists ? String((snap.data() || {}).sync_trigger_id || "") : "";
            S.syncTriggerId = /^trig_[A-Za-z0-9]+$/.test(id) ? id : "";
            S.configError = false;
            S.configLoaded = true;
          },
          function () {
            S.configError = true;
            S.configLoaded = true;
          },
        );
        db.collection("sent")
          .orderBy("at", "desc")
          .limit(300)
          .onSnapshot(
            function (qs) {
              var now = Date.now();
              S.sentStored = [];
              qs.docs.forEach(function (d) {
                var v = d.data() || {};
                var at = Date.parse(v.at) || 0;
                if (now - at <= SENT_KEEP_MS && Core.isSessionId(v.sid)) S.sentStored.push({ sid: v.sid, text: String(v.text || ""), at: at, ts: Date.parse(v.sent_at) || at, runAt: Date.parse(v.run_at) || at, status: String(v.status || "") });
              });
              mergeSent();
              showSent();
            },
            function () {},
          );
        /* Limpeza: uma leitura só, dos mais antigos, apagando até 25 que passaram do prazo. */
        var pruned = false;
        var stopPrune = db
          .collection("sent")
          .orderBy("at", "asc")
          .limit(25)
          .onSnapshot(
            function (qs) {
              if (pruned || (qs.metadata && qs.metadata.fromCache)) return;
              pruned = true;
              if (typeof stopPrune === "function") stopPrune();
              var now = Date.now();
              qs.docs
                .filter(function (d) {
                  return now - (Date.parse((d.data() || {}).at) || 0) > SENT_KEEP_MS;
                })
                .reduce(function (p, d) {
                  return p.then(function () {
                    return db.doc("sent/" + d.id).delete();
                  });
                }, Promise.resolve())
                .catch(function () {});
            },
            function () {},
          );
      },
      function () {
        S.dbWait = false;
        settle();
        useExamples("Não consegui abrir o banco deste painel, então estes são dados de exemplo.");
      },
    );
  }

  function connectMcp() {
    var done = function () {
      updateSendUi();
    };
    window.claude.use("mcp").then(
      function (mcp) {
        if (!mcp) {
          S.caps.mcp = false;
          return done();
        }
        S.mcp = mcp;
        mcp.listTools(SERVER).then(
          function (res) {
            var srv = ((res && res.servers) || []).filter(function (x) {
              return x.server === SERVER;
            })[0];
            S.caps.tools = srv
              ? srv.tools.map(function (t) {
                  return t.name;
                })
              : [];
            S.caps.mcp = true;
            done();
          },
          function () {
            S.caps.mcp = true; /* sem lista: a própria chamada dirá o que falta */
            done();
          },
        );
      },
      function () {
        S.caps.mcp = false;
        done();
      },
    );
  }

  function drawIcon() {
    var c = document.createElement("canvas");
    c.width = c.height = 256;
    var g = c.getContext("2d");
    var rr = function (x, y, w, hh, r) {
      g.beginPath();
      g.moveTo(x + r, y);
      g.arcTo(x + w, y, x + w, y + hh, r);
      g.arcTo(x + w, y + hh, x, y + hh, r);
      g.arcTo(x, y + hh, x, y, r);
      g.arcTo(x, y, x + w, y, r);
      g.closePath();
      g.fill();
    };
    g.fillStyle = "#1f1e1c";
    rr(16, 16, 224, 224, 52);
    g.fillStyle = "#ea7a4f";
    rr(56, 62, 40, 132, 12);
    rr(108, 62, 40, 92, 12);
    rr(160, 62, 40, 112, 12);
    return c.toDataURL("image/png");
  }

  function connectDesktop() {
    window.claude.use("desktop").then(
      function (desktop) {
        if (!desktop) return;
        if (desktop.app && desktop.app.dock) desktop.app.dock.setIcon(drawIcon()).catch(function () {});
        if (!desktop.install || desktop.window) return;
        var btn = $("btn-install");
        var offer = function (state) {
          if (state === "opened" || state === "cancelled") return;
          var open = state === "installed" && desktop.install.open;
          btn.hidden = !(open || state === "available");
          btn.textContent = open ? "Abrir app" : "Instalar como app";
          btn.onclick = function () {
            desktop.install[open ? "open" : "request"]().then(offer, function () {});
          };
        };
        desktop.install.state().then(offer, function () {});
      },
      function () {},
    );
  }

  /* ---------- arrastar e soltar ---------- */

  var drag = null;
  var DRAG_TYPE = "application/x-deck";
  /* Só vale o arrasto que começou aqui: link, texto ou arquivo vindo de fora não é aceito. */
  function ours(e) {
    if (!drag) return false;
    if (!drag.typed) return true;
    var types = e.dataTransfer && e.dataTransfer.types;
    return !!types && Array.prototype.indexOf.call(types, DRAG_TYPE) !== -1;
  }
  function clearMarks() {
    document.querySelectorAll(".drop-before, .drop-after, .drop-ok, .drop-snip").forEach(function (el) {
      el.classList.remove("drop-before", "drop-after", "drop-ok", "drop-snip");
    });
  }
  function endDrag() {
    drag = null;
    clearMarks();
    document.body.classList.remove("drag-thread", "drag-column", "drag-snippet");
    document.querySelectorAll(".dragging").forEach(function (el) {
      el.classList.remove("dragging");
    });
  }
  function near(e, sel) {
    return e.target && e.target.closest ? e.target.closest(sel) : null;
  }
  /* Coluna antes da qual a arrastada cairia; null = fim. */
  function columnDropBefore(x) {
    for (var i = 0; i < S.layout.columns.length; i++) {
      var id = S.layout.columns[i].id;
      if (id === drag.value || !colEls[id]) continue;
      var r = colEls[id].root.getBoundingClientRect();
      if (x < r.left + r.width / 2) return id;
    }
    return null;
  }

  function bindDrag() {
    var board = $("board");
    var dock = $("dock");
    document.addEventListener("dragstart", function (e) {
      var kind = "";
      var value = "";
      var el = null;
      var card = near(e, ".card");
      var snip = near(e, ".snip");
      var head = near(e, ".col-head");
      if (drag) endDrag(); /* sobra de um arrasto que não terminou */
      if (card) {
        kind = "thread";
        value = card.dataset.sid;
        el = card;
      } else if (snip) {
        kind = "snippet";
        value = snip.dataset.snip;
        el = snip;
      } else if (head) {
        kind = "column";
        value = head.parentNode.dataset.col;
        el = head.parentNode;
      } else return;
      drag = { kind: kind, value: value, typed: false };
      try {
        e.dataTransfer.effectAllowed = kind === "column" ? "move" : "copy";
        e.dataTransfer.setData("text/plain", kind === "thread" ? Core.sessionUrl(value) || value : kind === "snippet" ? value : "");
        e.dataTransfer.setData(DRAG_TYPE, kind);
        drag.typed = true;
      } catch (_) {
        /* alguns navegadores recusam; o arrasto segue pelo estado interno */
      }
      closePop(false);
      el.classList.add("dragging");
      document.body.classList.add("drag-" + kind);
      /* O quadro pode ser redesenhado no meio do arrasto e soltar este nó: o fim é ouvido nele também. */
      el.addEventListener("dragend", endDrag, { once: true });
    });
    document.addEventListener("dragend", endDrag);

    board.addEventListener("dragover", function (e) {
      if (!ours(e)) return;
      clearMarks();
      if (drag.kind === "column") {
        e.preventDefault();
        var before = columnDropBefore(e.clientX);
        if (before) colEls[before].root.classList.add("drop-before");
        else {
          var others = S.layout.columns.filter(function (c) {
            return c.id !== drag.value && colEls[c.id];
          });
          if (others.length) colEls[others[others.length - 1].id].root.classList.add("drop-after");
        }
      } else if (drag.kind === "thread") {
        var col = near(e, ".col");
        if (col && col.dataset.type === "pinned") {
          e.preventDefault();
          col.classList.add("drop-ok");
        }
      } else if (drag.kind === "snippet") {
        var card = near(e, ".card");
        if (card) {
          e.preventDefault();
          card.classList.add("drop-snip");
        }
      }
    });
    board.addEventListener("drop", function (e) {
      if (!ours(e)) return;
      var d = drag;
      if (d.kind === "column") {
        e.preventDefault();
        var before = columnDropBefore(e.clientX);
        endDrag();
        setLayout(Core.moveColumnBefore(S.layout, d.value, before));
      } else if (d.kind === "thread") {
        var col = near(e, ".col");
        var over = near(e, ".card");
        if (!col || col.dataset.type !== "pinned") return;
        e.preventDefault();
        endDrag();
        if (over && over.dataset.sid === d.value) return; /* solto nele mesmo: nada muda */
        var pinned = Core.pin(S.layout, d.value, over ? over.dataset.sid : null);
        if (pinned === S.layout && S.layout.pins.indexOf(d.value) === -1) toast("Limite de " + Core.MAX_PINS + " threads fixadas. Desafixe alguma primeiro.", "crit");
        else setLayout(pinned);
      } else if (d.kind === "snippet") {
        var card = near(e, ".card");
        if (!card) return;
        e.preventDefault();
        endDrag();
        quickSend(card.dataset.sid, d.value);
      }
    });

    dock.addEventListener("dragover", function (e) {
      if (!ours(e) || drag.kind === "column") return;
      e.preventDefault();
      dock.classList.add("drop-ok");
    });
    dock.addEventListener("dragleave", function (e) {
      if (!dock.contains(e.relatedTarget)) dock.classList.remove("drop-ok");
    });
    dock.addEventListener("drop", function (e) {
      if (!ours(e) || drag.kind === "column") return;
      e.preventDefault();
      var d = drag;
      endDrag();
      if (d.kind === "thread") addRecipient(d.value, false);
      else setDraft((S.draft.trim() ? S.draft.replace(/\s+$/, "") + " " : "") + d.value, true);
    });
  }

  /* ---------- eventos ---------- */

  function bindUi() {
    /* O botão de cartão que o ponteiro apertou. Se o quadro anda com o botão apertado (o cartão de cima ganha a
       linha do envio), o navegador entrega o clique a outro elemento, e o pedido se perderia: tirar uma thread do
       envio não pode falhar em silêncio. Com o ponteiro parado entre apertar e soltar, vale o botão apertado;
       arrastar o ponteiro para fora dele continua cancelando o clique. */
    var pressed = null;
    document.addEventListener(
      "pointerdown",
      function (e) {
        var btn = e.target && e.target.closest ? e.target.closest("#board .card [data-act]") : null;
        pressed = btn ? { btn: btn, x: e.clientX, y: e.clientY } : null;
      },
      true,
    );
    $("board").addEventListener("click", function (e) {
      var btn = near(e, "[data-act]");
      var held = pressed;
      pressed = null;
      if (held && held.btn !== btn && e.detail !== 0 && held.btn.isConnected && !held.btn.disabled && Math.abs(e.clientX - held.x) <= PRESS_SLOP && Math.abs(e.clientY - held.y) <= PRESS_SLOP) btn = held.btn;
      var card = btn && btn.closest(".card");
      if (!btn || !card) return;
      var sid = card.dataset.sid;
      if (btn.dataset.act === "reply") {
        addRecipient(sid, true);
        if (S.recipients.length) $("draft").focus();
      } else if (btn.dataset.act === "pick") {
        if (S.recipients.indexOf(sid) === -1) addRecipient(sid, false);
        else removeRecipient(sid);
      } else if (btn.dataset.act === "pin") {
        var isPinned = S.layout.pins.indexOf(sid) !== -1;
        var nextPins = isPinned ? Core.unpin(S.layout, sid) : Core.pin(S.layout, sid, null);
        if (!isPinned && nextPins === S.layout) toast("Limite de " + Core.MAX_PINS + " threads fixadas. Desafixe alguma primeiro.", "crit");
        else setLayout(nextPins);
      }
    });

    /* Depois de apagar um item, o foco vai para o vizinho. Sem vizinho, vai para a mensagem só quando a ação veio
       do teclado: num toque, focar a caixa de texto abriria o teclado virtual por cima do quadro. */
    var focusNext = function (el, e) {
      if (el) el.focus();
      else if (e.detail === 0) $("draft").focus();
    };

    var snipAct = function (e) {
      var btn = near(e, "[data-act]");
      if (!btn) return;
      var snip = near(e, ".snip");
      var act = btn.dataset.act;
      if (act === "snip-insert" && snip) setDraft((S.draft.trim() ? S.draft.replace(/\s+$/, "") + " " : "") + snip.dataset.snip, true);
      else if (act === "snip-del" && snip) {
        var at = S.layout.snippets.indexOf(snip.dataset.snip);
        setLayout(Core.removeSnippet(S.layout, snip.dataset.snip));
        var left = $("snips").querySelectorAll(".snip-x");
        focusNext(left[Math.min(at, left.length - 1)], e);
      } else if (act === "snip-save") {
        var next = Core.addSnippet(S.layout, S.draft);
        if (next !== S.layout) {
          setLayout(next);
          updateSendUi();
          toast("Atalho guardado.");
          var made = $("snips").querySelectorAll(".snip-text");
          if (made.length) {
            made[made.length - 1].focus();
            made[made.length - 1].scrollIntoView({ block: "nearest", inline: "nearest" });
          }
        } else if (S.layout.snippets.length >= Core.MAX_SNIPPETS) toast("Limite de " + Core.MAX_SNIPPETS + " atalhos. Apague um para guardar outro.", "crit");
      }
    };
    $("snips").addEventListener("click", snipAct);
    $("snips").addEventListener("keydown", function (e) {
      if ((e.key === "Enter" || e.key === " ") && e.target.classList && e.target.classList.contains("snip-text")) {
        e.preventDefault();
        snipAct(e);
      }
    });

    $("rcpts").addEventListener("click", function (e) {
      var btn = near(e, '[data-act="rcpt-del"]');
      if (!btn) return;
      var ids = S.recipients.slice();
      var at = ids.indexOf(btn.dataset.sid);
      if (!removeRecipient(btn.dataset.sid)) return;
      /* O foco vai para o vizinho que ainda dá para tirar: o seguinte e, sem ele, o anterior mais próximo. */
      var open = Object.create(null);
      Array.prototype.forEach.call($("rcpts").querySelectorAll('[data-act="rcpt-del"]:not([aria-disabled])'), function (b) {
        open[b.dataset.sid] = b;
      });
      var next = ids
        .slice(at + 1)
        .concat(ids.slice(0, at).reverse())
        .filter(function (id) {
          return open[id];
        })[0];
      focusNext(next ? open[next] : null, e);
    });

    var ta = $("draft");
    ta.addEventListener("input", function () {
      S.draft = ta.value;
      updateSendUi();
    });
    var submit = function () {
      if ($("btn-send").disabled) return;
      send(S.recipients.slice(), S.draft, true);
    };
    ta.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (e.repeat) return; /* tecla segurada não reenvia */
        submit();
      }
    });
    $("btn-send").addEventListener("click", submit);

    var q = $("q");
    q.addEventListener("input", function () {
      S.query = q.value;
      renderBoard();
    });
    $("btn-sync").addEventListener("click", requestSync);
    $("btn-addcol").addEventListener("click", function (e) {
      openAddColumn(e.currentTarget);
    });

    /* Tecla segurada repete o keydown, e cada repetição acionaria o botão que tem o foco. Como o foco passa para o
       vizinho depois de apagar, um Enter segurado apagaria a lista inteira. A repetição é ignorada nos botões e,
       enquanto a tecla que acionou um botão não for solta, também onde o foco for parar. */
    var heldKey = "";
    document.addEventListener(
      "keydown",
      function (e) {
        if (e.key !== "Enter" && e.key !== " ") return;
        var onButton = !!(e.target && e.target.closest && e.target.closest("button, [role=button]"));
        if (!e.repeat) {
          heldKey = onButton ? e.key : "";
          return;
        }
        if (onButton || heldKey === e.key) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      true,
    );
    document.addEventListener(
      "keyup",
      function (e) {
        if (e.key === heldKey) heldKey = "";
      },
      true,
    );
    window.addEventListener("blur", function () {
      heldKey = "";
    });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closePop(true);
    });
    document.addEventListener("pointerdown", function (e) {
      var pop = $("pop");
      if (!pop.hidden && !pop.contains(e.target) && popAnchor && !popAnchor.contains(e.target)) closePop(false);
    });
    window.addEventListener("resize", function () {
      closePop(false);
    });
  }

  function renderAll() {
    renderLive();
    renderNotice();
    renderSync();
    renderBoard();
    renderDock();
  }

  function whenRuntime(cb) {
    var tries = 0;
    (function poll() {
      if (window.claude && typeof window.claude.use === "function") return cb(true);
      if (++tries > 15) return cb(false);
      setTimeout(poll, 100);
    })();
  }

  function start(saved) {
    saved = saved && typeof saved === "object" ? saved : {};
    if (typeof saved.draft === "string") S.draft = saved.draft.slice(0, Core.MAX_TEXT);
    if (typeof saved.query === "string") S.query = saved.query.slice(0, 80);
    var keep = Array.isArray(saved.recipients) ? saved.recipients.filter(Core.isSessionId) : [];
    if (keep.length) S.restore = keep; /* voltam quando as threads carregarem (restoreRecipients) */
    $("draft").value = S.draft;
    $("q").value = S.query;
    bindUi();
    bindDrag();
    renderAll();
    whenRuntime(function (has) {
      if (!has) return useExamples("Você está vendo dados de exemplo. Abra este painel no Claude para ver e comandar as suas threads.");
      connectDb();
      connectMcp();
      connectDesktop();
    });
    setInterval(tickTimes, 20000);
  }

  var hot = window.claude && window.claude.hot;
  if (hot && typeof hot.snapshot === "function") {
    hot.snapshot(function () {
      /* Quem já recebeu, ou está recebendo, não volta como destinatário depois da recarga: reenviar duplicaria a mensagem. */
      var pending = (S.restore || S.recipients).filter(function (id) {
        return S.rcptState[id] !== "ok" && S.rcptState[id] !== "sending";
      });
      return { draft: S.draft, query: S.query, recipients: pending };
    });
  }
  if (hot && typeof hot.ready === "function") hot.ready(start);
  else start((hot && hot.data) || {});
})();
