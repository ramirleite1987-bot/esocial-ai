/* Testes unitários da lógica do Deck de threads. Rodar: npm test   (ou node --test tests/deck-core.test.js) */
process.env.TZ = "UTC";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const C = require("../deck-core.js");

/* Este arquivo roda em UTC. Para a lógica que depende do fuso de quem vê, a função é avaliada num processo em outro fuso. */
const inZone = (tz, body) =>
  JSON.parse(
    execFileSync(process.execPath, ["-e", "const C = require(" + JSON.stringify(require.resolve("../deck-core.js")) + "); const T = Date.parse; console.log(JSON.stringify((" + body + ")()))"], {
      env: { ...process.env, TZ: tz },
      encoding: "utf8",
    }),
  );

const NOW = Date.parse("2026-12-17T03:00:00Z");
const raw = (over = {}) => ({
  id: "session_01ABCdef123",
  title: "Corrigir login",
  session_status: "SESSION_STATUS_IDLE",
  status_bucket: "SESSION_STATUS_BUCKET_REVIEW_READY",
  origin: "claude_code_cli",
  environment_kind: "bridge",
  created_at: "2026-12-16T10:00:00Z",
  updated_at: "2026-12-17T02:00:00Z",
  ...over,
});
const S = (over) => C.normalizeSession(raw(over));

test("normalizeSession lê os campos de list_sessions", () => {
  const s = S({
    tags: ["machine-id:abcd0000-0000", "x"],
    unread: true,
    post_turn_summary: { needs_action: " Rodar os testes? ", recent_action: "PR aberto" },
    task_summary: "em andamento",
  });
  assert.equal(s.id, "session_01ABCdef123");
  assert.equal(s.bucket, "review");
  assert.equal(s.status, "idle");
  assert.equal(s.archived, false);
  assert.equal(s.originLabel, "CLI");
  assert.equal(s.envLabel, "sua máquina");
  assert.equal(s.machine, "abcd");
  assert.equal(s.unread, true);
  assert.equal(s.needsAction, "Rodar os testes?");
  assert.equal(s.summary, "PR aberto", "parada: a última ação vem antes do resumo da tarefa");
  assert.equal(s.updatedAt, Date.parse("2026-12-17T02:00:00Z"));
});

test("normalizeSession: rodando mostra o resumo da tarefa", () => {
  const s = S({ session_status: "SESSION_STATUS_RUNNING", status_bucket: "SESSION_STATUS_BUCKET_WORKING", task_summary: "363 testes", post_turn_summary: { recent_action: "antigo" } });
  assert.equal(s.bucket, "working");
  assert.equal(s.running, true);
  assert.equal(s.summary, "363 testes");
});

test("normalizeSession recusa linhas sem id válido e tolera lixo", () => {
  assert.equal(C.normalizeSession(null), null);
  assert.equal(C.normalizeSession("x"), null);
  assert.equal(C.normalizeSession({ id: "abc" }), null);
  assert.equal(C.normalizeSession({ id: "session_<script>" }), null);
  const s = C.normalizeSession({ id: "session_abcdef", title: 42, tags: "nope", post_turn_summary: "nope", updated_at: "ontem" });
  assert.equal(s.title, "(sem título)");
  assert.equal(s.updatedAt, 0);
  assert.equal(s.needsAction, "");
});

test("bucketOf cai no status quando o bucket é desconhecido", () => {
  assert.equal(C.bucketOf({ status_bucket: "SESSION_STATUS_BUCKET_BLOCKED" }), "blocked");
  assert.equal(C.bucketOf({ status_bucket: "SESSION_STATUS_BUCKET_COMPLETED" }), "done");
  assert.equal(C.bucketOf({ status_bucket: "SESSION_STATUS_BUCKET_FAILED" }), "failed");
  assert.equal(C.bucketOf({ status_bucket: "NOVO", session_status: "SESSION_STATUS_RUNNING" }), "working");
  assert.equal(C.bucketOf({ session_status: "SESSION_STATUS_ARCHIVED" }), "done");
  assert.equal(C.bucketOf({}), "review");
});

