/* Testes de integração rápidos: a página real no Chromium, com o runtime do Claude simulado.
   Rodar: node --test tests/deck-ui.test.js   (precisa do pacote playwright) */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const PAGE = pathToFileURL(path.join(__dirname, "..", "index.html")).href;
const SHOTS = process.env.DECK_SHOTS || "";

const iso = (minAgo) => new Date(Date.now() - minAgo * 60e3).toISOString();
const row = (n, title, bucket, status, minAgo, extra = {}) => ({
  id: "session_teste" + String(n).padStart(2, "0") + "xyz",
  title,
  session_status: "SESSION_STATUS_" + status,
  status_bucket: "SESSION_STATUS_BUCKET_" + bucket,
  origin: "claude_code_cli",
  environment_kind: "bridge",
  created_at: iso(minAgo + 60),
  updated_at: iso(minAgo),
  ...extra,
});
const snapshot = () => ({
  synced_at: iso(2),
  total: 5,
  sessions: [
    row(1, "Thread travada", "BLOCKED", "IDLE", 9, { post_turn_summary: { needs_action: "Posso seguir?" } }),
    row(2, "Thread rodando", "WORKING", "RUNNING", 1, { task_summary: "compilando" }),
    row(3, "Thread pronta", "REVIEW_READY", "IDLE", 30, { post_turn_summary: { recent_action: "PR aberto" } }),
    row(4, "Thread arquivada", "COMPLETED", "ARCHIVED", 600),
    row(5, '<img src=x onerror="window.__xss=1">', "REVIEW_READY", "IDLE", 45, { task_summary: "<b>negrito</b>" }),
  ],
});

/* Simula claude.use("db") e claude.use("mcp") dentro da página. */
function runtime(seed) {
  const store = seed.store;
  const docL = {};
  const colL = {};
  let n = 0;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const meta = { fromCache: false, hasPendingWrites: false };
  const docSnap = (p) => ({ id: p.split("/").pop(), exists: store[p] !== undefined, data: () => (store[p] === undefined ? undefined : clone(store[p])), metadata: meta });
  const colSnap = (c) => {
    const docs = Object.keys(store)
      .filter((p) => p.startsWith(c + "/") && p.split("/").length === c.split("/").length + 1)
      .map(docSnap);
    return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: meta };
  };
  const emit = (p) => {
    (docL[p] || []).forEach((fn) => fn(docSnap(p)));
    const c = p.split("/").slice(0, -1).join("/");
    (colL[c] || []).forEach((fn) => fn(colSnap(c)));
  };
  const db = {
    doc(p) {
      return {
        id: p.split("/").pop(),
        path: p,
        get: async () => docSnap(p),
        set: async (d) => {
          store[p] = clone(d);
          window.__writes.push(p);
          emit(p);
        },
        delete: async () => {
          delete store[p];
          emit(p);
        },
        onSnapshot(next) {
          (docL[p] = docL[p] || []).push(next);
          setTimeout(() => next(docSnap(p)), 0);
          return () => {};
        },
      };
    },
    collection(c) {
      const q = {
        path: c,
        where: () => q,
        orderBy: () => q,
        limit: () => q,
        doc: (id) => db.doc(c + "/" + id),
        add: async (d) => {
          const p = c + "/auto" + ++n;
          store[p] = clone(d);
          emit(p);
          return db.doc(p);
        },
        onSnapshot(next) {
          (colL[c] = colL[c] || []).push(next);
          setTimeout(() => next(colSnap(c)), 0);
          return () => {};
        },
      };
      return q;
    },
  };
  const mcp = {
    listTools: async () => ({ servers: [{ server: "Claude Code Remote", authStatus: "connected", tools: seed.tools.map((name) => ({ name, description: "" })) }] }),
    callTool: async (server, tool, input) => {
      window.__calls.push({ server, tool, input });
      if (window.__failNext) {
        const e = window.__failNext;
        window.__failNext = null;
        throw e;
      }
      const payload = { trigger: { id: "trig_teste" + window.__calls.length } };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], payload };
    },
  };
  window.__calls = [];
  window.__writes = [];
  window.__store = store;
  window.__setDoc = (p, d) => {
    store[p] = clone(d);
    emit(p);
  };
  window.claude = { use: async (name) => (name === "db" ? db : name === "mcp" && seed.mcp ? mcp : null) };
}

