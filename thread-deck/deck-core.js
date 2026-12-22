/* Deck de threads: lógica pura, sem DOM. Coberta por tests/deck-core.test.js. */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DeckCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var SERVER = "Claude Code Remote";
  var MAX_COLUMNS = 12;
  var MAX_PINS = 200;
  var MAX_SNIPPETS = 12;
  var MAX_SNIPPET_LEN = 280;
  var MAX_TEXT = 20000;
  var SEND_LEAD_MS = 45000;

  var BUCKETS = ["blocked", "working", "review", "done", "failed"];
  var ENVS = ["anthropic_cloud", "bridge"];

  var DEFAULT_SNIPPETS = [
    "Continue de onde parou.",
    "Resuma o estado atual em 3 linhas.",
    "Rode os testes e me diga o resultado.",
    "Liste o que falta para concluir e o que depende de mim.",
  ];

  function str(v) {
    return typeof v === "string" ? v : "";
  }
  function own(map, key) {
    return Object.prototype.hasOwnProperty.call(map, key);
  }
  /* Instante em ms. Aceita ISO 8601 (sem fuso conta como UTC) e época numérica em segundos ou ms. */
  var ISO_TIME = /^(\d{4}-\d{2}-\d{2})(?:[Tt ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*([Zz]|[+-]\d{2}(?::?\d{2})?)?)?$/;
  /* Horário em milissegundos. Aceita número (segundos ou milissegundos) e ISO 8601; sem fuso vale UTC.
     Qualquer outro texto é 0: Date.parse sozinho aceitaria "5" ou "session 7", e leria no fuso local. */
  function ms(v) {
    if (typeof v === "number") return isFinite(v) && v > 0 ? (v < 1e11 ? v * 1000 : v) : 0;
    var m = ISO_TIME.exec(str(v).trim());
    if (!m) return 0;
    var zone = (m[5] || "Z").toUpperCase();
    if (/^[+-]\d{2}$/.test(zone)) zone += ":00";
    else if (/^[+-]\d{4}$/.test(zone)) zone = zone.slice(0, 3) + ":" + zone.slice(3);
    var t = Date.parse(m[1] + "T" + (m[2] || "00:00") + ":" + (m[3] || "00") + "." + ((m[4] || "") + "000").slice(0, 3) + zone);
    return isFinite(t) && t > 0 ? t : 0;
  }
  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }
  function fold(v) {
    return str(v)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  }
  function pad2(n) {
    return (n < 10 ? "0" : "") + n;
  }

  /* ---------- sessões ---------- */

  function isSessionId(id) {
    return /^session_[A-Za-z0-9]{6,80}$/.test(str(id));
  }
  function sessionUrl(id) {
    return isSessionId(id) ? "https://claude.ai/code/" + id : null;
  }

  var BUCKET_MAP = { WORKING: "working", BLOCKED: "blocked", REVIEW_READY: "review", COMPLETED: "done", FAILED: "failed" };
  function bucketOf(raw) {
    var b = str(raw && raw.status_bucket).replace(/^SESSION_STATUS_BUCKET_/, "").toUpperCase();
    if (own(BUCKET_MAP, b)) return BUCKET_MAP[b];
    var s = str(raw && raw.session_status).replace(/^SESSION_STATUS_/, "").toUpperCase();
    if (s === "RUNNING") return "working";
    if (s === "ARCHIVED") return "done";
    return "review";
  }

  var ORIGINS = {
    desktop_app: "Desktop",
    claude_code_cli: "CLI",
    web: "Web",
    web_claude_ai: "Web",
    ios: "iOS",
    android: "Android",
    mobile_app: "Celular",
    slack: "Slack",
    claude_in_slack: "Slack",
    api: "API",
    force_run_trigger: "Tarefa agendada",
  };
  function originLabel(o) {
    o = str(o);
    if (own(ORIGINS, o)) return ORIGINS[o];
    return o ? o.replace(/_/g, " ") : "origem desconhecida";
  }
  var ENV_LABELS = { anthropic_cloud: "nuvem", bridge: "sua máquina" };
  function envLabel(e) {
    e = str(e);
    return own(ENV_LABELS, e) ? ENV_LABELS[e] : e ? e.replace(/_/g, " ") : "";
  }

  function normalizeSession(raw) {
    if (!raw || typeof raw !== "object") return null;
    var id = str(raw.id);
    if (!isSessionId(id)) return null;
    var pts = raw.post_turn_summary && typeof raw.post_turn_summary === "object" ? raw.post_turn_summary : {};
    var status = str(raw.session_status).replace(/^SESSION_STATUS_/, "").toLowerCase();
    var machine = "";
    (Array.isArray(raw.tags) ? raw.tags : []).forEach(function (t) {
      var m = /^machine-id:([A-Za-z0-9-]+)/.exec(str(t));
      if (m && !machine) machine = m[1].slice(0, 4);
    });
    var running = status === "running";
    var task = str(raw.task_summary).trim();
    var recent = str(pts.recent_action).trim();
    var created = ms(raw.created_at);
    return {
      id: id,
      title: str(raw.title).trim() || "(sem título)",
      /* Arquivada conta sempre como concluída, qualquer que tenha sido o último estado: assim nenhuma some do deck padrão. */
      bucket: status === "archived" ? "done" : bucketOf(raw),
      status: status,
      archived: status === "archived",
      running: running,
      origin: str(raw.origin),
      originLabel: originLabel(raw.origin),
      env: str(raw.environment_kind),
      envLabel: envLabel(raw.environment_kind),
      createdAt: created,
      updatedAt: ms(raw.updated_at) || created,
      summary: running ? task || recent : recent || task,
      needsAction: str(pts.needs_action).trim(),
      unread: raw.unread === true,
      disconnected: str(raw.connection_status) === "disconnected",
      machine: machine,
    };
  }

  function parseSnapshot(data) {
    var out = { syncedAt: 0, total: 0, sessions: [] };
    if (!data || typeof data !== "object") return out;
    out.syncedAt = ms(data.synced_at);
    var seen = Object.create(null);
    (Array.isArray(data.sessions) ? data.sessions : []).forEach(function (r) {
      var s = normalizeSession(r);
      if (s && !seen[s.id]) {
        seen[s.id] = true;
        out.sessions.push(s);
      }
    });
    out.total = typeof data.total === "number" && data.total >= out.sessions.length ? data.total : out.sessions.length;
    return out;
  }

  /* Pede você: travada, com erro, ou parada com uma pergunta em aberto. Arquivada nunca pede,
     e a pergunta do turno anterior não vale enquanto a thread está trabalhando. */
  function needsYou(s) {
    if (s.archived) return false;
    if (s.bucket === "blocked" || s.bucket === "failed") return true;
    return !!s.needsAction && !s.running && s.bucket !== "working";
  }

  function counts(sessions) {
    var c = { total: sessions.length, needs: 0, working: 0, review: 0, done: 0, failed: 0 };
    sessions.forEach(function (s) {
      if (needsYou(s)) c.needs++;
      if (s.bucket === "working") c.working++;
      else if (s.bucket === "review") c.review++;
      else if (s.bucket === "done") c.done++;
      else if (s.bucket === "failed") c.failed++;
    });
    return c;
  }

  function initials(title) {
    var words = fold(title)
      .replace(/[^a-z0-9 ]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!words.length) return "··";
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return (words[0][0] + words[1][0]).toUpperCase();
  }

  function matchesQuery(s, q) {
    var terms = fold(q).split(/\s+/).filter(Boolean);
    if (!terms.length) return true;
    var hay = fold([s.title, s.summary, s.needsAction, s.id, s.originLabel, s.envLabel, s.machine].join(" "));
    return terms.every(function (t) {
      return hay.indexOf(t) !== -1;
    });
  }

  /* ---------- colunas ---------- */

  var BUCKET_META = {
    blocked: { title: "Travadas", icon: "inbox", emptyTitle: "Nenhuma travada", emptyText: "Threads paradas esperando uma decisão sua aparecem aqui." },
    working: { title: "Trabalhando", icon: "pulse", emptyTitle: "Nada rodando agora", emptyText: "Quando uma thread estiver no meio de um turno, ela aparece aqui." },
    review: { title: "Prontas para revisar", icon: "check", emptyTitle: "Nada para revisar", emptyText: "Threads que terminaram o turno e esperam você olhar aparecem aqui." },
    done: { title: "Concluídas", icon: "archive", emptyTitle: "Nenhuma concluída", emptyText: "Threads encerradas ou arquivadas aparecem aqui." },
    failed: { title: "Com erro", icon: "alert", emptyTitle: "Nenhum erro", emptyText: "Threads cujo último turno falhou aparecem aqui." },
  };

  function columnKey(col) {
    return col.type + (col.arg ? ":" + col.arg : "");
  }

  function validColumn(col) {
    if (!col || typeof col !== "object") return false;
    switch (col.type) {
      case "needs":
      case "pinned":
      case "all":
        return true;
      case "bucket":
        return BUCKETS.indexOf(col.arg) !== -1;
      case "env":
        return ENVS.indexOf(col.arg) !== -1;
      case "search":
        return typeof col.arg === "string" && col.arg.trim().length > 0 && col.arg.length <= 80;
      default:
        return false;
    }
  }

  function columnMeta(col) {
    switch (col.type) {
      case "needs":
        return { eyebrow: "Caixa de entrada", title: "Pedem você", icon: "inbox", emptyTitle: "Ninguém esperando você", emptyText: "Quando uma thread fizer uma pergunta ou travar, ela aparece aqui." };
      case "pinned":
        return { eyebrow: "Manual", title: "Fixadas", icon: "pin", emptyTitle: "Nada fixado", emptyText: "Arraste um cartão para cá, ou use o alfinete do cartão." };
      case "all":
        return { eyebrow: "Tudo", title: "Todas as threads", icon: "columns", emptyTitle: "Nenhuma thread", emptyText: "O snapshot ainda não tem threads." };
      case "env":
        return col.arg === "bridge"
          ? { eyebrow: "Onde roda", title: "Nas suas máquinas", icon: "laptop", emptyTitle: "Nenhuma thread local", emptyText: "Threads do CLI com Remote Control aparecem aqui." }
          : { eyebrow: "Onde roda", title: "Na nuvem", icon: "cloud", emptyTitle: "Nenhuma thread na nuvem", emptyText: "Threads que rodam em contêiner na nuvem aparecem aqui." };
      case "search":
        return { eyebrow: "Busca", title: "“" + col.arg + "”", icon: "search", emptyTitle: "Nada encontrado", emptyText: "Nenhuma thread do snapshot combina com essa busca." };
      case "bucket":
      default:
        var m = BUCKET_META[col.arg] || BUCKET_META.review;
        return { eyebrow: "Status", title: m.title, icon: m.icon, emptyTitle: m.emptyTitle, emptyText: m.emptyText };
    }
  }

  function matchColumn(col, s, pins) {
    switch (col.type) {
      case "needs":
        return needsYou(s);
      case "bucket":
        return s.bucket === col.arg;
      case "pinned":
        return pins.indexOf(s.id) !== -1;
      case "env":
        return s.env === col.arg;
      case "search":
        return matchesQuery(s, col.arg);
      case "all":
        return true;
      default:
        return false;
    }
  }

  function columnSessions(col, sessions, layout, query) {
    var pins = (layout && layout.pins) || [];
    var list = sessions.filter(function (s) {
      return matchColumn(col, s, pins) && matchesQuery(s, query || "");
    });
    if (col.type === "pinned") {
      list.sort(function (a, b) {
        return pins.indexOf(a.id) - pins.indexOf(b.id);
      });
    } else {
      list.sort(function (a, b) {
        if (col.type === "needs") {
          var ab = a.bucket === "blocked" ? 0 : 1;
          var bb = b.bucket === "blocked" ? 0 : 1;
          if (ab !== bb) return ab - bb;
        }
        return b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1);
      });
    }
    return list;
  }

  /* ---------- layout (imutável) ---------- */

  function defaultLayout() {
    return {
      v: 1,
      columns: [
        { id: "needs", type: "needs" },
        { id: "working", type: "bucket", arg: "working" },
        { id: "review", type: "bucket", arg: "review" },
        { id: "pinned", type: "pinned" },
        { id: "done", type: "bucket", arg: "done" },
      ],
      pins: [],
      snippets: DEFAULT_SNIPPETS.slice(),
    };
  }

  function sanitizeLayout(obj) {
    var base = defaultLayout();
    if (!obj || typeof obj !== "object") return base;
    var out = { v: 1, columns: [], pins: [], snippets: [] };
    var ids = Object.create(null);
    var keys = Object.create(null);
    (Array.isArray(obj.columns) ? obj.columns : []).forEach(function (c) {
      if (out.columns.length >= MAX_COLUMNS || !validColumn(c)) return;
      var col = { id: str(c.id), type: c.type };
      if (c.arg !== undefined && c.type !== "needs" && c.type !== "pinned" && c.type !== "all") col.arg = c.type === "search" ? c.arg.trim() : c.arg;
      var key = columnKey(col);
      if (!/^[a-z0-9-]{1,48}$/.test(col.id) || ids[col.id] || keys[key]) return;
      ids[col.id] = keys[key] = true;
      out.columns.push(col);
    });
    if (!Array.isArray(obj.columns)) out.columns = base.columns;
    var seenPins = Object.create(null);
    (Array.isArray(obj.pins) ? obj.pins : []).forEach(function (p) {
      if (out.pins.length < MAX_PINS && isSessionId(p) && !seenPins[p]) {
        seenPins[p] = true;
        out.pins.push(p);
      }
    });
    if (Array.isArray(obj.snippets)) {
      var seenSn = Object.create(null);
      obj.snippets.forEach(function (t) {
        t = str(t).trim();
        if (t && t.length <= MAX_SNIPPET_LEN && !seenSn[t] && out.snippets.length < MAX_SNIPPETS) {
          seenSn[t] = true;
          out.snippets.push(t);
        }
      });
    } else {
      out.snippets = base.snippets;
    }
    return out;
  }

  function slug(s) {
    return (
      fold(s)
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || "col"
    );
  }

  function addColumn(layout, spec) {
    var col = { type: spec && spec.type };
    if (spec && spec.arg !== undefined) col.arg = typeof spec.arg === "string" ? spec.arg.trim() : spec.arg;
    if (!validColumn(col) || layout.columns.length >= MAX_COLUMNS) return layout;
    var key = columnKey(col);
    if (
      layout.columns.some(function (c) {
        return columnKey(c) === key;
      })
    )
      return layout;
    var base = slug(key);
    var id = base;
    var n = 2;
    var taken = function (x) {
      return layout.columns.some(function (c) {
        return c.id === x;
      });
    };
    while (taken(id)) id = base + "-" + n++;
    /* Mesma ordem de chaves de sanitizeLayout: o arranjo na tela e a cópia salva dele têm de ser iguais como texto. */
    var made = { id: id, type: col.type };
    if (col.arg !== undefined) made.arg = col.arg;
    var next = clone(layout);
    next.columns.push(made);
    return next;
  }

  function removeColumn(layout, id) {
    var next = clone(layout);
    next.columns = next.columns.filter(function (c) {
      return c.id !== id;
    });
    return next.columns.length === layout.columns.length ? layout : next;
  }

  /* Move a coluna `id` para antes de `beforeId`; beforeId nulo = fim. */
  function moveColumnBefore(layout, id, beforeId) {
    if (id === beforeId) return layout;
    var from = -1;
    layout.columns.forEach(function (c, i) {
      if (c.id === id) from = i;
    });
    if (from === -1) return layout;
    var next = clone(layout);
    var col = next.columns.splice(from, 1)[0];
    var to = next.columns.length;
    if (beforeId != null) {
      next.columns.forEach(function (c, i) {
        if (c.id === beforeId) to = i;
      });
    }
    next.columns.splice(to, 0, col);
    var same = next.columns.every(function (c, i) {
      return c.id === layout.columns[i].id;
    });
    return same ? layout : next;
  }

  function moveColumnBy(layout, id, delta) {
    var from = -1;
    layout.columns.forEach(function (c, i) {
      if (c.id === id) from = i;
    });
    if (from === -1) return layout;
    var to = Math.max(0, Math.min(layout.columns.length - 1, from + delta));
    if (to === from) return layout;
    var next = clone(layout);
    var col = next.columns.splice(from, 1)[0];
    next.columns.splice(to, 0, col);
    return next;
  }

  /* Fixa `sid` (ou reposiciona) antes de `beforeSid`; nulo = fim. */
  function pin(layout, sid, beforeSid) {
    if (!isSessionId(sid) || sid === beforeSid) return layout;
    var next = clone(layout);
    next.pins = next.pins.filter(function (p) {
      return p !== sid;
    });
    if (next.pins.length >= MAX_PINS) return layout;
    var to = beforeSid != null ? next.pins.indexOf(beforeSid) : -1;
    if (to === -1) next.pins.push(sid);
    else next.pins.splice(to, 0, sid);
    return next.pins.join() === layout.pins.join() ? layout : next;
  }

  function unpin(layout, sid) {
    if (layout.pins.indexOf(sid) === -1) return layout;
    var next = clone(layout);
    next.pins = next.pins.filter(function (p) {
      return p !== sid;
    });
    return next;
  }

  function addSnippet(layout, text) {
    text = str(text).trim().replace(/\s+/g, " ");
    if (!text || text.length > MAX_SNIPPET_LEN) return layout;
    if (layout.snippets.indexOf(text) !== -1 || layout.snippets.length >= MAX_SNIPPETS) return layout;
    var next = clone(layout);
    next.snippets.push(text);
    return next;
  }

  function removeSnippet(layout, text) {
    if (layout.snippets.indexOf(text) === -1) return layout;
    var next = clone(layout);
    next.snippets = next.snippets.filter(function (t) {
      return t !== text;
    });
    return next;
  }

  function availableColumns(layout) {
    var all = [
      { type: "needs" },
      { type: "bucket", arg: "working" },
      { type: "bucket", arg: "review" },
      { type: "pinned" },
      { type: "bucket", arg: "done" },
      { type: "bucket", arg: "failed" },
      { type: "env", arg: "anthropic_cloud" },
      { type: "env", arg: "bridge" },
      { type: "all" },
    ];
    var have = Object.create(null);
    layout.columns.forEach(function (c) {
      have[columnKey(c)] = true;
    });
    return all.filter(function (c) {
      return !have[columnKey(c)];
    });
  }

  /* ---------- tempo ---------- */

  function dayStart(t) {
    var x = new Date(t);
    return new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  }
  function relTime(now, then) {
    if (!then) return "sem data";
    var d = Math.max(0, now - then);
    if (d < 45e3) return "agora";
    if (d < 3600e3) return "há " + Math.min(59, Math.max(1, Math.round(d / 60e3))) + " min";
    if (d < 86400e3) return "há " + Math.max(1, Math.floor(d / 3600e3)) + " h";
    /* De um dia em diante vale o calendário local: "ontem" é o dia anterior, não "entre 24 e 48 horas". */
    var days = Math.round((dayStart(now) - dayStart(then)) / 86400e3);
    if (days <= 0) return "há " + Math.floor(d / 3600e3) + " h"; /* mesmo dia: só no dia de 25 h em que o relógio atrasa */
    if (days === 1) return "ontem";
    if (days < 7) return "há " + days + " d";
    var t = new Date(then);
    var out = pad2(t.getDate()) + "/" + pad2(t.getMonth() + 1);
    if (t.getFullYear() !== new Date(now).getFullYear()) out += "/" + String(t.getFullYear()).slice(2);
    return out;
  }

  function clock(t) {
    var d = new Date(t);
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function freshness(now, syncedAt) {
    if (!syncedAt) return { level: "none", label: "sem snapshot" };
    if (syncedAt - now > 5 * 60e3) return { level: "stale", label: "snapshot com horário no futuro", future: true };
    var age = Math.max(0, now - syncedAt);
    var level = age < 15 * 60e3 ? "fresh" : age < 3 * 3600e3 ? "aging" : "stale";
    return { level: level, label: "sincronizado " + relTime(now, syncedAt) };
  }

  /* ---------- envio ---------- */

  /* Próximo minuto cheio com folga mínima: o agendador trabalha por minuto. */
  function nextSlot(now, lead) {
    lead = typeof lead === "number" ? lead : SEND_LEAD_MS;
    return Math.ceil((now + lead) / 60000) * 60000;
  }
  function isoMinute(t) {
    return new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  function sendBlockReason(s) {
    if (!s) return "Essa thread não está mais no snapshot.";
    if (!isSessionId(s.id)) return "Identificador de thread inválido.";
    if (s.archived) return "Thread arquivada: abra no Claude para retomar.";
    return "";
  }

  function fail(code, message) {
    var e = new Error(message);
    e.code = code;
    return e;
  }

  /* Nome da tarefa agendada: uma linha, até 80 unidades, sem deixar meio par substituto no fim. */
  function taskName(title) {
    return ("Deck → " + str(title).replace(/\s+/g, " ").trim())
      .slice(0, 80)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trim();
  }

  function buildSendRequest(session, text, now) {
    var body = str(text).trim();
    if (!body) throw fail("empty", "Escreva a mensagem antes de enviar.");
    if (body.length > MAX_TEXT) throw fail("too_long", "A mensagem passou de " + MAX_TEXT + " caracteres.");
    var why = sendBlockReason(session);
    if (why) throw fail("blocked", why);
    var at = nextSlot(now);
    return {
      runAt: at,
      input: {
        name: taskName(session.title),
        prompt: body,
        initiation: "human_request",
        persistent_session_id: session.id,
        run_once_at: isoMinute(at),
      },
    };
  }

  /* ---------- conector ---------- */

  function payloadOf(result) {
    if (!result || typeof result !== "object") return {};
    var p = result.payload;
    if (p && typeof p === "object") return p;
    var texts = [];
    if (typeof p === "string") texts.push(p);
    (Array.isArray(result.content) ? result.content : []).forEach(function (b) {
      if (b && b.type === "text" && typeof b.text === "string") texts.push(b.text);
    });
    for (var i = 0; i < texts.length; i++) {
      try {
        var v = JSON.parse(texts[i]);
        if (v && typeof v === "object") return v;
      } catch (_) {
        /* texto livre */
      }
    }
    return texts.length ? { text: texts[0] } : {};
  }

  function triggerIdOf(payload) {
    if (!payload || typeof payload !== "object") return "";
    var cands = [payload.trigger && payload.trigger.id, payload.trigger_id, payload.id];
    for (var i = 0; i < cands.length; i++) if (/^trig_[A-Za-z0-9]+$/.test(str(cands[i]))) return cands[i];
    var m = /trig_[A-Za-z0-9]+/.exec(JSON.stringify(payload));
    return m ? m[0] : "";
  }

  function short(text, n) {
    text = str(text).replace(/\s+/g, " ").trim();
    return text.length > n ? text.slice(0, n - 1) + "…" : text;
  }

  /* Texto e natureza de cada falha do conector. `ambiguous`: a ação pode ter acontecido. */
  function errorInfo(e) {
    var code = e && typeof e.code === "string" ? e.code : "upstream_error";
    var msg = short(e && e.message, 220);
    var where = "claude.ai → Configurações → Conectores";
    switch (code) {
      case "empty":
      case "too_long":
      case "blocked":
        return { code: code, text: msg, ambiguous: false };
      case "needs_reauth":
        return { code: code, text: "O Claude Code Remote pediu login de novo. Reconecte em " + where + ".", ambiguous: false };
      case "server_not_connected":
      case "server_not_found":
      case "selection_required":
        return { code: code, text: "O conector Claude Code Remote não está disponível para esta página. Confira em " + where + ".", ambiguous: false };
      case "not_in_manifest":
      case "consent_required":
      case "not_granted":
        return { code: code, text: "Você não liberou o Claude Code Remote para esta página.", ambiguous: false };
      case "blocked_by_policy":
        return { code: code, text: "Esta ação não está disponível para páginas nesta conta.", ambiguous: false };
      case "approval_required":
        return { code: code, text: "Faltou sua aprovação. Tente de novo com o painel aberto no Claude e aprove o pedido.", ambiguous: false };
      case "tool_error":
        return { code: code, text: "O Claude Code Remote recusou" + (msg ? ": " + msg : "."), ambiguous: false };
      case "bad_request":
      case "transform_error":
      case "self_only":
        return { code: code, text: "Pedido inválido (erro do painel)" + (msg ? ": " + msg : "."), ambiguous: false };
      case "rate_limited":
        return { code: code, text: "Muitas chamadas seguidas. Espere alguns segundos e tente de novo.", ambiguous: false };
      case "capability_disabled":
      case "capability_removed":
        return { code: code, text: "Esta visualização não consegue chamar conectores.", ambiguous: false };
      case "held_export":
        return { code: code, text: msg || "Esta visualização não consegue chamar conectores.", ambiguous: false };
      case "cancelled":
        return { code: code, text: "Chamada cancelada. Pode ter funcionado: confira antes de repetir.", ambiguous: true };
      case "server_unavailable":
      case "response_too_large":
      case "upstream_error":
      default:
        return { code: code, text: "O Claude Code Remote não respondeu direito. Pode ter funcionado: confira antes de repetir.", ambiguous: true };
    }
  }

  /* ---------- exemplos (fictícios, só fora do Claude) ---------- */

  function exampleSnapshot(now) {
    var min = 60e3;
    var hour = 3600e3;
    var iso = function (t) {
      return new Date(t).toISOString();
    };
    var row = function (n, title, bucket, status, origin, env, ageMs, extra) {
      var r = {
        id: "session_exemplo" + pad2(n) + "aaaaaa",
        title: title,
        session_status: "SESSION_STATUS_" + status,
        status_bucket: "SESSION_STATUS_BUCKET_" + bucket,
        origin: origin,
        environment_kind: env,
        created_at: iso(now - ageMs - 2 * hour),
        updated_at: iso(now - ageMs),
      };
      Object.keys(extra || {}).forEach(function (k) {
        r[k] = extra[k];
      });
      return r;
    };
    return {
      synced_at: iso(now - 4 * min),
      total: 9,
      sessions: [
        row(1, "Migrar fila de e-mails para worker", "BLOCKED", "IDLE", "claude_code_cli", "bridge", 12 * min, {
          tags: ["machine-id:7c1e0000"],
          post_turn_summary: { needs_action: "Posso apagar a tabela antiga depois da migração, ou prefere manter por 30 dias?" },
        }),
        row(2, "Relatório de cobertura dos testes", "BLOCKED", "IDLE", "desktop_app", "anthropic_cloud", 50 * min, {
          unread: true,
          post_turn_summary: { needs_action: "Quer o relatório em HTML ou só o resumo no chat?" },
        }),
        row(3, "Refatorar cálculo de frete", "WORKING", "RUNNING", "desktop_app", "anthropic_cloud", 1 * min, {
          task_summary: "18 de 42 testes ajustados; agora no módulo de regiões",
        }),
        row(4, "Atualizar dependências do painel", "WORKING", "RUNNING", "claude_code_cli", "bridge", 3 * min, {
          tags: ["machine-id:7c1e0000"],
          task_summary: "rodando o build depois de subir o bundler",
        }),
        row(5, "Corrigir fuso horário na agenda", "REVIEW_READY", "IDLE", "claude_code_cli", "bridge", 2 * hour, {
          tags: ["machine-id:a94b0000"],
          unread: true,
          post_turn_summary: { recent_action: "PR aberto com a correção e 6 testes novos; CI verde." },
        }),
        row(6, "Esboço da página de preços", "REVIEW_READY", "IDLE", "web", "anthropic_cloud", 5 * hour, {
          post_turn_summary: { recent_action: "Três variações prontas; a segunda usa a tabela comparativa." },
        }),
        row(7, "Investigar lentidão no login", "COMPLETED", "ARCHIVED", "claude_code_cli", "bridge", 26 * hour, {
          post_turn_summary: { recent_action: "Causa: consulta sem índice. Índice criado e tempo caiu de 2,1 s para 90 ms." },
        }),
        row(8, "Script de backup noturno", "COMPLETED", "ARCHIVED", "desktop_app", "anthropic_cloud", 3 * 24 * hour, {
          post_turn_summary: { recent_action: "Backup agendado para 03:00 com retenção de 14 dias." },
        }),
        row(9, "Importar planilha de clientes", "FAILED", "IDLE", "desktop_app", "anthropic_cloud", 7 * hour, {
          post_turn_summary: { recent_action: "O turno parou: a planilha tem 3 colunas sem cabeçalho." },
        }),
      ],
    };
  }

  return {
    SERVER: SERVER,
    MAX_COLUMNS: MAX_COLUMNS,
    MAX_TEXT: MAX_TEXT,
    MAX_SNIPPET_LEN: MAX_SNIPPET_LEN,
    MAX_SNIPPETS: MAX_SNIPPETS,
    MAX_PINS: MAX_PINS,
    DEFAULT_SNIPPETS: DEFAULT_SNIPPETS,
    fold: fold,
    isSessionId: isSessionId,
    sessionUrl: sessionUrl,
    bucketOf: bucketOf,
    normalizeSession: normalizeSession,
    parseSnapshot: parseSnapshot,
    needsYou: needsYou,
    counts: counts,
    initials: initials,
    matchesQuery: matchesQuery,
    columnKey: columnKey,
    validColumn: validColumn,
    columnMeta: columnMeta,
    matchColumn: matchColumn,
    columnSessions: columnSessions,
    defaultLayout: defaultLayout,
    sanitizeLayout: sanitizeLayout,
    addColumn: addColumn,
    removeColumn: removeColumn,
    moveColumnBefore: moveColumnBefore,
    moveColumnBy: moveColumnBy,
    pin: pin,
    unpin: unpin,
    addSnippet: addSnippet,
    removeSnippet: removeSnippet,
    availableColumns: availableColumns,
    relTime: relTime,
    clock: clock,
    freshness: freshness,
    nextSlot: nextSlot,
    isoMinute: isoMinute,
    sendBlockReason: sendBlockReason,
    buildSendRequest: buildSendRequest,
    payloadOf: payloadOf,
    triggerIdOf: triggerIdOf,
    errorInfo: errorInfo,
    exampleSnapshot: exampleSnapshot,
  };
});