test("parseSnapshot normaliza, remove duplicadas e conta", () => {
  const p = C.parseSnapshot({ synced_at: "2026-12-17T02:55:00Z", total: 80, sessions: [raw(), raw(), { id: "ruim" }, raw({ id: "session_outra01" })] });
  assert.equal(p.sessions.length, 2);
  assert.equal(p.total, 80);
  assert.equal(p.syncedAt, Date.parse("2026-12-17T02:55:00Z"));
  assert.deepEqual(C.parseSnapshot(undefined), { syncedAt: 0, total: 0, sessions: [] });
  assert.equal(C.parseSnapshot({ sessions: [raw()], total: 0 }).total, 1, "total menor que a lista é corrigido");
});

test("needsYou e counts", () => {
  const blocked = S({ status_bucket: "SESSION_STATUS_BUCKET_BLOCKED" });
  const asked = S({ id: "session_asked01", post_turn_summary: { needs_action: "?" } });
  const archivedAsked = S({ id: "session_arch001", session_status: "SESSION_STATUS_ARCHIVED", status_bucket: "SESSION_STATUS_BUCKET_COMPLETED", post_turn_summary: { needs_action: "?" } });
  assert.equal(C.needsYou(blocked), true);
  assert.equal(C.needsYou(asked), true);
  assert.equal(C.needsYou(archivedAsked), false, "arquivada não entra na caixa de entrada");
  assert.deepEqual(C.counts([blocked, asked, archivedAsked]), { total: 3, needs: 2, working: 0, review: 1, done: 1, failed: 0 });
});

test("initials", () => {
  assert.equal(C.initials("Revisar contrato antigo"), "RC");
  assert.equal(C.initials("alfa-beta-gama"), "AB");
  assert.equal(C.initials("Órbita"), "OR");
  assert.equal(C.initials("  "), "··");
  assert.equal(C.initials("(sem título)"), "ST");
});

test("matchesQuery ignora acentos e caixa e exige todos os termos", () => {
  const s = S({ title: "Trocar a LÂMPADA da sala", post_turn_summary: { recent_action: "lint limpo" } });
  assert.equal(C.matchesQuery(s, "lampada"), true);
  assert.equal(C.matchesQuery(s, "LAMPADA lint"), true);
  assert.equal(C.matchesQuery(s, "lampada deploy"), false);
  assert.equal(C.matchesQuery(s, "  "), true);
  assert.equal(C.matchesQuery(s, "cli"), true, "busca também pela origem");
});

test("columnSessions filtra e ordena por coluna", () => {
  const a = S({ id: "session_aaaaaa", updated_at: "2026-12-17T01:00:00Z" });
  const b = S({ id: "session_bbbbbb", updated_at: "2026-12-17T02:30:00Z", post_turn_summary: { needs_action: "?" } });
  const c = S({ id: "session_cccccc", updated_at: "2026-12-16T00:00:00Z", status_bucket: "SESSION_STATUS_BUCKET_BLOCKED" });
  const d = S({ id: "session_dddddd", session_status: "SESSION_STATUS_RUNNING", status_bucket: "SESSION_STATUS_BUCKET_WORKING", environment_kind: "anthropic_cloud" });
  const all = [a, b, c, d];
  const layout = { ...C.defaultLayout(), pins: ["session_dddddd", "session_aaaaaa"] };
  const ids = (col, q) => C.columnSessions(col, all, layout, q).map((s) => s.id);
  assert.deepEqual(ids({ type: "needs" }), ["session_cccccc", "session_bbbbbb"], "travadas primeiro, mesmo mais antigas");
  assert.deepEqual(ids({ type: "bucket", arg: "review" }), ["session_bbbbbb", "session_aaaaaa"]);
  assert.deepEqual(ids({ type: "bucket", arg: "working" }), ["session_dddddd"]);
  assert.deepEqual(ids({ type: "pinned" }), ["session_dddddd", "session_aaaaaa"], "ordem manual dos alfinetes");
  assert.deepEqual(ids({ type: "env", arg: "anthropic_cloud" }), ["session_dddddd"]);
  assert.deepEqual(ids({ type: "all" }, "dddddd"), ["session_dddddd"]);
  assert.deepEqual(ids({ type: "search", arg: "aaaaaa" }), ["session_aaaaaa"]);
  assert.deepEqual(ids({ type: "inventada" }), []);
});