let browser;
test.before(async () => {
  browser = await chromium.launch();
});
test.after(async () => {
  await browser.close();
});

async function open(opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.viewport || { width: 1440, height: 900 }, colorScheme: opts.scheme || "dark", deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  if (opts.runtime !== false) {
    const store = { "deck/snapshot": snapshot(), "deck/config": { sync_trigger_id: "trig_sync01" }, ...(opts.store || {}) };
    Object.keys(store).forEach((k) => store[k] === null && delete store[k]);
    await page.addInitScript(runtime, { store, mcp: opts.mcp !== false, tools: opts.tools || ["create_trigger", "fire_trigger"] });
  }
  await page.goto(PAGE);
  await page.waitForSelector(opts.runtime === false ? ".notice:not([hidden])" : ".card", { timeout: 8000 });
  return { page, errors, close: () => ctx.close() };
}
const cardsIn = (page, col) => page.locator(`.col[data-col="${col}"] .card .card-title`).allTextContents();
const colOrder = (page) => page.locator(".col").evaluateAll((els) => els.map((e) => e.dataset.col));

test("sem runtime: mostra exemplos marcados e não deixa enviar", async () => {
  const { page, errors, close } = await open({ runtime: false });
  assert.match(await page.locator("#notice").textContent(), /dados de exemplo/);
  assert.equal(await page.locator("#live-text").textContent(), "exemplo · dados fictícios");
  assert.equal(await page.locator(".col").count(), 5);
  assert.ok((await page.locator(".card").count()) >= 8);
  await page.locator('.col[data-col="needs"] [data-act="reply"]').first().click();
  await page.fill("#draft", "oi");
  assert.equal(await page.locator("#btn-send").isDisabled(), true);
  assert.match(await page.locator("#dock-hint").textContent(), /exemplo/);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "exemplo-escuro.png") });
  assert.deepEqual(errors, []);
  await close();
});

test("com snapshot: distribui as threads pelas colunas e nunca interpreta HTML dos dados", async () => {
  const { page, errors, close } = await open();
  assert.deepEqual(await cardsIn(page, "needs"), ["Thread travada"]);
  assert.deepEqual(await cardsIn(page, "working"), ["Thread rodando"]);
  assert.deepEqual(await cardsIn(page, "review"), ["Thread pronta", '<img src=x onerror="window.__xss=1">']);
  assert.deepEqual(await cardsIn(page, "done"), ["Thread arquivada"]);
  assert.deepEqual(await cardsIn(page, "pinned"), []);
  assert.equal(await page.locator(".card img, .card b:not(.sent b)").count(), 0);
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  assert.match(await page.locator("#live-text").textContent(), /1 trabalhando · 1 pede você · sincronizado há 2 min/);
  assert.equal(await page.locator("#notice").isHidden(), true);
  assert.equal(await page.locator('.col[data-col="needs"] .ask').textContent(), "Pede vocêPosso seguir?");
  assert.equal(await page.locator('.col[data-col="done"] [data-act="reply"]').isDisabled(), true, "arquivada não recebe mensagem");
  assert.equal(await page.locator('.col[data-col="done"] .open').getAttribute("href"), "https://claude.ai/code/session_teste04xyz");
  assert.deepEqual(errors, []);
  await close();
});