test("layout: sanitize descarta colunas inválidas, repetidas e ids ruins", () => {
  const l = C.sanitizeLayout({
    columns: [
      { id: "needs", type: "needs" },
      { id: "needs", type: "pinned" },
      { id: "outra", type: "needs" },
      { id: "x", type: "bucket", arg: "nada" },
      { id: "BAD ID", type: "all" },
      { id: "busca", type: "search", arg: "  órbita " },
    ],
    pins: ["session_aaaaaa", "session_aaaaaa", "<b>", 7],
    snippets: ["  oi  ", "oi", "", "x".repeat(400)],
  });
  assert.deepEqual(l.columns, [
    { id: "needs", type: "needs" },
    { id: "busca", type: "search", arg: "órbita" },
  ]);
  assert.deepEqual(l.pins, ["session_aaaaaa"]);
  assert.deepEqual(l.snippets, ["oi"]);
  assert.deepEqual(C.sanitizeLayout(null), C.defaultLayout());
  assert.deepEqual(C.sanitizeLayout({}).columns, C.defaultLayout().columns);
  assert.deepEqual(C.sanitizeLayout({ columns: [] }).columns, [], "quadro vazio é permitido");
});

test("layout: add/remove/move são imutáveis e sem duplicar", () => {
  const base = C.defaultLayout();
  const frozen = JSON.stringify(base);
  const added = C.addColumn(base, { type: "search", arg: "Órbita Lunar" });
  assert.equal(added.columns.length, 6);
  assert.equal(added.columns[5].id, "search-orbita-lunar");
  assert.equal(C.addColumn(added, { type: "search", arg: "Órbita Lunar" }), added, "mesma coluna não entra duas vezes");
  assert.equal(C.addColumn(base, { type: "bucket", arg: "x" }), base);
  assert.equal(C.addColumn(base, { type: "needs" }), base);

  const moved = C.moveColumnBefore(base, "done", "needs");
  assert.deepEqual(moved.columns.map((c) => c.id), ["done", "needs", "working", "review", "pinned"]);
  assert.deepEqual(C.moveColumnBefore(base, "needs", null).columns.map((c) => c.id), ["working", "review", "pinned", "done", "needs"]);
  assert.equal(C.moveColumnBefore(base, "needs", "working"), base, "soltar no mesmo lugar não muda nada");
  assert.equal(C.moveColumnBefore(base, "nao-existe", "needs"), base);
  assert.deepEqual(C.moveColumnBy(base, "needs", 1).columns.map((c) => c.id).slice(0, 2), ["working", "needs"]);
  assert.equal(C.moveColumnBy(base, "needs", -1), base);
  assert.equal(C.removeColumn(base, "nao-existe"), base);
  assert.equal(C.removeColumn(base, "pinned").columns.length, 4);
  assert.equal(JSON.stringify(base), frozen, "o layout original não foi alterado");

  let full = base;
  ["a", "b", "c", "d", "e", "f", "g", "h", "i"].forEach((q) => (full = C.addColumn(full, { type: "search", arg: q })));
  assert.equal(full.columns.length, C.MAX_COLUMNS, "respeita o limite de colunas");
});

test("layout: pin, reordenar e unpin", () => {
  let l = C.defaultLayout();
  l = C.pin(l, "session_aaaaaa");
  l = C.pin(l, "session_bbbbbb");
  l = C.pin(l, "session_cccccc", "session_aaaaaa");
  assert.deepEqual(l.pins, ["session_cccccc", "session_aaaaaa", "session_bbbbbb"]);
  assert.equal(C.pin(l, "session_bbbbbb"), l, "já está no fim");
  assert.deepEqual(C.pin(l, "session_bbbbbb", "session_cccccc").pins, ["session_bbbbbb", "session_cccccc", "session_aaaaaa"]);
  assert.equal(C.pin(l, "nope"), l);
  assert.deepEqual(C.unpin(l, "session_aaaaaa").pins, ["session_cccccc", "session_bbbbbb"]);
  assert.equal(C.unpin(l, "session_zzzzzz"), l);
});

test("layout: atalhos de texto e colunas disponíveis", () => {
  const l = C.defaultLayout();
  const withOne = C.addSnippet(l, "  Abra   o PR.  ");
  assert.equal(withOne.snippets.at(-1), "Abra o PR.");
  assert.equal(C.addSnippet(withOne, "Abra o PR."), withOne);
  assert.equal(C.addSnippet(l, ""), l);
  assert.equal(C.addSnippet(l, "x".repeat(C.MAX_SNIPPET_LEN + 1)), l);
  assert.equal(C.removeSnippet(withOne, "Abra o PR.").snippets.length, l.snippets.length);
  assert.deepEqual(
    C.availableColumns(l).map(C.columnKey),
    ["bucket:failed", "env:anthropic_cloud", "env:bridge", "all"],
  );
  for (const col of [...l.columns, ...C.availableColumns(l), { type: "search", arg: "x" }, { type: "bucket", arg: "blocked" }]) {
    const m = C.columnMeta(col);
    assert.ok(m.title && m.eyebrow && m.icon && m.emptyTitle && m.emptyText, "meta completa para " + C.columnKey(col));
  }
});

test("relTime em português", () => {
  const ago = (d) => C.relTime(NOW, NOW - d);
  assert.equal(ago(10e3), "agora");
  assert.equal(ago(-5e3), "agora", "relógio adiantado não vira negativo");
  assert.equal(ago(50e3), "há 1 min");
  assert.equal(ago(20 * 60e3), "há 20 min");
  assert.equal(ago(90 * 60e3), "há 1 h");
  assert.equal(ago(23 * 3600e3), "há 23 h");
  assert.equal(ago(25 * 3600e3), "ontem");
  assert.equal(ago(30 * 3600e3), "há 2 d", "30 h antes das 03:00 já é anteontem no calendário");
  assert.equal(ago(3 * 86400e3), "há 3 d");
  assert.equal(ago(6 * 86400e3), "há 6 d");
  assert.equal(ago(7 * 86400e3), "10/12", "de uma semana em diante mostra a data");
  assert.equal(C.relTime(Date.parse("2026-12-17T23:30:00Z"), Date.parse("2026-12-16T00:10:00Z")), "ontem", "47 h depois, mas no dia anterior do calendário");
  assert.equal(C.relTime(NOW, Date.parse("2026-11-09T12:00:00Z")), "09/11");
  assert.equal(C.relTime(NOW, Date.parse("2025-11-09T12:00:00Z")), "09/11/25");
  assert.equal(C.relTime(NOW, 0), "sem data");
  assert.equal(C.clock(Date.parse("2026-12-17T03:07:00Z")), "03:07");
});

test("freshness classifica a idade do snapshot", () => {
  assert.deepEqual(C.freshness(NOW, 0), { level: "none", label: "sem snapshot" });
  assert.equal(C.freshness(NOW, NOW - 5 * 60e3).level, "fresh");
  assert.equal(C.freshness(NOW, NOW - 60 * 60e3).level, "aging");
  assert.equal(C.freshness(NOW, NOW - 5 * 3600e3).level, "stale");
  assert.equal(C.freshness(NOW, NOW - 5 * 60e3).label, "sincronizado há 5 min");
});

test("nextSlot: minuto cheio, sempre com folga de pelo menos 45 s", () => {
  const base = Date.parse("2026-12-17T03:09:00Z");
  assert.equal(C.isoMinute(C.nextSlot(base)), "2026-12-17T03:10:00Z");
  assert.equal(C.isoMinute(C.nextSlot(base + 14e3)), "2026-12-17T03:10:00Z");
  assert.equal(C.isoMinute(C.nextSlot(base + 16e3)), "2026-12-17T03:11:00Z");
  assert.equal(C.isoMinute(C.nextSlot(base + 59e3)), "2026-12-17T03:11:00Z");
  for (let i = 0; i < 180; i += 7) {
    const now = base + i * 1000;
    const slot = C.nextSlot(now);
    assert.equal(slot % 60000, 0);
    assert.ok(slot - now >= 45000 && slot - now < 105000, "folga fora da faixa em +" + i + "s");
  }
});

test("buildSendRequest monta a tarefa agendada única", () => {
  const s = S({ title: "T".repeat(120) });
  const r = C.buildSendRequest(s, "  rode os testes  ", Date.parse("2026-12-17T03:09:10Z"));
  assert.deepEqual(Object.keys(r.input).sort(), ["initiation", "name", "persistent_session_id", "prompt", "run_once_at"]);
  assert.equal(r.input.prompt, "rode os testes");
  assert.equal(r.input.persistent_session_id, "session_01ABCdef123");
  assert.equal(r.input.initiation, "human_request");
  assert.equal(r.input.run_once_at, "2026-12-17T03:10:00Z");
  assert.equal(r.runAt, Date.parse("2026-12-17T03:10:00Z"));
  assert.equal(r.input.name.length, 80);
  assert.ok(r.input.name.startsWith("Deck → "));
});