test("responder: agenda a mensagem com create_trigger e registra o envio", async () => {
  const { page, errors, close } = await open();
  await page.locator('.col[data-col="needs"] [data-act="reply"]').click();
  assert.deepEqual(await page.locator(".rcpt > span").allTextContents(), ["Thread travada"]);
  assert.equal(await page.evaluate(() => document.activeElement.id), "draft");
  await page.keyboard.type("Pode seguir.");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector(".toast");
  const calls = await page.evaluate(() => window.__calls);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].server, "Claude Code Remote");
  assert.equal(calls[0].tool, "create_trigger");
  assert.equal(calls[0].input.prompt, "Pode seguir.");
  assert.equal(calls[0].input.persistent_session_id, "session_teste01xyz");
  assert.equal(calls[0].input.initiation, "human_request");
  assert.match(calls[0].input.run_once_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$/);
  assert.ok(Date.parse(calls[0].input.run_once_at) - Date.now() > 40e3);
  assert.match(await page.locator(".toast").first().textContent(), /Mensagem agendada · entra às \d\d:\d\d/);
  assert.equal(await page.inputValue("#draft"), "");
  assert.equal(await page.locator(".rcpt").count(), 0);
  const sent = await page.evaluate(() => Object.entries(window.__store).filter(([k]) => k.startsWith("sent/")).map(([, v]) => v));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sid, "session_teste01xyz");
  assert.equal(sent[0].status, "scheduled");
  assert.equal(sent[0].trigger_id, "trig_teste1");
  assert.match(await page.locator('.col[data-col="needs"] .sent').textContent(), /Você · agendada para \d\d:\d\dPode seguir\./);
  assert.deepEqual(errors, []);
  await close();
});

test("envio para várias threads: falha em uma mantém o rascunho e o destinatário que falhou", async () => {
  const { page, close } = await open();
  await page.locator('.col[data-col="needs"] [data-act="pick"]').click();
  await page.locator('.col[data-col="review"] [data-act="pick"]').first().click();
  assert.equal(await page.locator("#btn-send").textContent(), "Enviar para 2");
  assert.equal(await page.locator("#btn-send").isDisabled(), true, "sem texto não envia");
  await page.fill("#draft", "Resumo, por favor.");
  assert.equal(await page.locator("#btn-send").isDisabled(), false);
  await page.evaluate(() => (window.__failNext = { code: "tool_error", message: "session is not reachable" }));
  await page.click("#btn-send");
  await page.waitForSelector('.toast[data-tone="crit"]');
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /recusou: session is not reachable/);
  assert.equal((await page.evaluate(() => window.__calls)).length, 2, "uma tentativa por thread, sem repetir sozinho");
  assert.equal(await page.inputValue("#draft"), "Resumo, por favor.");
  assert.deepEqual(await page.locator(".rcpt > span").allTextContents(), ["Thread travada"]);
  assert.equal(await page.locator(".rcpt").getAttribute("data-state"), "fail");
  await close();
});

test("arrastar cartão: fixa na coluna Fixadas e junta aos destinatários no compositor", async () => {
  const { page, errors, close } = await open();
  await page.locator('.col[data-col="working"] .card').dragTo(page.locator('.col[data-col="pinned"] .col-body'));
  assert.deepEqual(await cardsIn(page, "pinned"), ["Thread rodando"]);
  await page.locator('.col[data-col="review"] .card').first().dragTo(page.locator("#rcpts"));
  assert.deepEqual(await page.locator(".rcpt > span").allTextContents(), ["Thread pronta"]);
  await page.locator('.col[data-col="done"] .card').dragTo(page.locator("#rcpts"));
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /arquivada/i);
  assert.equal(await page.locator(".rcpt").count(), 1);
  await page.waitForFunction(() => window.__writes.includes("deck/layout"));
  assert.deepEqual(await page.evaluate(() => window.__store["deck/layout"].pins), ["session_teste02xyz"]);
  assert.equal(await page.locator(".dragging, .drop-ok, .drop-snip").count(), 0, "marcas de arrasto são limpas");
  assert.deepEqual(errors, []);
  await close();
});