test("buildSendRequest recusa vazio, longo demais e thread arquivada", () => {
  const code = (fn) => {
    try {
      fn();
    } catch (e) {
      return e.code;
    }
    return "sem erro";
  };
  assert.equal(code(() => C.buildSendRequest(S(), "   ", NOW)), "empty");
  assert.equal(code(() => C.buildSendRequest(S(), "x".repeat(C.MAX_TEXT + 1), NOW)), "too_long");
  assert.equal(code(() => C.buildSendRequest(S({ session_status: "SESSION_STATUS_ARCHIVED" }), "oi", NOW)), "blocked");
  assert.equal(code(() => C.buildSendRequest(null, "oi", NOW)), "blocked");
  assert.equal(C.sendBlockReason(S()), "");
  assert.match(C.sendBlockReason(S({ session_status: "SESSION_STATUS_ARCHIVED" })), /arquivada/i);
});

test("payloadOf aceita objeto, texto JSON e blocos de conteúdo", () => {
  assert.deepEqual(C.payloadOf({ payload: { a: 1 } }), { a: 1 });
  assert.deepEqual(C.payloadOf({ payload: '{"a":2}' }), { a: 2 });
  assert.deepEqual(C.payloadOf({ content: [{ type: "text", text: "oi" }, { type: "text", text: '{"a":3}' }] }), { a: 3 });
  assert.deepEqual(C.payloadOf({ payload: "criado" }), { text: "criado" });
  assert.deepEqual(C.payloadOf(null), {});
  assert.deepEqual(C.payloadOf({ content: [{ type: "image", data: "x" }] }), {});
});

test("triggerIdOf acha o id em vários formatos", () => {
  assert.equal(C.triggerIdOf({ trigger: { id: "trig_01ABC" } }), "trig_01ABC");
  assert.equal(C.triggerIdOf({ id: "trig_9" }), "trig_9");
  assert.equal(C.triggerIdOf({ text: "Created trig_77xy ok" }), "trig_77xy");
  assert.equal(C.triggerIdOf({ id: "outra coisa" }), "");
  assert.equal(C.triggerIdOf(null), "");
});

test("errorInfo: cada código tem texto próprio e marca resultado incerto", () => {
  const codes = ["needs_reauth", "server_not_connected", "selection_required", "server_not_found", "server_unavailable", "not_in_manifest", "blocked_by_policy", "self_only", "approval_required", "tool_error", "bad_request", "cancelled", "response_too_large", "rate_limited", "upstream_error", "not_granted", "capability_disabled", "capability_removed", "transform_error", "consent_required", "user_changed", "held_export"];
  for (const code of codes) {
    const info = C.errorInfo({ code, message: "detalhe vindo do conector" });
    assert.equal(info.code, code);
    assert.ok(info.text.length > 10, code);
  }
  assert.equal(C.errorInfo({ code: "server_unavailable" }).ambiguous, true);
  assert.equal(C.errorInfo({ code: "upstream_error" }).ambiguous, true);
  assert.equal(C.errorInfo({ code: "codigo_do_futuro" }).ambiguous, true, "código desconhecido é tratado como upstream_error");
  assert.equal(C.errorInfo(undefined).ambiguous, true);
  assert.equal(C.errorInfo({ code: "tool_error", message: "run_once_at must be in the future" }).ambiguous, false);
  assert.match(C.errorInfo({ code: "tool_error", message: "run_once_at must be in the future" }).text, /must be in the future/);
  assert.match(C.errorInfo({ code: "needs_reauth" }).text, /Conectores/);
  assert.ok(C.errorInfo({ code: "tool_error", message: "x".repeat(900) }).text.length < 300);
  assert.equal(C.errorInfo({ code: "held_export", message: "Frase pronta para o leitor." }).text, "Frase pronta para o leitor.", "held_export mostra a mensagem como veio");
  assert.match(C.errorInfo({ code: "held_export", message: "" }).text, /conectores/);
  assert.equal(C.errorInfo(Object.assign(new Error("Escreva a mensagem antes de enviar."), { code: "empty" })).text, "Escreva a mensagem antes de enviar.");
});

test("exampleSnapshot é válido, fictício e cobre todos os estados", () => {
  const p = C.parseSnapshot(C.exampleSnapshot(NOW));
  assert.equal(p.sessions.length, 9);
  const c = C.counts(p.sessions);
  assert.ok(c.needs >= 2 && c.working >= 2 && c.review >= 2 && c.done >= 2 && c.failed >= 1);
  assert.ok(p.sessions.every((s) => /^session_exemplo/.test(s.id)));
  assert.ok(p.syncedAt < NOW);
});

test("sessionUrl só gera link para id válido", () => {
  assert.equal(C.sessionUrl("session_exemplo01abc"), "https://claude.ai/code/session_exemplo01abc");
  assert.equal(C.sessionUrl("javascript:alert(1)"), null);
  assert.equal(C.sessionUrl("session_../x"), null);
});

test("origens reais das sessões ganham rótulo legível", () => {
  const label = (origin) => C.normalizeSession({ id: "session_01ABCdef123", title: "t", origin }).originLabel;
  assert.equal(label("desktop_app"), "Desktop");
  assert.equal(label("claude_code_cli"), "CLI");
  assert.equal(label("ios"), "iOS");
  assert.equal(label("claude_in_slack"), "Slack");
  assert.equal(label("web_claude_ai"), "Web");
  assert.equal(label("algo_novo"), "algo novo");
  assert.equal(label(undefined), "origem desconhecida");
});

test("needsYou: erro e travada pedem você; rodando e arquivada não", () => {
  const failed = S({ status_bucket: "SESSION_STATUS_BUCKET_FAILED" });
  const runningAsked = S({ session_status: "SESSION_STATUS_RUNNING", status_bucket: "SESSION_STATUS_BUCKET_WORKING", post_turn_summary: { needs_action: "pergunta do turno anterior" } });
  const archivedBlocked = S({ session_status: "SESSION_STATUS_ARCHIVED", status_bucket: "SESSION_STATUS_BUCKET_BLOCKED" });
  const idleAsked = S({ post_turn_summary: { needs_action: "Posso seguir?" } });
  assert.equal(C.needsYou(failed), true, "turno com erro precisa de você");
  assert.equal(C.needsYou(runningAsked), false, "pergunta antiga não vale com a thread trabalhando");
  assert.equal(C.needsYou(archivedBlocked), false, "arquivada não recebe mensagem, então não pede");
  assert.equal(C.needsYou(idleAsked), true);
  /* As duas metades da regra "trabalhando não pede", uma de cada vez. */
  assert.equal(C.needsYou({ needsAction: "x", running: true, bucket: "review" }), false, "rodando, mesmo que o balde não diga");
  assert.equal(C.needsYou({ needsAction: "x", running: false, bucket: "working" }), false, "balde trabalhando, mesmo que o estado não diga");
  assert.equal(C.needsYou({ needsAction: "x", running: false, bucket: "review" }), true);
  assert.equal(C.counts([failed, runningAsked, archivedBlocked, idleAsked]).needs, 2);
  assert.equal(C.counts([failed]).failed, 1);
});

test("toda thread, arquivada ou não, aparece em alguma coluna do deck padrão", () => {
  const layout = C.defaultLayout();
  ["WORKING", "BLOCKED", "REVIEW_READY", "COMPLETED", "FAILED", "NOVO_ESTADO"].forEach((b) => {
    ["IDLE", "ARCHIVED"].forEach((st) => {
      const s = S({ status_bucket: "SESSION_STATUS_BUCKET_" + b, session_status: "SESSION_STATUS_" + st });
      const hit = layout.columns.filter((col) => C.matchColumn(col, s, layout.pins));
      assert.ok(hit.length >= 1, b + "/" + st + " não entra em nenhuma coluna padrão");
      if (st === "ARCHIVED") assert.equal(s.bucket, "done", "arquivada conta como concluída");
    });
  });
});