test("arrastar cabeçalho reordena colunas, o menu também, e o arranjo é salvo", async () => {
  // Janela larga: as 5 colunas cabem, então o dragTo do Playwright não rola o quadro no meio do gesto.
  const { page, close } = await open({ viewport: { width: 1900, height: 900 } });
  assert.deepEqual(await colOrder(page), ["needs", "working", "review", "pinned", "done"]);
  await page.locator('.col[data-col="done"] .col-title').dragTo(page.locator('.col[data-col="needs"] .col-head'), { targetPosition: { x: 20, y: 20 } });
  assert.deepEqual(await colOrder(page), ["done", "needs", "working", "review", "pinned"]);
  await page.locator('.col[data-col="done"] .col-head .icon-btn').click();
  await page.getByRole("menuitem", { name: "Mover para a direita" }).click();
  assert.deepEqual(await colOrder(page), ["needs", "done", "working", "review", "pinned"]);
  await page.waitForFunction(() => (window.__store["deck/layout"] || { columns: [] }).columns.map((c) => c.id).join() === "needs,done,working,review,pinned");
  await close();
});

test("coluna nova: status e busca salva; filtro do topo vale para todas", async () => {
  const { page, close } = await open();
  await page.click("#btn-addcol");
  await page.getByRole("menuitem", { name: /Com erro/ }).click();
  assert.equal(await page.locator('.col[data-col="bucket-failed"] .empty h3').textContent(), "Nenhum erro");
  await page.click("#btn-addcol");
  await page.fill("#new-search", "pronta");
  await page.keyboard.press("Enter");
  assert.deepEqual(await cardsIn(page, "search-pronta"), ["Thread pronta"]);
  await page.fill("#q", "rodando");
  assert.deepEqual(await cardsIn(page, "working"), ["Thread rodando"]);
  assert.deepEqual(await cardsIn(page, "needs"), []);
  assert.equal(await page.locator('.col[data-col="needs"] .empty h3').textContent(), "Nada com esse filtro");
  await close();
});

test("atalho arrastado até um cartão envia depois de 5 s e pode ser desfeito", async () => {
  const { page, close } = await open();
  const snip = page.locator(".snip").first();
  const text = await snip.getAttribute("data-snip");
  await snip.dragTo(page.locator('.col[data-col="review"] .card').first());
  await page.locator(".toast button", { hasText: "Desfazer" }).click();
  await page.waitForTimeout(5400);
  assert.equal((await page.evaluate(() => window.__calls)).length, 0, "desfeito: nada foi enviado");
  await snip.dragTo(page.locator('.col[data-col="review"] .card').first());
  await page.waitForFunction(() => window.__calls.length === 1, null, { timeout: 9000 });
  const call = (await page.evaluate(() => window.__calls))[0];
  assert.equal(call.input.prompt, text);
  assert.equal(call.input.persistent_session_id, "session_teste03xyz");
  await snip.locator(".snip-text").click();
  assert.equal(await page.inputValue("#draft"), text, "clicar no atalho põe o texto na mensagem");
  await close();
});

test("sincronizar: dispara a tarefa e volta ao normal quando chega snapshot novo", async () => {
  const { page, close } = await open();
  await page.click("#btn-sync");
  await page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
  assert.deepEqual((await page.evaluate(() => window.__calls))[0], { server: "Claude Code Remote", tool: "fire_trigger", input: { trigger_id: "trig_sync01" } });
  assert.equal(await page.locator("#btn-sync").isDisabled(), true);
  await page.evaluate((s) => window.__setDoc("deck/snapshot", s), { ...snapshot(), synced_at: new Date().toISOString(), sessions: snapshot().sessions.slice(0, 2) });
  await page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  assert.equal(await page.locator(".card").count(), 2);
  assert.match(await page.locator(".toast").last().textContent(), /Snapshot atualizado: 2 threads/);
  await close();
});