test("nome da tarefa: uma linha, até 80 unidades, sem partir emoji", () => {
  const name = (title) => C.buildSendRequest(S({ title }), "oi", NOW).input.name;
  const cut = name("x".repeat(72) + "😀 resto");
  assert.equal(cut.length, 79, "o emoji que cairia no corte sai inteiro");
  assert.equal(/[\uD800-\uDBFF]$/.test(cut), false);
  assert.equal(name("y".repeat(71) + "😀 resto").endsWith("😀"), true, "emoji que cabe fica");
  assert.equal(name("linha 1\n  linha 2\tfim"), "Deck → linha 1 linha 2 fim");
  assert.equal(name("T".repeat(120)).length, 80);
});

test("synced_at: ISO com e sem fuso, época em segundos ou ms; lixo vira 0", () => {
  const at = (v) => C.parseSnapshot({ synced_at: v, sessions: [] }).syncedAt;
  assert.equal(at("2026-12-17T03:00:00Z"), NOW);
  assert.equal(at("2026-12-17T03:00:00"), NOW, "sem fuso conta como UTC");
  assert.equal(at("2026-12-17 03:00:00.250"), NOW + 250);
  assert.equal(at("2026-12-17T00:00:00-03:00"), NOW);
  assert.equal(at(NOW), NOW);
  assert.equal(at(NOW / 1000), NOW);
  assert.equal(at("2026-12-17t03:00:00z"), NOW, "minúsculas valem");
  assert.equal(at("2026-12-17T00:00:00-0300"), NOW, "fuso sem dois-pontos");
  assert.equal(at("2026-12-17T03:00:00.123456+00:00"), NOW + 123, "fração longa é cortada em milissegundos");
  assert.equal(at("2026-12-17T03:00"), NOW, "sem segundos");
  assert.equal(at("2026-12-17"), Date.UTC(2026, 11, 17), "só a data");
  assert.equal(at({ seconds: 1 }), 0);
  /* Date.parse sozinho aceitaria estes, alguns no fuso local: aqui tudo que não é ISO 8601 é 0. */
  for (const junk of ["5", "session 7", "machine-id:abcd-1234", "12/17/2026 03:00:00", "Dec 17, 2026", "2026-13-45T00:00:00Z", "1066-10-14T00:00:00Z", ""]) assert.equal(at(junk), 0, JSON.stringify(junk));
  assert.equal(at("ontem"), 0);
  assert.equal(at(-5), 0);
  assert.equal(at(NaN), 0);
});

test("freshness: horário no futuro não conta como recém-sincronizado", () => {
  assert.equal(C.freshness(NOW, NOW - 60e3).level, "fresh");
  assert.equal(C.freshness(NOW, NOW + 60e3).level, "fresh", "pequena diferença de relógio é tolerada");
  assert.deepEqual(C.freshness(NOW, NOW + 3 * 3600e3), { level: "stale", label: "snapshot com horário no futuro", future: true });
  assert.equal(C.freshness(NOW, NOW - 4 * 3600e3).level, "stale");
  assert.equal(C.freshness(NOW, NOW - 4 * 3600e3).future, undefined, "velho não é o mesmo que adiantado");
  assert.equal(C.freshness(NOW, 0).level, "none");
});

test("relTime não arredonda para 60 min", () => {
  assert.equal(C.relTime(NOW, NOW - 59.7 * 60e3), "há 59 min");
  assert.equal(C.relTime(NOW, NOW - 60 * 60e3), "há 1 h");
});

test("chaves herdadas de Object não confundem rótulos, colunas nem atalhos", () => {
  const odd = C.normalizeSession(raw({ origin: "constructor", environment_kind: "__proto__", status_bucket: "SESSION_STATUS_BUCKET_TOSTRING" }));
  assert.equal(odd.originLabel, "constructor");
  assert.equal(odd.envLabel, "  proto  ");
  assert.equal(typeof odd.bucket, "string");
  const l = C.sanitizeLayout({ columns: [{ id: "constructor", type: "all" }], pins: [], snippets: ["toString", "constructor", "__proto__", "toString"] });
  assert.deepEqual(l.columns, [{ id: "constructor", type: "all" }]);
  assert.deepEqual(l.snippets, ["toString", "constructor", "__proto__"]);
  const snap = C.parseSnapshot({ synced_at: "2026-12-17T03:00:00Z", sessions: [raw({ id: "session_constructor" }), raw({ id: "session_constructor" })] });
  assert.equal(snap.sessions.length, 1);
});

test("limites de atalhos e de fixadas são exportados e respeitados", () => {
  assert.equal(C.MAX_SNIPPETS, 12);
  assert.equal(C.MAX_PINS, 200);
  let l = C.defaultLayout();
  for (let i = 0; l.snippets.length < C.MAX_SNIPPETS; i++) l = C.addSnippet(l, "atalho " + i);
  assert.equal(C.addSnippet(l, "um a mais"), l, "no limite, devolve o mesmo layout");
  const pins = Array.from({ length: C.MAX_PINS }, (_, i) => "session_fixada" + String(i).padStart(4, "0"));
  const full = C.sanitizeLayout({ columns: [{ id: "pinned", type: "pinned" }], pins: pins.concat(["session_sobrando1"]), snippets: Array.from({ length: 20 }, (_, i) => "s" + i) });
  assert.equal(full.pins.length, C.MAX_PINS);
  assert.equal(full.snippets.length, C.MAX_SNIPPETS);
  assert.equal(C.pin(full, "session_novafixada", null), full, "no limite, fixar devolve o mesmo layout");
  assert.notEqual(C.pin(full, pins[5], null), full, "reordenar uma já fixada continua valendo");
});

test("fuso de quem vê: “ontem” segue o calendário local e horário sem fuso continua sendo UTC", () => {
  const sp = inZone(
    "America/Sao_Paulo",
    `() => ({
      doisDias: C.relTime(T("2026-12-18T03:30:00Z"), T("2026-12-17T02:30:00Z")),
      ontem: C.relTime(T("2026-12-18T02:30:00Z"), T("2026-12-17T01:30:00Z")),
      semFuso: C.parseSnapshot({ synced_at: "2026-12-17 03:00:00", sessions: [] }).syncedAt,
      minusculas: C.parseSnapshot({ synced_at: "2026-12-17t03:00:00", sessions: [] }).syncedAt,
    })`,
  );
  /* 23:30 do dia 16 visto 00:30 do dia 18, em São Paulo: 25 horas, mas dois dias de calendário (em UTC seria "ontem"). */
  assert.equal(sp.doisDias, "há 2 d");
  assert.equal(sp.ontem, "ontem");
  assert.equal(sp.semFuso, NOW, "não é lido no fuso local");
  assert.equal(sp.minusculas, NOW);
});

test("dia de 25 horas e dia de 23 horas (mudança de horário) não confundem “ontem”", () => {
  const ny = inZone(
    "America/New_York",
    `() => ({
      mesmoDia: C.relTime(T("2026-11-02T04:50:00Z"), T("2026-11-01T04:10:00Z")),
      ontem23h: C.relTime(T("2026-03-08T17:00:00Z"), T("2026-03-07T17:00:00Z")),
      doisDias23h: C.relTime(T("2026-03-09T17:00:00Z"), T("2026-03-07T17:00:00Z")),
      ontem25h: C.relTime(T("2026-11-02T17:00:00Z"), T("2026-11-01T15:00:00Z")),
    })`,
  );
  /* 00:10 e 23:50 do mesmo domingo em que o relógio atrasa: 24 h 40 min depois, ainda é hoje. */
  assert.equal(ny.mesmoDia, "há 24 h");
  assert.equal(ny.ontem23h, "ontem");
  assert.equal(ny.doisDias23h, "há 2 d");
  assert.equal(ny.ontem25h, "ontem");
});

test("arranjo: o resultado de cada operação já está na forma em que é salvo", () => {
  const same = (l, what) => assert.equal(JSON.stringify(l), JSON.stringify(C.sanitizeLayout(l)), what);
  let l = C.defaultLayout();
  same(l, "padrão");
  l = C.addColumn(l, { type: "bucket", arg: "failed" });
  same(l, "coluna de status");
  l = C.addColumn(l, { type: "search", arg: "  Órbita  " });
  same(l, "busca salva");
  assert.deepEqual(Object.keys(l.columns[l.columns.length - 1]), ["id", "type", "arg"]);
  l = C.pin(l, "session_teste01xyz", null);
  same(l, "fixar");
  l = C.addSnippet(l, "Um atalho.");
  same(l, "atalho");
  l = C.moveColumnBy(l, l.columns[0].id, 1);
  same(l, "mover");
  l = C.removeColumn(l, l.columns[0].id);
  same(l, "remover");
});