test("estados degradados: sem conector, sem ferramenta, sem snapshot e sem tarefa de sincronização", async () => {
  let s = await open({ mcp: false });
  await s.page.waitForFunction(() => /não tem acesso a conectores/.test(document.getElementById("dock-hint").textContent));
  await s.page.locator('.col[data-col="needs"] [data-act="reply"]').click();
  await s.page.fill("#draft", "oi");
  assert.equal(await s.page.locator("#btn-send").isDisabled(), true);
  await s.close();

  s = await open({ tools: ["fire_trigger"] });
  await s.page.waitForFunction(() => /não está disponível para esta página/.test(document.getElementById("dock-hint").textContent));
  await s.close();

  s = await open({ store: { "deck/config": null } });
  await s.page.click("#btn-sync");
  assert.match(await s.page.locator(".toast").textContent(), /ainda não foi ligada/);
  assert.equal((await s.page.evaluate(() => window.__calls)).length, 0);
  await s.close();

  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.addInitScript(runtime, { store: {}, mcp: true, tools: ["create_trigger", "fire_trigger"] });
  await page.goto(PAGE);
  await page.waitForSelector(".notice:not([hidden])");
  assert.match(await page.locator("#notice").textContent(), /Ainda não há snapshot/);
  assert.equal(await page.locator(".card").count(), 0);
  assert.equal(await page.evaluate(() => window.__writes.length), 0, "nada é gravado só por abrir a página");
  await ctx.close();
});

test("layout salvo é restaurado, e lixo no banco não quebra a página", async () => {
  const layout = { v: 1, columns: [{ id: "all", type: "all" }, { id: "x", type: "inventada" }, { id: "needs", type: "needs" }], pins: ["session_teste03xyz", "<x>"], snippets: ["Só este."] };
  const { page, errors, close } = await open({ store: { "deck/layout": layout, "sent/velho": { sid: "session_teste01xyz", text: "antiga", at: "2020-01-01T00:00:00Z", status: "scheduled" }, "sent/ruim": { sid: 5 } } });
  await page.waitForFunction(() => document.querySelectorAll(".col").length === 2);
  assert.deepEqual(await colOrder(page), ["all", "needs"]);
  assert.deepEqual(await page.locator(".snip").evaluateAll((els) => els.map((e) => e.dataset.snip)), ["Só este."]);
  assert.equal(await page.locator('.card[data-sid="session_teste03xyz"] [data-act="pin"]').first().getAttribute("aria-pressed"), "true");
  await page.waitForFunction(() => !("sent/velho" in window.__store));
  assert.equal(await page.locator(".sent").count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("celular e tema claro: sem rolagem lateral no corpo, colunas roláveis", async () => {
  const { page, errors, close } = await open({ viewport: { width: 390, height: 780 }, scheme: "light" });
  const m = await page.evaluate(() => ({ body: document.documentElement.scrollWidth, win: window.innerWidth, board: document.getElementById("board").scrollWidth, col: document.querySelector(".col").offsetWidth }));
  assert.ok(m.body <= m.win, "o corpo não rola para o lado");
  assert.ok(m.board > m.win, "o quadro rola");
  assert.ok(m.col <= m.win - 32, "a coluna cabe na tela com margem");
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "celular-claro.png") });
  assert.deepEqual(errors, []);
  await close();
});

test("capturas para revisão visual", { skip: !SHOTS }, async () => {
  for (const scheme of ["dark", "light"]) {
    const { page, close } = await open({ scheme });
    await page.locator('.col[data-col="needs"] [data-act="pick"]').click();
    await page.locator('.col[data-col="working"] .card').dragTo(page.locator('.col[data-col="pinned"] .col-body'));
    await page.fill("#draft", "Pode seguir com a opção recomendada.");
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOTS, "real-" + scheme + ".png") });
    await close();
  }
});
