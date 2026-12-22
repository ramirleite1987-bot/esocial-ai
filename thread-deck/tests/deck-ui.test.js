/* Testes de integração rápidos: a página real no Chromium, com o runtime do Claude simulado.
   Rodar: npm run test:ui   (precisa do pacote playwright e do Chromium: npx playwright install chromium) */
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
    (colL[c] || []).forEach((fn) => fn());
  };
  const delay = seed.delay || {};
  const broken = seed.errors || [];
  const errorAfter = seed.errorAfter || {}; /* erro de leitura que demora a chegar (ms) */
  const errorLate = seed.errorLate || {}; /* a leitura funciona e o listener morre depois (ms) */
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
          window.__writes.push("del:" + p);
          emit(p);
        },
        onSnapshot(next, err) {
          if (broken.includes(p) || errorAfter[p]) {
            setTimeout(() => err && err({ code: "unavailable" }), errorAfter[p] || 0);
            return () => {};
          }
          (docL[p] = docL[p] || []).push(next);
          if (errorLate[p]) setTimeout(() => err && err({ code: "unavailable" }), errorLate[p]);
          /* cacheFirst: primeiro chega uma leitura vazia do cache, depois a do servidor.
             cacheData: o cache já guarda uma cópia do documento, que chega antes da do servidor. */
          const cached = (seed.cacheFirst || []).includes(p);
          const copy = (seed.cacheData || {})[p];
          if (cached || copy) setTimeout(() => next({ id: p.split("/").pop(), exists: !!copy, data: () => (copy ? clone(copy) : undefined), metadata: { fromCache: true, hasPendingWrites: false } }), (seed.cacheDelay || {})[p] || 0);
          setTimeout(() => next(docSnap(p)), delay[p] || (cached || copy ? 400 : 0));
          return () => {};
        },
      };
    },
    collection(c) {
      /* orderBy e limit valem de verdade, como no banco: a janela lida depende da ordem pedida. */
      const make = (order, lim) => {
        const read = () => {
          const snap = colSnap(c);
          let docs = snap.docs;
          if (order) {
            const sign = order.dir === "desc" ? -1 : 1;
            docs = docs.slice().sort((a, b) => {
              const x = (a.data() || {})[order.field];
              const y = (b.data() || {})[order.field];
              return (x < y ? -1 : x > y ? 1 : 0) * sign;
            });
          }
          if (lim) docs = docs.slice(0, lim);
          return { ...snap, docs, size: docs.length, empty: !docs.length };
        };
        const q = {
          path: c,
          where: () => q,
          orderBy: (field, dir) => make({ field, dir: dir || "asc" }, lim),
          limit: (k) => make(order, k),
          doc: (id) => db.doc(c + "/" + id),
          add: async (d) => {
            const p = c + "/auto" + ++n;
            /* __failAdd: quantas das próximas gravações o banco recusa. __failAddLate: a recusada aparece antes como
               gravação pendente e depois é desfeita, como num cliente que mostra a escrita local na hora.
               __addDelay: a resposta do banco demora (ms). __addLocal: a escrita aparece na coleção na hora e a
               confirmação chega depois, sem nova entrega da coleção. */
            const fail = window.__failAdd > 0;
            if (fail) window.__failAdd--;
            if (window.__addLocal && !fail) {
              store[p] = clone(d);
              window.__writes.push(p);
              emit(p);
              if (window.__addDelay) await new Promise((r) => setTimeout(r, window.__addDelay));
              return db.doc(p);
            }
            const late = fail && window.__failAddLate;
            if (late) {
              store[p] = clone(d);
              emit(p);
            }
            if (window.__addDelay) await new Promise((r) => setTimeout(r, window.__addDelay));
            if (fail) {
              if (late) {
                delete store[p];
                emit(p);
              }
              throw { code: "unavailable" };
            }
            store[p] = clone(d);
            window.__writes.push(p);
            emit(p);
            return db.doc(p);
          },
          onSnapshot(next) {
            const fn = () => next(read());
            (colL[c] = colL[c] || []).push(fn);
            setTimeout(fn, 0);
            return () => {
              colL[c] = colL[c].filter((x) => x !== fn);
            };
          },
        };
        return q;
      };
      return make(null, 0);
    },
  };
  const mcp = {
    listTools: async () => ({ servers: [{ server: "Claude Code Remote", authStatus: "connected", tools: seed.tools.map((name) => ({ name, description: "" })) }] }),
    callTool: async (server, tool, input) => {
      window.__calls.push({ server, tool, input });
      if (window.__delay) await new Promise((r) => setTimeout(r, window.__delay));
      /* __failNext: um erro para a próxima chamada, ou uma fila (null na fila = essa chamada funciona). */
      let fail = window.__failNext;
      if (Array.isArray(fail)) fail = fail.shift() || null;
      else window.__failNext = null;
      if (fail) throw fail;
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
  /* Capacidade desktop: "available" e "installed" são a página fora do app; "inside" é a janela do app. */
  window.__desktop = [];
  let installState = seed.desktop === "installed" ? "installed" : "available";
  const install = {
    state: async () => installState,
    request: async () => (window.__desktop.push("request"), (installState = "installed")),
    open: async () => (window.__desktop.push("open"), "opened"),
  };
  const dock = { setIcon: async (url) => void window.__desktop.push("icon:" + String(url).slice(0, 22)) };
  const desktop = !seed.desktop ? null : seed.desktop === "inside" ? { install, window: {}, app: { dock } } : { install };
  window.claude = {
    use: async (name) => {
      if (name === "db" && seed.useDelay) await new Promise((r) => setTimeout(r, seed.useDelay)); /* o banco demora a ser entregue */
      return name === "db" ? db : name === "mcp" && seed.mcp ? mcp : name === "desktop" ? desktop : null;
    },
  };
  /* claude.hot: estado guardado pela versão anterior da página, entregue no início. */
  if (seed.hot) window.claude.hot = { data: seed.hot, snapshot: (fn) => (window.__hotSnapshot = fn), ready: (cb) => setTimeout(() => cb(seed.hot), 0) };
}

let browser;
test.before(async () => {
  browser = await chromium.launch();
});
test.after(async () => {
  if (browser) await browser.close();
});

async function open(opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.viewport || { width: 1440, height: 900 }, colorScheme: opts.scheme || "dark", deviceScaleFactor: 1 });
  /* As fontes vêm da rede: sem elas a página usa as de reserva, e o teste não depende de conexão. */
  await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  const page = await ctx.newPage();
  if (opts.clock) await page.clock.install(typeof opts.clock === "number" ? { time: opts.clock } : undefined); /* número = a hora em que o relógio da página começa */
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  if (opts.runtime !== false) {
    const store = { "deck/snapshot": snapshot(), "deck/config": { sync_trigger_id: "trig_sync01" }, ...(opts.store || {}) };
    Object.keys(store).forEach((k) => store[k] === null && delete store[k]);
    await page.addInitScript(runtime, { store, mcp: opts.mcp !== false, tools: opts.tools || ["create_trigger", "fire_trigger"], delay: opts.delay, errors: opts.errors, errorAfter: opts.errorAfter, errorLate: opts.errorLate, desktop: opts.desktop, cacheFirst: opts.cacheFirst, cacheData: opts.cacheData, cacheDelay: opts.cacheDelay, hot: opts.hot, useDelay: opts.useDelay });
  }
  await page.goto(PAGE);
  /* wait: seletor a esperar antes de devolver a página (false = não esperar nada). */
  const wait = opts.wait === undefined ? (opts.runtime === false ? ".notice:not([hidden])" : ".card") : opts.wait;
  if (wait) await page.waitForSelector(wait, { timeout: 8000 });
  return { page, errors, close: () => ctx.close() };
}
const HINT = "Arraste threads para cá, ou use Responder num cartão";
const cardsIn = (page, col) => page.locator(`.col[data-col="${col}"] .card .card-title`).allTextContents();
const colOrder = (page) => page.locator(".col").evaluateAll((els) => els.map((e) => e.dataset.col));

test("sem runtime: mostra exemplos marcados e não deixa enviar", async () => {
  const { page, errors, close } = await open({ runtime: false });
  assert.match(await page.locator("#notice").textContent(), /dados de exemplo/);
  assert.equal(await page.locator("#live-text").textContent(), "exemplo · dados fictícios");
  assert.equal(await page.locator(".col").count(), 5);
  assert.ok((await page.locator(".card").count()) >= 8);
  assert.equal(await page.locator("#rcpts").textContent(), HINT);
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
  assert.equal(await page.locator("#rcpts").textContent(), HINT, "a caixa de destinatários vazia diz o que fazer, desde o começo");
  assert.equal(await page.locator(".card img, .card b:not(.sent b)").count(), 0);
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  assert.equal(await page.locator("#live").textContent(), "1 trabalhando · 1 pede você · sincronizado há 2 min");
  assert.equal(await page.locator("#live-text").textContent(), "1 trabalhando · 1 pede você");
  assert.equal(await page.evaluate(() => document.getElementById("live-age").closest("[aria-live], [role=status], [role=alert]")), null, "o tempo relativo, que muda a cada minuto, fica fora da região anunciada");
  assert.equal(await page.locator("#live-text").getAttribute("aria-live"), "polite");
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
  /* Uma regravação com o mesmo synced_at não encerra a espera. */
  const same = await page.evaluate(() => window.__store["deck/snapshot"].synced_at);
  await page.evaluate((s) => window.__setDoc("deck/snapshot", s), { ...snapshot(), synced_at: same, sessions: snapshot().sessions.slice(0, 3) });
  await page.waitForFunction(() => document.querySelectorAll(".card").length === 3);
  assert.match(await page.locator("#btn-sync").textContent(), /Sincronizando/, "snapshot com o mesmo horário não encerra a sincronização");
  await page.evaluate((s) => window.__setDoc("deck/snapshot", s), { ...snapshot(), synced_at: new Date().toISOString(), sessions: snapshot().sessions.slice(0, 2) });
  await page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  assert.equal(await page.locator(".card").count(), 2);
  assert.match(await page.locator(".toast").last().textContent(), /Snapshot atualizado: 2 threads/);
  assert.equal((await page.evaluate(() => window.__calls)).length, 1, "a tarefa é disparada uma vez só");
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

  s = await open({ delay: { "deck/config": 5000 } });
  await s.page.click("#btn-sync");
  assert.match(await s.page.locator(".toast").textContent(), /Ainda lendo a configuração da sincronização/, "configuração que ainda não chegou não é o mesmo que não configurada");
  assert.equal((await s.page.evaluate(() => window.__calls)).length, 0);
  await s.close();

  s = await open({ errors: ["deck/config"] });
  await s.page.waitForTimeout(100);
  await s.page.click("#btn-sync");
  assert.match(await s.page.locator('.toast[data-tone="crit"]').textContent(), /Não consegui ler a configuração da sincronização/, "erro de leitura não se confunde com sincronização não ligada");
  assert.equal((await s.page.evaluate(() => window.__calls)).length, 0);
  await s.close();

  s = await open({ store: { "deck/snapshot": null, "deck/config": null }, wait: ".notice:not([hidden])" });
  assert.match(await s.page.locator("#notice").textContent(), /Ainda não há snapshot/);
  assert.equal(await s.page.locator(".card").count(), 0);
  await s.page.waitForTimeout(900); /* passa do atraso de 500 ms do salvamento do arranjo */
  assert.deepEqual(await s.page.evaluate(() => window.__writes), [], "nada é gravado só por abrir a página");
  await s.close();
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

test("envio em andamento: destinatário tirado não recebe e o texto digitado enquanto isso fica", async () => {
  const { page, errors, close } = await open();
  await page.locator('.col[data-col="needs"] [data-act="pick"]').click();
  await page.locator('.col[data-col="review"] [data-act="pick"]').first().click();
  await page.fill("#draft", "Primeira.");
  await page.evaluate(() => (window.__delay = 500));
  await page.click("#btn-send");
  await page.waitForFunction(() => window.__calls.length === 1);
  await page.locator('.rcpt[data-state="pending"] [data-act="rcpt-del"]').click();
  await page.fill("#draft", "Segunda, ainda não enviada.");
  await page.waitForFunction(() => document.getElementById("btn-send").textContent !== "Enviando…");
  const calls = await page.evaluate(() => window.__calls);
  assert.equal(calls.length, 1, "a thread tirada da lista não recebe a mensagem");
  assert.match(await page.locator(".toast", { hasText: "Mensagem agendada" }).textContent(), /1 thread tirada da lista não recebeu/, "o aviso diz que uma ficou de fora");
  assert.equal(calls[0].input.persistent_session_id, "session_teste01xyz");
  assert.equal(calls[0].input.prompt, "Primeira.");
  assert.equal(await page.inputValue("#draft"), "Segunda, ainda não enviada.");
  assert.equal(await page.locator(".rcpt").count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("falha definitiva e envio incerto: o aviso destaca o incerto e cada destinatário fica marcado", async () => {
  const { page, close } = await open();
  await page.locator('.col[data-col="needs"] [data-act="pick"]').click();
  await page.locator('.col[data-col="review"] [data-act="pick"]').first().click();
  await page.fill("#draft", "Resumo, por favor.");
  await page.evaluate(() => (window.__failNext = [{ code: "tool_error", message: "session is not reachable" }, { code: "upstream_error", message: "timeout" }]));
  await page.click("#btn-send");
  await page.waitForSelector('.toast[data-tone="crit"]');
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /1 envio falhou e 1 ficou incerto\. .*Pode ter funcionado: confira antes de repetir/);
  assert.deepEqual(await page.locator(".rcpt").evaluateAll((els) => els.map((e) => e.dataset.state)), ["fail", "unknown"]);
  assert.match(await page.locator(".rcpt").nth(1).getAttribute("title"), /envio incerto/);
  const status = await page.evaluate(() => Object.keys(window.__store).filter((k) => k.startsWith("sent/")).map((k) => window.__store[k].status));
  assert.deepEqual(status, ["failed", "unknown"], "falha não é registrada como agendada");
  assert.match(await page.locator('.col[data-col="needs"] .sent').textContent(), /Você · não enviada às/);
  assert.match(await page.locator('.col[data-col="review"] .sent').first().textContent(), /Você · envio incerto às/);
  assert.equal(await page.inputValue("#draft"), "Resumo, por favor.");
  /* Ctrl+Enter segurado (repetição de tecla) não dispara outro envio. */
  await page.locator("#draft").evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, repeat: true, bubbles: true, cancelable: true })));
  await page.waitForTimeout(150);
  assert.equal((await page.evaluate(() => window.__calls)).length, 2, "tecla segurada não reenvia");
  await close();
});

test("registro de envios cheio: o envio novo continua aparecendo no cartão", async () => {
  const store = {};
  for (let i = 0; i < 320; i++) store["sent/h" + String(i).padStart(3, "0")] = { sid: "session_teste03xyz", text: "antiga " + i, at: iso(13 * 60 + i), run_at: iso(13 * 60 + i), status: "scheduled" };
  const { page, errors, close } = await open({ store });
  await page.locator('.col[data-col="needs"] [data-act="reply"]').click();
  await page.keyboard.type("Pode seguir.");
  await page.keyboard.press("Control+Enter");
  await page.waitForSelector('.col[data-col="needs"] .sent');
  assert.match(await page.locator('.col[data-col="needs"] .sent').textContent(), /Você · agendada para \d\d:\d\dPode seguir\./);
  await page.waitForTimeout(300);
  assert.deepEqual((await page.evaluate(() => window.__writes)).filter((w) => w.startsWith("del:")), [], "entrada dentro do prazo não é apagada pela limpeza");
  assert.deepEqual(errors, []);
  await close();
});

test("arranjo salvo que chega atrasado vence a mudança feita antes dele", async () => {
  const layout = { v: 1, columns: [{ id: "all", type: "all" }, { id: "needs", type: "needs" }], pins: [], snippets: ["Só este."] };
  const { page, close } = await open({ store: { "deck/layout": layout }, delay: { "deck/layout": 700 } });
  assert.equal((await colOrder(page)).length, 5, "antes de o arranjo chegar, vale o padrão");
  await page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  await page.waitForFunction(() => document.querySelectorAll(".col").length === 2);
  assert.match(await page.locator(".toast").last().textContent(), /arranjo salvo acabou de carregar/);
  await page.waitForTimeout(900);
  assert.deepEqual(await page.evaluate(() => window.__writes), [], "o arranjo salvo não é sobrescrito");
  assert.deepEqual(await page.evaluate(() => window.__store["deck/layout"]), layout);
  /* Depois de carregado, a mudança vale e é salva. */
  await page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  await page.waitForFunction(() => (window.__store["deck/layout"].pins || []).join() === "session_teste01xyz");
  await close();
});

test("erro ao ler o arranjo: a mudança avisa que vale só nesta visita e nada é gravado", async () => {
  const { page, close } = await open({ errors: ["deck/layout"] });
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.toast[data-tone="crit"]').count(), 0, "sem mudança feita, a falha de leitura não avisa nada");
  await page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  await page.waitForSelector('.toast[data-tone="crit"]');
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /vale só nesta visita/);
  await page.waitForTimeout(900);
  assert.deepEqual(await page.evaluate(() => window.__writes), []);
  await close();
});

test("sincronizar com erro do conector: o botão volta ao normal e o erro aparece", async () => {
  const { page, close } = await open();
  await page.evaluate(() => (window.__failNext = { code: "needs_reauth", message: "" }));
  await page.click("#btn-sync");
  await page.waitForSelector('.toast[data-tone="crit"]');
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /pediu login de novo/);
  assert.equal(await page.locator("#btn-sync").textContent(), "Sincronizar");
  assert.equal(await page.locator("#btn-sync").isDisabled(), false);
  assert.equal((await page.evaluate(() => window.__calls)).length, 1, "não tenta de novo sozinho");
  await close();
});

test("arrasto que não terminou não vaza: arrasto de fora é ignorado e o próximo começa limpo", async () => {
  const { page, close } = await open();
  /* Começa a arrastar um atalho e redesenha tudo no meio (como faz um snapshot novo): o nó de origem some. */
  await page.locator(".snip").first().evaluate((el) => el.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() })));
  assert.equal(await page.evaluate(() => document.body.classList.contains("drag-snippet")), true);
  await page.evaluate((s) => window.__setDoc("deck/snapshot", s), snapshot());
  /* Um arrasto de fora (link, texto, arquivo) não carrega a marca do deck: não é aceito nem solta nada. */
  const foreign = await page.locator('.col[data-col="needs"] .card').evaluate((card) => {
    const dt = new DataTransfer();
    dt.setData("text/uri-list", "https://example.com/");
    const over = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt });
    card.dispatchEvent(over);
    const marked = card.classList.contains("drop-snip");
    const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt });
    card.dispatchEvent(drop);
    return { accepted: over.defaultPrevented || drop.defaultPrevented, marked };
  });
  assert.deepEqual(foreign, { accepted: false, marked: false });
  assert.equal(await page.locator(".toast").count(), 0, "nenhum envio rápido foi armado");
  /* Um arrasto novo que não é do deck limpa a sobra. */
  await page.locator("#link-new").evaluate((el) => el.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() })));
  assert.equal(await page.evaluate(() => /drag-/.test(document.body.className)), false);
  /* O dragend de um nó que já saiu da página não chega ao document: o próprio nó precisa limpar. */
  await page.locator(".snip").first().evaluate((el) => {
    window.__dragged = el;
    el.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }));
  });
  await page.evaluate((s) => window.__setDoc("deck/snapshot", s), snapshot());
  assert.deepEqual(await page.evaluate(() => [window.__dragged.isConnected, document.body.classList.contains("drag-snippet")]), [false, true], "o nó arrastado foi redesenhado com o arrasto em curso");
  await page.evaluate(() => window.__dragged.dispatchEvent(new DragEvent("dragend", { bubbles: true })));
  assert.equal(await page.evaluate(() => /drag-/.test(document.body.className)), false, "soltar depois do redesenho limpa o estado");
  await page.waitForTimeout(5600);
  assert.equal((await page.evaluate(() => window.__calls)).length, 0);
  await close();
});

test("soltar um cartão fixado nele mesmo não muda a ordem", async () => {
  const pins = ["session_teste01xyz", "session_teste02xyz", "session_teste03xyz"];
  const { page, close } = await open({ store: { "deck/layout": { v: 1, columns: [{ id: "pinned", type: "pinned" }], pins, snippets: [] } } });
  await page.waitForFunction(() => document.querySelectorAll('.col[data-col="pinned"] .card').length === 3);
  const before = await cardsIn(page, "pinned");
  await page.locator('.col[data-col="pinned"] .card').first().evaluate((card) => {
    const dt = new DataTransfer();
    card.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
    card.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
    card.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await page.waitForTimeout(800);
  assert.deepEqual(await cardsIn(page, "pinned"), before);
  assert.deepEqual(await page.evaluate(() => window.__writes), []);
  await close();
});

test("thread com erro entra em Pedem você e na contagem; snapshot velho avisa", async () => {
  const snap = { ...snapshot(), synced_at: iso(200) };
  snap.sessions = snap.sessions.concat([row(6, "Turno falhou", "FAILED", "IDLE", 5, { post_turn_summary: { recent_action: "O turno parou com erro." } })]);
  const { page, close } = await open({ store: { "deck/snapshot": snap } });
  assert.deepEqual((await cardsIn(page, "needs")).sort(), ["Thread travada", "Turno falhou"]);
  assert.match(await page.locator("#live-text").textContent(), /2 pedem você · 1 com erro/);
  assert.match(await page.locator("#notice").textContent(), /mais de 3 horas/);
  await close();
});

test("atalhos, destinatários e colunas: guardar, apagar, tirar e remover", async () => {
  const twelve = Array.from({ length: 12 }, (_, i) => "Atalho " + (i + 1));
  const { page, close } = await open({ store: { "deck/layout": { v: 1, columns: [{ id: "needs", type: "needs" }, { id: "review", type: "bucket", arg: "review" }], pins: [], snippets: twelve.slice(0, 11) } } });
  await page.waitForFunction(() => document.querySelectorAll(".snip").length === 11);
  await page.fill("#draft", "Atalho novo");
  await page.click("#btn-save-snip");
  await page.waitForFunction(() => document.querySelectorAll(".snip").length === 12);
  await page.fill("#draft", "Mais um");
  await page.click("#btn-save-snip");
  await page.waitForSelector('.toast[data-tone="crit"]');
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /Limite de 12 atalhos/);
  await page.locator('.snip[data-snip="Atalho novo"] [data-act="snip-del"]').click();
  assert.equal(await page.locator(".snip").count(), 11);
  await page.locator('.col[data-col="needs"] [data-act="pick"]').click();
  assert.equal(await page.locator(".rcpt").count(), 1);
  await page.locator('.rcpt [data-act="rcpt-del"]').click();
  assert.equal(await page.locator(".rcpt").count(), 0);
  assert.notEqual(await page.evaluate(() => document.activeElement.id), "draft", "com mouse ou toque, tirar o último não foca a caixa de mensagem (abriria o teclado virtual)");
  await page.locator('.col[data-col="review"] .col-head .icon-btn').click();
  await page.getByRole("menuitem", { name: /Remover coluna/ }).click();
  assert.deepEqual(await colOrder(page), ["needs"]);
  await page.waitForFunction(() => (window.__store["deck/layout"].columns || []).length === 1 && window.__store["deck/layout"].snippets.length === 11);
  await close();
});

test("instalar como app: o botão acompanha o estado e some dentro da janela do app", async () => {
  const none = await open();
  assert.equal(await none.page.locator("#btn-install").isHidden(), true, "sem a capacidade desktop o botão não aparece");
  await none.close();

  const avail = await open({ desktop: "available" });
  const btn = avail.page.locator("#btn-install");
  await avail.page.waitForFunction(() => !document.getElementById("btn-install").hidden);
  assert.equal(await btn.textContent(), "Instalar como app");
  await btn.click();
  await avail.page.waitForFunction(() => document.getElementById("btn-install").textContent === "Abrir app");
  await btn.click();
  await avail.page.waitForFunction(() => window.__desktop.length === 2);
  assert.deepEqual(await avail.page.evaluate(() => window.__desktop), ["request", "open"]);
  assert.equal(await btn.isHidden(), false);
  assert.deepEqual(avail.errors, []);
  await avail.close();

  const installed = await open({ desktop: "installed" });
  await installed.page.waitForFunction(() => !document.getElementById("btn-install").hidden);
  assert.equal(await installed.page.locator("#btn-install").textContent(), "Abrir app");
  await installed.close();

  const inside = await open({ desktop: "inside" });
  await inside.page.waitForFunction(() => window.__desktop.length === 1);
  assert.match((await inside.page.evaluate(() => window.__desktop))[0], /^icon:data:image\/png;base64/);
  assert.equal(await inside.page.locator("#btn-install").isHidden(), true);
  assert.deepEqual(inside.errors, []);
  await inside.close();
});

test("barra de atalhos: Guardar mensagem fica à vista em tela estreita e atalho longo não esconde o X", async () => {
  const long = "Verifique o estado do deploy e me diga ".repeat(6).trim();
  const narrow = await open({ viewport: { width: 900, height: 800 }, store: { "deck/layout": { v: 1, columns: [{ id: "needs", type: "needs" }], pins: [], snippets: ["Continue de onde parou.", long, "Resuma o estado atual em 3 linhas.", "Rode os testes e me diga o resultado."] } } });
  await narrow.page.waitForFunction(() => document.querySelectorAll(".snip").length === 4);
  const box = await narrow.page.locator("#btn-save-snip").boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 900, "o botão de guardar cabe na janela de 900 px");
  const chip = await narrow.page.locator(".snip").nth(1).boundingBox();
  assert.ok(chip.width <= 480, "atalho longo é cortado com reticências");
  assert.equal(await narrow.page.locator(".snip-x").nth(1).isVisible(), true);
  assert.equal(await narrow.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "sem rolagem lateral na página");
  await narrow.close();
});

test("contraste: texto discreto e aviso de erro passam de 4,5:1 nos dois temas", async () => {
  /* Cada tema vale pela preferência do sistema e também forçado por data-theme: os tokens escuros estão escritos duas vezes. */
  for (const [scheme, forced] of [["dark", ""], ["light", ""], ["light", "dark"], ["dark", "light"]]) {
    const { page, close } = await open({ scheme, errors: ["deck/layout"] });
    if (forced) await page.evaluate((t) => (document.documentElement.dataset.theme = t), forced);
    await page.locator('.col[data-col="needs"] [data-act="pin"]').click();
    await page.waitForSelector('.toast[data-tone="crit"]');
    await page.click("#btn-addcol");
    const ratios = await page.evaluate(() => {
      const rgb = (c) => {
        const v = c.match(/[\d.]+/g).map(Number);
        return /^color\(srgb/.test(c) ? [v[0] * 255, v[1] * 255, v[2] * 255, v[3] === undefined ? 1 : v[3]] : v; /* color-mix devolve frações */
      };
      const lum = ([r, g, b]) => {
        const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const bgOf = (el) => {
        for (let n = el; n; n = n.parentElement) {
          const c = rgb(getComputedStyle(n).backgroundColor);
          if (c.length < 4 || c[3] > 0.99) return c;
        }
        return [255, 255, 255];
      };
      const ratio = (sel, pseudo) => {
        const el = document.querySelector(sel);
        const a = lum(rgb(getComputedStyle(el, pseudo || null).color));
        const b = lum(bgOf(el));
        return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100;
      };
      return {
        hint: ratio("#dock-hint"),
        meta: ratio(".card .meta"),
        handle: ratio(".card .handle"),
        toast: ratio('.toast[data-tone="crit"]'),
        empty: ratio(".rcpts.none"),
        busca: ratio("#new-search", "::placeholder"),
        mensagem: ratio("#draft", "::placeholder"),
        filtro: ratio("#q", "::placeholder"),
        pede: ratio(".ask .eyebrow"),
        esperando: ratio('.state[data-b="blocked"]'),
      };
    });
    Object.entries(ratios).forEach(([name, r]) => assert.ok(r >= 4.5, scheme + (forced ? " forçado para " + forced : "") + ": " + name + " tem contraste " + r));
    await close();
  }
});

test("avisos de estado não são reescritos quando nada mudou", async () => {
  const { page, close } = await open({ clock: true, store: { "deck/snapshot": { ...snapshot(), synced_at: iso(200) } } });
  assert.match(await page.locator("#notice").textContent(), /mais de 3 horas/);
  await page.evaluate(() => {
    window.__mut = { notice: 0, live: 0 };
    new MutationObserver((m) => (window.__mut.notice += m.length)).observe(document.getElementById("notice"), { childList: true, subtree: true, characterData: true });
    new MutationObserver((m) => (window.__mut.live += m.length)).observe(document.getElementById("live-text"), { childList: true, subtree: true, characterData: true });
  });
  await page.clock.runFor(65000); /* três ciclos do relógio de 20 s e uma virada de minuto */
  assert.deepEqual(await page.evaluate(() => window.__mut), { notice: 0, live: 0 });
  assert.match(await page.locator("#live-age").textContent(), /sincronizado há 3 h/);
  await close();
});

test("arranjo que nunca chega: depois de 12 s a mudança avisa que não está sendo salva", async () => {
  const { page, close } = await open({ clock: true, delay: { "deck/layout": 10 * 60e3 } });
  await page.clock.runFor(13000);
  await page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  await page.waitForSelector('.toast[data-tone="crit"]');
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /vale só nesta visita/);
  await page.clock.runFor(2000);
  assert.deepEqual(await page.evaluate(() => window.__writes), []);
  await close();
});

test("foco do teclado continua no compositor ou no quadro depois de remover itens", async () => {
  const { page, close } = await open();
  const active = () => page.evaluate(() => { const a = document.activeElement; return a.id || a.className || a.tagName; });
  await page.locator('.col[data-col="needs"] [data-act="pick"]').click();
  await page.locator('.col[data-col="review"] [data-act="pick"]').first().click();
  await page.locator('.rcpt [data-act="rcpt-del"]').first().press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.act), "rcpt-del", "vai para o próximo destinatário");
  await page.locator('.rcpt [data-act="rcpt-del"]').first().press("Enter");
  assert.equal(await active(), "draft", "sem destinatários, vai para a mensagem");
  assert.equal(await page.locator("#rcpts").textContent(), HINT);
  assert.equal(await page.locator("#rcpts").getAttribute("class"), "rcpts none");
  await page.fill("#draft", "Atalho de teste");
  await page.locator("#btn-save-snip").press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.closest(".snip").dataset.snip), "Atalho de teste", "vai para o atalho recém-criado");
  await page.locator('.snip[data-snip="Atalho de teste"] .snip-x').press("Enter");
  assert.equal(await active(), "snip-x", "vai para o atalho vizinho");
  await page.locator('.col[data-col="working"] .col-head .icon-btn').click();
  await page.getByRole("menuitem", { name: /Remover coluna/ }).press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.closest(".col").dataset.col), "review", "vai para o menu da coluna vizinha");
  await close();
});

test("busca salva funciona sem formulário (iframe sem allow-forms)", async () => {
  const { page, close } = await open();
  await page.click("#btn-addcol");
  assert.equal(await page.locator("#pop form").count(), 0);
  await page.fill("#new-search", "travada");
  /* O Enter que confirma uma composição de IME (isComposing, ou keyCode 229 em alguns navegadores) não cria a coluna. */
  const before = (await colOrder(page)).length;
  await page.locator("#new-search").evaluate((el) => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true }));
  });
  assert.equal((await colOrder(page)).length, before);
  assert.equal(await page.locator("#pop").isHidden(), false);
  await page.getByRole("button", { name: "Criar" }).click();
  assert.deepEqual(await cardsIn(page, "search-travada"), ["Thread travada"]);
  await close();
});

test("recarga da página: rascunho, filtro e destinatários guardados voltam", async () => {
  const { page, errors, close } = await open({ hot: { draft: "Rascunho guardado", query: "thread", recipients: ["session_teste03xyz", "session_teste04xyz", "session_sumiu000"] } });
  await page.waitForFunction(() => document.querySelectorAll(".rcpt").length === 1);
  assert.equal(await page.inputValue("#draft"), "Rascunho guardado");
  assert.equal(await page.inputValue("#q"), "thread");
  assert.deepEqual(await page.locator(".rcpt > span").allTextContents(), ["Thread pronta"], "arquivada e sumida não voltam como destinatário");
  assert.deepEqual(await page.evaluate(() => window.__hotSnapshot()), { draft: "Rascunho guardado", query: "thread", recipients: ["session_teste03xyz"] });
  assert.deepEqual(errors, []);
  await close();
});

test("leitura vinda do cache não vira aviso de falta de snapshot", async () => {
  const { page, close } = await open({ cacheFirst: ["deck/snapshot"], delay: { "deck/snapshot": 2000 }, wait: false });
  await page.waitForFunction(() => document.getElementById("live-text").textContent !== "abrindo…");
  await page.waitForTimeout(300);
  assert.equal(await page.locator("#notice").isHidden(), true, "a leitura vazia do cache ainda não é definitiva");
  assert.equal(await page.locator(".card").count(), 0);
  await page.waitForSelector(".card");
  assert.equal(await page.locator("#notice").isHidden(), true);
  await close();
});

test("coluna cujo id é um nome herdado de Object (“constructor”) aparece e não quebra o quadro", async () => {
  const layout = { v: 1, columns: [{ id: "constructor", type: "all" }, { id: "needs", type: "needs" }, { id: "pinned", type: "pinned" }], pins: [], snippets: ["Atalho salvo"] };
  const { page, errors, close } = await open({ store: { "deck/layout": layout } });
  await page.waitForFunction(() => document.querySelectorAll(".snip").length === 1, null, { timeout: 5000 }).catch(() => {});
  assert.deepEqual(errors, []);
  assert.deepEqual(await colOrder(page), ["constructor", "needs", "pinned"]);
  assert.ok((await cardsIn(page, "constructor")).length >= 4);
  assert.deepEqual(await page.locator(".snip").evaluateAll((els) => els.map((e) => e.dataset.snip)), ["Atalho salvo"]);
  await page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  await page.waitForFunction(() => (window.__store["deck/layout"].pins || []).join() === "session_teste01xyz", null, { timeout: 5000 });
  assert.deepEqual(errors, []);
  await close();
});

const pickTwoAndSend = async (page, text) => {
  await page.locator('.col[data-col="needs"] [data-act="pick"]').click();
  await page.locator('.col[data-col="review"] [data-act="pick"]').first().click();
  await page.fill("#draft", text);
  await page.evaluate(() => (window.__delay = 500));
  await page.click("#btn-send");
  await page.waitForFunction(() => window.__calls.length === 1);
};
const sendDone = (page) => page.waitForFunction(() => document.getElementById("btn-send").textContent !== "Enviando…");
const SIDS = ["session_teste01xyz", "session_teste02xyz", "session_teste03xyz", "session_teste05xyz"];
/* Junta as n primeiras threads, escreve e manda; devolve com a primeira chamada ainda em andamento. */
const pick = async (page, count) => {
  for (const sid of SIDS.slice(0, count)) await page.locator(`.card[data-sid="${sid}"] [data-act="pick"]`).first().click();
};
const pickAndSend = async (page, count, text, delay) => {
  await pick(page, count);
  await page.fill("#draft", text);
  await page.evaluate((ms) => (window.__delay = ms), delay);
  await page.click("#btn-send");
  await page.waitForFunction(() => window.__calls.length === 1);
};
/* [estado, dá para tirar] de cada destinatário */
const chips = (page) => page.locator(".rcpt").evaluateAll((els) => els.map((e) => [e.dataset.state || "", !e.querySelector("button").hasAttribute("aria-disabled")]));
const states = (page) => page.locator(".rcpt").evaluateAll((els) => els.map((e) => e.dataset.state || ""));
const focused = (page) => page.evaluate(() => [document.activeElement.dataset.act || document.activeElement.id, document.activeElement.dataset.sid || ""]);
const sentLineOf = (page, sid) => page.locator(`.col:not([data-col="pinned"]) .card[data-sid="${sid}"] .sent`).allTextContents();
const sentDoc = (sid, status, at, text) => ({ sid, title: "t", text: text || "Oi", at: new Date(at).toISOString(), run_at: new Date(at).toISOString(), status });
const sentTo = async (page) => (await page.evaluate(() => window.__calls)).map((c) => c.input.persistent_session_id);
const press = async (page, locator) => {
  const box = await locator.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  return box;
};

test("envio em andamento: Responder em outro cartão espera, e todos os escolhidos recebem", async () => {
  const { page, errors, close } = await open();
  await pickTwoAndSend(page, "Rodem os testes.");
  await page.locator('.col[data-col="working"] [data-act="reply"]').click();
  assert.match(await page.locator(".toast").last().textContent(), /Espere o envio em andamento terminar/);
  await page.locator('.col[data-col="working"] [data-act="pick"]').click();
  assert.equal(await page.locator(".rcpt").count(), 2, "a lista de destinatários não muda no meio do envio");
  await sendDone(page);
  const calls = await page.evaluate(() => window.__calls);
  assert.deepEqual(calls.map((c) => c.input.persistent_session_id), ["session_teste01xyz", "session_teste03xyz"], "os dois escolhidos recebem, e mais ninguém");
  assert.equal(await page.inputValue("#draft"), "");
  assert.equal(await page.locator(".rcpt").count(), 0);
  /* Terminado o envio, Responder volta a valer. */
  await page.locator('.col[data-col="working"] [data-act="reply"]').click();
  assert.deepEqual(await page.locator(".rcpt > span").allTextContents(), ["Thread rodando"]);
  assert.deepEqual(errors, []);
  await close();
});

test("envio em andamento: thread que some do snapshot vira falha avisada e o rascunho fica", async () => {
  const { page, errors, close } = await open();
  await pickTwoAndSend(page, "Rodem os testes.");
  await page.evaluate((s) => window.__setDoc("deck/snapshot", s), { ...snapshot(), sessions: snapshot().sessions.filter((x) => x.id !== "session_teste03xyz") });
  await sendDone(page);
  assert.equal((await page.evaluate(() => window.__calls)).length, 1);
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /não está mais no snapshot/);
  assert.equal(await page.inputValue("#draft"), "Rodem os testes.", "a mensagem que não chegou a todos continua no compositor");
  assert.deepEqual(errors, []);
  await close();
});

test("Enter segurado num botão de apagar apaga um item só", async () => {
  const snippets = ["Um.", "Dois.", "Três.", "Quatro."];
  const { page, errors, close } = await open({ store: { "deck/layout": { v: 1, columns: [{ id: "needs", type: "needs" }, { id: "review", type: "bucket", arg: "review" }], pins: [], snippets } } });
  await page.waitForFunction(() => document.querySelectorAll(".snip").length === 4);
  const holdKey = async (key, times) => {
    for (let i = 0; i < times; i++) await page.keyboard.down(key); /* da segunda vez em diante o keydown vem marcado como repetição */
    await page.keyboard.up(key);
  };
  const hold = (times) => holdKey("Enter", times);
  const snips = () => page.locator(".snip").evaluateAll((els) => els.map((e) => e.dataset.snip));
  await page.locator(".snip-x").first().focus();
  await hold(6);
  assert.deepEqual(await snips(), snippets.slice(1), "a tecla segurada apaga um atalho, não a lista");
  /* Apertos separados continuam valendo, um por vez. */
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  assert.deepEqual(await snips(), ["Quatro."]);
  /* Último item: o foco vai para a mensagem, e a repetição não escreve linhas em branco nela. */
  await page.fill("#draft", "abc");
  await page.locator(".snip-x").first().focus();
  await hold(5);
  assert.deepEqual(await snips(), []);
  assert.equal(await page.evaluate(() => document.activeElement.id), "draft");
  assert.equal(await page.inputValue("#draft"), "abc");
  /* Solta a tecla, Enter volta a escrever na mensagem. */
  await page.keyboard.press("Enter");
  assert.equal(await page.inputValue("#draft"), "abc\n");
  /* Destinatários: mesma regra. */
  await page.locator('.col[data-col="needs"] [data-act="pick"]').click();
  await page.locator('.col[data-col="review"] [data-act="pick"]').first().click();
  await page.locator('.rcpt [data-act="rcpt-del"]').first().focus();
  await hold(5);
  assert.deepEqual(await page.locator(".rcpt > span").allTextContents(), ["Thread pronta"]);
  /* Guardar mensagem segurado não insere o atalho recém-criado de volta no rascunho. */
  await page.fill("#draft", "Texto para guardar");
  await page.locator("#btn-save-snip").focus();
  await hold(5);
  assert.deepEqual(await snips(), ["Texto para guardar"]);
  assert.equal(await page.inputValue("#draft"), "Texto para guardar");
  /* Busca salva: cria uma coluna só (o foco volta para o botão Coluna, que não é acionado pela repetição). */
  await page.click("#btn-addcol");
  await page.fill("#new-search", "pronta");
  await hold(9);
  assert.deepEqual(await colOrder(page), ["needs", "review", "search-pronta"]);
  assert.equal(await page.locator("#pop").isHidden(), true);
  /* Espaço segurado num botão também aciona uma vez só. */
  await page.fill("#draft", "Outro texto");
  await page.locator("#btn-save-snip").click();
  await page.waitForFunction(() => document.querySelectorAll(".snip").length === 2);
  await page.locator(".snip-x").first().focus();
  await holdKey(" ", 6);
  assert.deepEqual(await snips(), ["Outro texto"]);
  /* No atalho em si (role=button), Enter ou Espaço segurado insere o texto uma vez. */
  await page.fill("#draft", "");
  await page.locator(".snip-text").first().focus();
  await holdKey("Enter", 6);
  assert.equal(await page.inputValue("#draft"), "Outro texto");
  await page.fill("#draft", "");
  await page.locator(".snip-text").first().focus();
  await holdKey(" ", 6);
  assert.equal(await page.inputValue("#draft"), "Outro texto");
  /* Nos campos de texto, sem botão envolvido, a tecla segurada continua repetindo. */
  await page.fill("#draft", "abc");
  await page.locator("#draft").press("End");
  await holdKey("Enter", 4);
  await holdKey(" ", 3);
  assert.equal(await page.inputValue("#draft"), "abc\n\n\n\n   ");
  await page.fill("#q", "");
  await page.locator("#q").focus();
  await holdKey(" ", 3);
  assert.equal(await page.inputValue("#q"), "   ");
  await page.fill("#q", "");
  await page.fill("#draft", "Texto para guardar");
  /* Remover coluna: sai só a coluna pedida, e as vizinhas não mudam de lugar. */
  await page.locator('.col[data-col="review"] .col-head .icon-btn').click();
  await page.getByRole("menuitem", { name: /Remover coluna/ }).focus();
  await hold(7);
  assert.deepEqual(await colOrder(page), ["needs", "search-pronta"]);
  assert.deepEqual(errors, []);
  await close();
});

test("celular: a linha de estado quebra como uma frase só", async () => {
  const snap = snapshot();
  snap.sessions = snap.sessions.concat([row(6, "Turno falhou", "FAILED", "IDLE", 5)]);
  const { page, close } = await open({ viewport: { width: 390, height: 780 }, store: { "deck/snapshot": snap } });
  const r = await page.evaluate(() => {
    const rects = (id) => [...document.getElementById(id).getClientRects()];
    const text = rects("live-text");
    const age = rects("live-age");
    return { textLastTop: text[text.length - 1].top, ageFirstTop: age[0].top, lines: new Set(text.concat(age).map((x) => Math.round(x.top))).size, gap: text[0].left - document.querySelector("#live .dot").getBoundingClientRect().right };
  });
  assert.ok(r.lines >= 2, "nesta largura a frase não cabe numa linha");
  assert.ok(r.ageFirstTop >= r.textLastTop - 1, "o tempo relativo continua a frase em vez de virar um bloco ao lado dela");
  assert.equal(Math.round(r.gap), 8, "um espaço só entre o ponto e o texto");
  await close();
});

test("mudança feita antes de se saber que o arranjo não carrega também recebe o aviso", async () => {
  /* Pelo prazo de 12 s. */
  let s = await open({ clock: true, delay: { "deck/layout": 10 * 60e3 } });
  await s.page.clock.runFor(5000);
  await s.page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  assert.equal(await s.page.locator('.toast[data-tone="crit"]').count(), 0, "aos 5 s o arranjo ainda pode chegar");
  await s.page.clock.runFor(8000);
  assert.match(await s.page.locator('.toast[data-tone="crit"]').textContent(), /vale só nesta visita/);
  assert.deepEqual(await s.page.evaluate(() => window.__writes), []);
  await s.close();
  /* Pelo erro de leitura que chega depois da mudança. */
  s = await open({ errorAfter: { "deck/layout": 2500 } });
  await s.page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  assert.equal(await s.page.locator('.toast[data-tone="crit"]').count(), 0);
  await s.page.waitForSelector('.toast[data-tone="crit"]');
  assert.match(await s.page.locator('.toast[data-tone="crit"]').textContent(), /vale só nesta visita/);
  assert.deepEqual(await s.page.evaluate(() => window.__writes), []);
  await s.close();
});

test("Desfazer de coluna removida antes de o arranjo salvo chegar não regrava as colunas antigas", async () => {
  const layout = { v: 1, columns: [{ id: "all", type: "all" }, { id: "needs", type: "needs" }], pins: [], snippets: ["Só este."] };
  const { page, close } = await open({ clock: true, store: { "deck/layout": layout }, delay: { "deck/layout": 3000 } });
  await page.locator('.col[data-col="done"] .col-head .icon-btn').click();
  await page.getByRole("menuitem", { name: /Remover coluna/ }).click();
  assert.equal((await colOrder(page)).length, 4);
  await page.clock.runFor(3200);
  assert.deepEqual(await colOrder(page), ["all", "needs"], "o arranjo salvo chegou e vale");
  await page.locator(".toast", { hasText: "Coluna removida" }).getByRole("button", { name: "Desfazer" }).click();
  assert.match(await page.locator(".toast").last().textContent(), /não dá mais para desfazer/);
  assert.deepEqual(await colOrder(page), ["all", "needs"]);
  await page.clock.runFor(900);
  assert.deepEqual(await page.evaluate(() => window.__writes), [], "nada foi gravado por cima do arranjo salvo");
  assert.deepEqual(await page.evaluate(() => window.__store["deck/layout"]), layout);
  await close();
});

test("mudança feita sobre a cópia em cache do arranjo é mantida quando o servidor confirma a mesma cópia", async () => {
  const layout = { v: 1, columns: [{ id: "all", type: "all" }, { id: "needs", type: "needs" }], pins: [], snippets: ["Só este."] };
  let s = await open({ clock: true, store: { "deck/layout": layout }, cacheData: { "deck/layout": layout }, delay: { "deck/layout": 3000 } });
  await s.page.waitForFunction(() => document.querySelectorAll(".col").length === 2);
  await s.page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  await s.page.clock.runFor(4000);
  assert.equal(await s.page.locator(".toast", { hasText: "arranjo salvo acabou de carregar" }).count(), 0);
  assert.deepEqual(await s.page.evaluate(() => window.__store["deck/layout"].pins), ["session_teste01xyz"], "a mudança foi salva");
  assert.equal(await s.page.locator('.col[data-col="needs"] [data-act="pin"]').getAttribute("aria-pressed"), "true");
  await s.close();
  /* Cache desatualizado: aí vale o que está no servidor, e a mudança feita sobre a cópia velha não é gravada. */
  const old = { ...layout, columns: [{ id: "needs", type: "needs" }] };
  s = await open({ clock: true, store: { "deck/layout": layout }, cacheData: { "deck/layout": old }, delay: { "deck/layout": 3000 } });
  await s.page.waitForFunction(() => document.querySelectorAll(".col").length === 1);
  await s.page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  await s.page.clock.runFor(4000);
  assert.deepEqual(await colOrder(s.page), ["all", "needs"]);
  assert.equal(await s.page.locator(".toast", { hasText: "arranjo salvo acabou de carregar" }).count(), 1);
  assert.deepEqual(await s.page.evaluate(() => window.__writes), []);
  await s.close();
});

test("snapshot com horário adiantado: aviso próprio, reentrega igual não encerra a sincronização, snapshot novo encerra", async () => {
  for (const ahead of [90e3, 2 * 3600e3]) {
    const future = new Date(Date.now() + ahead).toISOString();
    const { page, close } = await open({ store: { "deck/snapshot": { ...snapshot(), synced_at: future } } });
    if (ahead > 5 * 60e3) {
      assert.match(await page.locator("#notice").textContent(), /adiantado em relação ao relógio/);
      assert.doesNotMatch(await page.locator("#notice").textContent(), /mais de 3 horas/);
      assert.match(await page.locator("#live-age").textContent(), /snapshot com horário no futuro/);
    } else assert.equal(await page.locator("#notice").isHidden(), true, "pequena diferença de relógio não gera aviso");
    await page.click("#btn-sync");
    await page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
    await page.evaluate((s) => window.__setDoc("deck/snapshot", s), { ...snapshot(), synced_at: future, sessions: snapshot().sessions.slice(0, 3) });
    await page.waitForFunction(() => document.querySelectorAll(".card").length === 3);
    assert.match(await page.locator("#btn-sync").textContent(), /Sincronizando/, "o mesmo horário adiantado, reentregue, não encerra a espera");
    await page.evaluate((s) => window.__setDoc("deck/snapshot", s), { ...snapshot(), synced_at: "ontem", sessions: snapshot().sessions.slice(0, 4) });
    await page.waitForFunction(() => document.querySelectorAll(".card").length === 4);
    assert.match(await page.locator("#btn-sync").textContent(), /Sincronizando/, "snapshot com horário ilegível não é o resultado da sincronização");
    await page.evaluate((s) => window.__setDoc("deck/snapshot", s), { ...snapshot(), synced_at: new Date().toISOString(), sessions: snapshot().sessions.slice(0, 2) });
    await page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
    assert.match(await page.locator(".toast").last().textContent(), /Snapshot atualizado: 2 threads/);
    await close();
  }
});

test("limpeza do registro de envios: só o que passou de 14 dias, os 25 mais antigos por visita", async () => {
  const store = {};
  const day = 24 * 60;
  const two = (i) => String(i).padStart(2, "0");
  for (let i = 0; i < 30; i++) store["sent/velho" + two(i)] = { sid: "session_teste03xyz", text: "velha " + i, at: iso((20 + i) * day), run_at: iso((20 + i) * day), status: "scheduled" };
  for (let i = 0; i < 5; i++) store["sent/novo" + i] = { sid: "session_teste03xyz", text: "nova " + i, at: iso(60 + i), run_at: iso(60 + i), status: "scheduled" };
  const { page, errors, close } = await open({ store });
  await page.waitForFunction(() => window.__writes.filter((w) => w.startsWith("del:")).length >= 25);
  await page.waitForTimeout(400);
  const dels = (await page.evaluate(() => window.__writes)).filter((w) => w.startsWith("del:")).sort();
  assert.deepEqual(dels, Array.from({ length: 25 }, (_, i) => "del:sent/velho" + two(i + 5)), "apaga os 25 mais antigos e para");
  const left = await page.evaluate(() => Object.keys(window.__store).filter((k) => k.startsWith("sent/")).sort());
  assert.deepEqual(left, ["sent/novo0", "sent/novo1", "sent/novo2", "sent/novo3", "sent/novo4", "sent/velho00", "sent/velho01", "sent/velho02", "sent/velho03", "sent/velho04"]);
  assert.deepEqual(errors, []);
  await close();
});

test("limite de fixadas: no limite, fixar avisa e nada é gravado", async () => {
  const pins = Array.from({ length: 200 }, (_, i) => "session_fixada" + String(i).padStart(3, "0"));
  const { page, close } = await open({ store: { "deck/layout": { v: 1, columns: [{ id: "needs", type: "needs" }], pins, snippets: [] } } });
  await page.waitForFunction(() => document.querySelectorAll(".col").length === 1);
  await page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  await page.waitForSelector('.toast[data-tone="crit"]');
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /Limite de 200 threads fixadas/);
  assert.equal(await page.locator('.col[data-col="needs"] [data-act="pin"]').getAttribute("aria-pressed"), "false");
  await page.waitForTimeout(700);
  assert.deepEqual(await page.evaluate(() => window.__writes), []);
  await close();
});

test("envio em andamento: os destinatários mostram o progresso, e uma recarga não devolve quem já recebeu", async () => {
  const { page, errors, close } = await open({ hot: {} });
  await pickTwoAndSend(page, "Resumo, por favor.");
  const carried = async () => (await page.evaluate(() => window.__hotSnapshot())).recipients;
  assert.deepEqual(await chips(page), [["sending", false], ["pending", true]], "quem está sendo enviada não tem mais o X");
  /* No lugar do X aparece o sinal do estado, no mesmo botão: o destinatário não muda de largura. */
  const glyphs = () =>
    page.locator(".rcpt").evaluateAll((els) => els.map((e) => ["g-x", "g-spin", "g-ok"].filter((c) => getComputedStyle(e.querySelector("." + c)).display !== "none").join()));
  assert.deepEqual(await glyphs(), ["g-spin", "g-x"]);
  assert.match(await page.locator(".rcpt").first().getAttribute("title"), /enviando agora/);
  const labels = () => page.locator(".rcpt button").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
  assert.deepEqual(await labels(), ["“Thread travada” · enviando agora", "Tirar “Thread pronta” do envio"]);
  /* O sinal tem tamanho de verdade: não basta o elemento existir. */
  const signs = (cls) =>
    page.locator(".rcpt.locked ." + cls).evaluateAll((els) => els.filter((e) => getComputedStyle(e).display !== "none").map((e) => Math.round(Math.min(e.getBoundingClientRect().width, e.getBoundingClientRect().height))));
  const spin = await signs("g-spin");
  assert.ok(spin.length === 1 && spin[0] >= 8, "sinal de enviando com " + spin + " px");
  assert.ok(Number(await page.locator('.rcpt[data-state="pending"]').evaluate((e) => getComputedStyle(e).opacity)) < 1, "quem está na fila fica esmaecida");
  const widths = () => page.locator(".rcpt").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
  const before = await widths();
  assert.deepEqual(await carried(), ["session_teste03xyz"], "numa recarga agora, só quem ainda não recebeu volta");
  await page.waitForFunction(() => window.__calls.length === 2);
  assert.deepEqual(await chips(page), [["ok", false], ["sending", false]]);
  assert.deepEqual(await glyphs(), ["g-ok", "g-spin"]);
  assert.deepEqual(await labels(), ["“Thread travada” · mensagem agendada", "“Thread pronta” · enviando agora"]);
  const done = await signs("g-ok");
  assert.ok(done.length === 1 && done[0] >= 8, "sinal de enviada com " + done + " px");
  assert.notEqual(await page.locator('.rcpt[data-state="ok"]').evaluate((e) => getComputedStyle(e).boxShadow), "none", "quem já recebeu ganha o contorno verde");
  assert.deepEqual(await widths(), before, "a largura de cada destinatário não muda quando o X dá lugar ao sinal");
  assert.deepEqual(await carried(), []);
  await sendDone(page);
  assert.equal(await page.locator(".rcpt").count(), 0);
  assert.equal((await page.evaluate(() => window.__calls)).length, 2);
  assert.deepEqual(errors, []);
  await close();
});

test("recarga: destinatários guardados não passam por cima de um Responder recém-clicado", async () => {
  const { page, close } = await open({ hot: { recipients: ["session_teste03xyz"] } });
  assert.deepEqual(await page.locator(".rcpt > span").allTextContents(), ["Thread pronta"], "voltam junto com as threads, não depois");
  await page.locator('.col[data-col="needs"] [data-act="reply"]').click();
  await page.waitForTimeout(700);
  assert.deepEqual(await page.locator(".rcpt > span").allTextContents(), ["Thread travada"]);
  await close();
});

test("envio incerto: a marca no destinatário continua depois de juntar outra thread e de recarregar", async () => {
  const { page, close } = await open();
  await page.locator('.col[data-col="needs"] [data-act="reply"]').click();
  await page.fill("#draft", "Pode seguir.");
  await page.evaluate(() => (window.__failNext = { code: "upstream_error", message: "" }));
  await page.click("#btn-send");
  await page.waitForSelector('.rcpt[data-state="unknown"]');
  await page.locator('.col[data-col="review"] [data-act="pick"]').first().click();
  assert.deepEqual(await page.locator(".rcpt").evaluateAll((els) => els.map((e) => e.dataset.state || "")), ["unknown", ""]);
  assert.match(await page.locator(".rcpt").first().getAttribute("title"), /envio incerto: confira a thread antes de repetir/);
  const sent = await page.evaluate(() => Object.fromEntries(Object.entries(window.__store).filter(([k]) => k.startsWith("sent/"))));
  assert.equal(Object.keys(sent).length, 1);
  await close();
  /* Depois de recarregar, a marca vem do registro de envios. */
  const again = await open({ store: sent, hot: { draft: "Pode seguir.", recipients: ["session_teste01xyz"] } });
  await again.page.waitForSelector('.rcpt[data-state="unknown"]');
  assert.equal(await again.page.locator(".rcpt").count(), 1);
  await again.close();
});

test("banco para de responder no meio da sincronização: o botão volta ao normal, com aviso", async () => {
  const { page, close } = await open({ errorLate: { "deck/snapshot": 2500 } });
  await page.click("#btn-sync");
  await page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
  await page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /Parei de esperar a sincronização/);
  assert.match(await page.locator("#notice").textContent(), /parou de responder/);
  /* Com o banco parado, pedir de novo não dispara nada: não haveria como saber quando termina. */
  await page.click("#btn-sync");
  assert.equal((await page.evaluate(() => window.__calls)).length, 1);
  await close();
});

test("erro na leitura do arranjo depois de carregado: a mudança continua sendo salva, sem aviso falso", async () => {
  const { page, close } = await open({ errorLate: { "deck/layout": 300 } });
  await page.waitForTimeout(500);
  await page.locator('.col[data-col="needs"] [data-act="pin"]').click();
  await page.waitForFunction(() => ((window.__store["deck/layout"] || {}).pins || []).join() === "session_teste01xyz");
  assert.equal(await page.locator('.toast[data-tone="crit"]').count(), 0);
  await close();
});

test("clique no X que atravessa o fim de uma chamada ainda tira o destinatário", async () => {
  const { page, errors, close } = await open();
  await pickAndSend(page, 3, "Resumo, por favor.", 900);
  /* Botão apertado enquanto a primeira chamada está em andamento e solto depois que ela termina e a lista é redesenhada. */
  const x = page.locator('.rcpt[data-sid="session_teste03xyz"] [data-act="rcpt-del"]');
  const box = await press(page, x);
  await page.waitForFunction(() => window.__calls.length === 2);
  assert.deepEqual(await chips(page), [["ok", false], ["sending", false], ["pending", true]]);
  assert.deepEqual(await x.boundingBox(), box, "o X não sai do lugar quando outro destinatário muda de estado");
  await page.mouse.up();
  assert.equal(await page.locator(".rcpt").count(), 2);
  await sendDone(page);
  assert.deepEqual(await sentTo(page), SIDS.slice(0, 2), "a thread tirada não recebe");
  assert.match(await page.locator(".toast", { hasText: "Mensagem agendada" }).textContent(), /em 2 threads .*1 thread tirada da lista não recebeu/);
  assert.deepEqual(errors, []);
  await close();
});

test("clique em No envio no cartão que atravessa o fim de uma chamada ainda tira o destinatário", async () => {
  const { page, close } = await open();
  await pickAndSend(page, 3, "Resumo, por favor.", 900);
  await press(page, page.locator('.card[data-sid="session_teste03xyz"] [data-act="pick"]').first());
  /* A primeira chamada termina, o envio é registrado e o quadro é redesenhado com o botão ainda apertado. */
  await page.waitForFunction(() => window.__calls.length === 2 && !!document.querySelector('.card[data-sid="session_teste01xyz"] .sent'));
  await page.mouse.up();
  assert.equal(await page.locator(".rcpt").count(), 2);
  await sendDone(page);
  assert.deepEqual(await sentTo(page), SIDS.slice(0, 2));
  await close();
});

test("cartão que não mudou continua sendo o mesmo nó quando o quadro é redesenhado; o que mudou é refeito", async () => {
  const { page, close } = await open();
  const probes = () => page.locator('.col[data-col="review"] .card').evaluateAll((els) => els.map((e) => [e.querySelector(".card-title").textContent, e.probe || 0]));
  await page.locator('.col[data-col="review"] .card').evaluateAll((els) => els.forEach((e, i) => (e.probe = i + 1)));
  await page.evaluate(() => window.__setDoc("deck/snapshot", window.__store["deck/snapshot"]));
  await page.fill("#q", "a");
  await page.fill("#q", "");
  assert.deepEqual((await probes()).map((p) => p[1]), [1, 2], "mesma leitura, e filtro que não esconde nenhum dos dois: nenhum cartão é recriado");
  /* Filtro que esconde um dos cartões: o que continua à vista é o mesmo nó, e o outro volta quando o filtro sai. */
  await page.fill("#q", "pronta");
  assert.deepEqual(await probes(), [["Thread pronta", 1]]);
  await page.fill("#q", "");
  assert.deepEqual((await probes()).map((p) => p[0]), ["Thread pronta", '<img src=x onerror="window.__xss=1">']);
  assert.equal((await probes())[0][1], 1);
  await page.locator('.col[data-col="review"] .card').evaluateAll((els) => els.forEach((e, i) => (e.probe = i + 1)));
  /* Mudou o título de uma thread: só o cartão dela é refeito. */
  await page.evaluate(() => {
    const s = JSON.parse(JSON.stringify(window.__store["deck/snapshot"]));
    s.sessions[2].title = "Thread pronta, de novo";
    window.__setDoc("deck/snapshot", s);
  });
  await page.waitForFunction(() => /de novo/.test(document.querySelector('.col[data-col="review"]').textContent));
  assert.deepEqual(await probes(), [["Thread pronta, de novo", 0], ['<img src=x onerror="window.__xss=1">', 2]]);
  /* Juntar e fixar mudam o cartão da própria thread. */
  await page.locator('.col[data-col="review"] [data-act="pick"]').nth(1).click();
  assert.equal(await page.locator('.col[data-col="review"] [data-act="pick"]').nth(1).textContent(), "No envio");
  await page.locator('.col[data-col="review"] [data-act="pin"]').nth(1).click();
  assert.equal(await page.locator('.col[data-col="review"] [data-act="pin"]').nth(1).textContent(), "Fixada");
  /* O destinatário também é o mesmo nó quando a thread muda de nome, e passa a mostrar e anunciar o nome novo. */
  await page.locator(".rcpt").evaluate((e) => (e.probe = 7));
  await page.evaluate(() => {
    const s = JSON.parse(JSON.stringify(window.__store["deck/snapshot"]));
    s.sessions[4].title = "Outro nome";
    window.__setDoc("deck/snapshot", s);
  });
  await page.waitForFunction(() => document.querySelector(".rcpt-name").textContent === "Outro nome");
  assert.equal(await page.locator(".rcpt").evaluate((e) => e.probe), 7);
  assert.equal(await page.locator(".rcpt").getAttribute("title"), "Outro nome");
  assert.equal(await page.locator(".rcpt button").getAttribute("aria-label"), "Tirar “Outro nome” do envio");
  await close();
});

test("envio em andamento: tirar pelo teclado leva o foco ao vizinho, e o aviso conta todas as que ficaram de fora", async () => {
  const { page, close } = await open();
  await pickAndSend(page, 4, "Resumo, por favor.", 2500);
  const focused = () => page.evaluate(() => [document.activeElement.dataset.act || "", document.activeElement.dataset.sid || ""]);
  await page.locator('.rcpt[data-sid="session_teste02xyz"] [data-act="rcpt-del"]').focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await focused(), ["rcpt-del", "session_teste03xyz"], "o foco vai para quem ocupou o lugar da thread tirada");
  await page.keyboard.press("Enter");
  assert.deepEqual(await focused(), ["rcpt-del", "session_teste05xyz"]);
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.id), "draft", "só sobrou quem está recebendo: o foco vai para a mensagem");
  await sendDone(page);
  assert.deepEqual(await sentTo(page), SIDS.slice(0, 1));
  assert.match(await page.locator(".toast", { hasText: "Mensagem agendada" }).textContent(), /3 threads tiradas da lista não receberam/);
  await close();
});

test("envio em andamento: o foco continua no X de um destinatário quando os outros mudam de estado", async () => {
  const { page, close } = await open();
  await pickAndSend(page, 3, "Resumo, por favor.", 700);
  const x = page.locator('.rcpt[data-sid="session_teste03xyz"] [data-act="rcpt-del"]');
  await x.focus();
  await x.evaluate((el) => (el.probe = 1));
  await page.waitForFunction(() => window.__calls.length === 2);
  assert.deepEqual(await page.evaluate(() => [document.activeElement.dataset.sid, document.activeElement.probe]), ["session_teste03xyz", 1]);
  await sendDone(page);
  await close();
});

test("envio em andamento: quem já está recebendo não sai da lista, nem pelo cartão", async () => {
  const { page, close } = await open();
  await pickTwoAndSend(page, "Resumo, por favor.");
  await page.locator('.card[data-sid="session_teste01xyz"] [data-act="pick"]').first().click();
  assert.match(await page.locator(".toast").last().textContent(), /não dá mais para tirar deste envio/);
  /* O botão do destinatário está marcado como desativado, mas um clique nele chega à página do mesmo jeito. */
  await page.locator('.rcpt[data-sid="session_teste01xyz"] [data-act="rcpt-del"]').click({ force: true });
  assert.equal(await page.locator(".toast", { hasText: "não dá mais para tirar deste envio" }).count(), 2);
  assert.deepEqual(await chips(page), [["sending", false], ["pending", true]], "o destinatário continua na lista");
  assert.equal(await page.locator('.card[data-sid="session_teste01xyz"] [data-act="pick"]').first().textContent(), "No envio");
  await sendDone(page);
  assert.equal((await page.evaluate(() => window.__calls)).length, 2);
  assert.match(await page.locator(".toast", { hasText: "Mensagem agendada" }).textContent(), /em 2 threads · entra às \d\d:\d\d\.$/);
  await close();
});

test("envio que falha com destinatário tirado no meio: o aviso de erro também conta quem ficou de fora", async () => {
  const { page, close } = await open();
  await page.evaluate(() => (window.__failNext = { code: "tool_error", message: "nope" }));
  await pickTwoAndSend(page, "Resumo, por favor.");
  await page.locator('.rcpt[data-state="pending"] [data-act="rcpt-del"]').click();
  await sendDone(page);
  assert.match(await page.locator('.toast[data-tone="crit"]').textContent(), /recusou: nope\. 1 thread tirada da lista não recebeu\.$/);
  assert.equal(await page.inputValue("#draft"), "Resumo, por favor.");
  await close();
});

test("envio incerto: nova tentativa que falha não tira a marca, pelo compositor ou por atalho", async () => {
  const { page, close } = await open();
  await page.locator('.col[data-col="needs"] [data-act="reply"]').click();
  await page.fill("#draft", "Pode seguir.");
  await page.evaluate(() => (window.__failNext = { code: "upstream_error", message: "" }));
  await page.click("#btn-send");
  await page.waitForSelector('.rcpt[data-state="unknown"]');
  /* Nova tentativa pelo compositor falha de vez: continua sem se saber se a primeira chegou. Ninguém mexeu na lista. */
  await page.evaluate(() => (window.__failNext = { code: "tool_error", message: "nope" }));
  await page.click("#btn-send");
  await page.waitForFunction(() => window.__calls.length === 2);
  await sendDone(page);
  assert.deepEqual(await states(page), ["unknown"], "a falha definitiva da nova tentativa não esconde o envio incerto");
  assert.match(await page.locator(".rcpt").getAttribute("title"), /envio incerto: confira a thread antes de repetir/);
  assert.match((await sentLineOf(page, SIDS[0]))[0], /não enviada às/, "o cartão mostra o último envio, que foi a falha");
  /* Um atalho para a mesma thread também falha de vez: a marca fica. */
  await page.evaluate(() => (window.__failNext = { code: "tool_error", message: "nope" }));
  await page.locator(".snip").first().dragTo(page.locator('.col[data-col="needs"] .card').first());
  await page.waitForFunction(() => window.__calls.length === 3, null, { timeout: 9000 });
  await page.waitForFunction(() => document.querySelectorAll(".toast[data-tone=crit]").length >= 3);
  assert.deepEqual(await states(page), ["unknown"]);
  await close();
});

test("envio incerto: um envio seguinte confirmado encerra a marca na hora, venha de outra aba ou de um atalho", async () => {
  const { page, close } = await open();
  await page.evaluate(() => (window.__failNext = [{ code: "upstream_error", message: "" }, { code: "upstream_error", message: "" }]));
  await pickTwoAndSend(page, "Pode seguir.");
  await sendDone(page);
  assert.deepEqual(await states(page), ["unknown", "unknown"]);
  /* Outra aba confirma um envio para a primeira thread: chega pelo registro, sem ninguém mexer na lista aqui. */
  await page.evaluate((d) => window.__setDoc("sent/outra", d), sentDoc(SIDS[0], "scheduled", Date.now() + 1000, "De outra aba"));
  await page.waitForFunction(() => !document.querySelector(".rcpt").dataset.state);
  assert.deepEqual(await states(page), ["", "unknown"]);
  /* Um atalho confirmado para a segunda, de novo sem mexer na lista. */
  await page.locator(".snip").first().dragTo(page.locator('.col[data-col="review"] .card').first());
  await page.waitForFunction(() => window.__calls.length === 3, null, { timeout: 9000 });
  await page.waitForFunction(() => !document.querySelectorAll(".rcpt")[1].dataset.state);
  assert.deepEqual(await states(page), ["", ""]);
  assert.doesNotMatch(await page.locator(".rcpt").nth(1).getAttribute("title"), /incerto/);
  await close();
});

test("registro de envio que o banco recusou continua valendo nesta visita", async () => {
  const { page, close } = await open();
  const stored = () => page.evaluate(() => Object.keys(window.__store).filter((k) => k.startsWith("sent/")).length);
  await page.locator('.col[data-col="needs"] [data-act="reply"]').click();
  await page.fill("#draft", "Pode seguir.");
  /* Envio incerto, e o banco demora e depois recusa a gravação do registro. O envio aparece na hora, sem esperar o banco. */
  await page.evaluate(() => ((window.__failNext = { code: "upstream_error", message: "" }), (window.__failAdd = 1), (window.__addDelay = 700)));
  await page.click("#btn-send");
  await sendDone(page);
  assert.deepEqual(await states(page), ["unknown"]);
  assert.match((await sentLineOf(page, SIDS[0]))[0], /envio incerto às/);
  await page.waitForTimeout(900);
  await page.evaluate(() => (window.__addDelay = 0));
  assert.equal(await stored(), 0);
  assert.deepEqual(await states(page), ["unknown"]);
  /* Chega outro registro (um envio feito em outra aba): a coleção é relida, e o envio incerto não some daqui. */
  await page.evaluate((d) => window.__setDoc("sent/outra", d), sentDoc(SIDS[2], "scheduled", Date.now(), "De outra aba"));
  await page.waitForFunction((sid) => !!document.querySelector('.card[data-sid="' + sid + '"] .sent'), SIDS[2]);
  assert.deepEqual(await states(page), ["unknown"]);
  assert.match((await sentLineOf(page, SIDS[0]))[0], /envio incerto às/);
  /* Nova tentativa confirmada, com o registro recusado de novo (desta vez ele chega a aparecer como gravação
     pendente antes de ser desfeito): a marca termina e não volta na leitura seguinte. */
  await page.evaluate(() => ((window.__failAdd = 1), (window.__failAddLate = true)));
  await page.click("#btn-send");
  await sendDone(page);
  assert.equal(await page.locator(".rcpt").count(), 0);
  assert.equal(await stored(), 1);
  assert.match((await sentLineOf(page, SIDS[0]))[0], /agendada para/);
  await page.locator('.col[data-col="needs"] [data-act="reply"]').click();
  assert.deepEqual(await states(page), [""]);
  await page.evaluate((d) => window.__setDoc("sent/outra2", d), sentDoc(SIDS[2], "scheduled", Date.now() + 5, "Mais uma"));
  await page.waitForFunction((sid) => /Mais uma/.test(document.querySelector('.card[data-sid="' + sid + '"] .sent').textContent), SIDS[2]);
  assert.deepEqual(await states(page), [""]);
  assert.match((await sentLineOf(page, SIDS[0]))[0], /agendada para/);
  await close();
});

test("marcas de envio valem 12 horas, também com a página parada", async () => {
  const min = 60e3;
  const store = { "sent/a": sentDoc(SIDS[0], "unknown", Date.now() - (12 * 60 - 2) * min), "sent/b": sentDoc(SIDS[2], "unknown", Date.now() - (12 * 60 + 2) * min) };
  const { page, close } = await open({ clock: true, store, hot: { recipients: [SIDS[0], SIDS[2]] } });
  await page.waitForFunction(() => document.querySelectorAll(".rcpt").length === 2 && !!document.querySelector(".card .sent"));
  assert.deepEqual(await states(page), ["unknown", ""], "11 h 58 min ainda marca; 12 h 02 min não");
  assert.match((await sentLineOf(page, SIDS[0]))[0], /envio incerto às/);
  assert.deepEqual(await sentLineOf(page, SIDS[2]), []);
  /* A página fica parada e o primeiro envio também passa das 12 horas: sai sozinho, sem ninguém mexer em nada. */
  await page.clock.runFor(3 * min);
  assert.deepEqual(await states(page), ["", ""]);
  assert.deepEqual(await sentLineOf(page, SIDS[0]), []);
  await close();
});

test("envio confirmado depois de um incerto com horário adiantado (outro aparelho) encerra a marca", async () => {
  const ahead = Date.now() + 5 * 60e3;
  const { page, close } = await open({ store: { "sent/a": sentDoc(SIDS[0], "unknown", ahead) }, hot: { draft: "Pode seguir.", recipients: [SIDS[0]] } });
  await page.waitForSelector('.rcpt[data-state="unknown"]');
  await page.click("#btn-send");
  await sendDone(page);
  assert.match((await sentLineOf(page, SIDS[0]))[0], /agendada para/, "o último envio é o confirmado, mesmo com o relógio do outro aparelho adiantado");
  await page.locator('.col[data-col="needs"] [data-act="reply"]').click();
  assert.deepEqual(await states(page), [""]);
  const ats = await page.evaluate(() => Object.entries(window.__store).filter(([k]) => k.startsWith("sent/")).map(([, v]) => [v.status, Date.parse(v.at)]));
  assert.ok(ats.find((x) => x[0] === "scheduled")[1] > ahead, "o registro novo fica depois do último conhecido para a thread");
  await close();
});

test("segundo envio para a mesma thread: o cartão passa a mostrar o texto do último", async () => {
  const { page, close } = await open();
  for (const text of ["Primeira mensagem.", "Segunda mensagem."]) {
    await page.locator('.col[data-col="needs"] [data-act="reply"]').click();
    await page.fill("#draft", text);
    await page.click("#btn-send");
    await page.waitForFunction((t) => (document.querySelector('.col[data-col="needs"] .sent') || {}).textContent.includes(t), text);
    await sendDone(page);
  }
  const line = (await sentLineOf(page, SIDS[0]))[0];
  assert.match(line, /agendada para \d\d:\d\dSegunda mensagem\.$/);
  /* Um terceiro envio, feito em outra aba, chega só pelo registro: nada mais muda no cartão além do texto. */
  await page.evaluate((d) => window.__setDoc("sent/outra", d), sentDoc(SIDS[0], "scheduled", Date.now() + 2000, "Terceira, de outra aba."));
  await page.waitForFunction(() => /Terceira, de outra aba\.$/.test(document.querySelector('.col[data-col="needs"] .sent').textContent), null, { timeout: 5000 });
  await close();
});

test("Fixadas: reordenar por arrasto, ou por mudança vinda de outra aba, move os mesmos cartões", async () => {
  const layout = { v: 1, columns: [{ id: "pinned", type: "pinned" }], pins: SIDS.slice(0, 3), snippets: [] };
  const { page, close } = await open({ store: { "deck/layout": layout } });
  await page.waitForFunction(() => document.querySelectorAll('.col[data-col="pinned"] .card').length === 3);
  const cards = page.locator('.col[data-col="pinned"] .card');
  await cards.evaluateAll((els) => els.forEach((e, i) => (e.probe = i + 1)));
  const order = () => cards.evaluateAll((els) => els.map((e) => [e.dataset.sid, e.probe || 0]));
  /* A terceira solta em cima da primeira entra antes dela. */
  await cards.nth(2).dragTo(cards.nth(0));
  assert.deepEqual(await order(), [[SIDS[2], 3], [SIDS[0], 1], [SIDS[1], 2]]);
  await page.waitForFunction(() => window.__writes.includes("deck/layout"));
  assert.deepEqual(await page.evaluate(() => window.__store["deck/layout"].pins), [SIDS[2], SIDS[0], SIDS[1]]);
  /* Outra aba inverte a ordem. */
  await page.evaluate((l) => window.__setDoc("deck/layout", l), { ...layout, pins: [SIDS[1], SIDS[0], SIDS[2]] });
  assert.deepEqual(await order(), [[SIDS[1], 2], [SIDS[0], 1], [SIDS[2], 3]]);
  await close();
});

test("envio em andamento: quem já recebeu também não sai, e Enter num destinatário travado não muda nada", async () => {
  const { page, close } = await open();
  await pickAndSend(page, 3, "Resumo, por favor.", 1800);
  await page.waitForFunction(() => window.__calls.length === 2);
  const refused = () => page.locator(".toast", { hasText: "não dá mais para tirar deste envio" }).count();
  const now = [["ok", false], ["sending", false], ["pending", true]];
  /* A primeira já recebeu: o botão No envio do cartão dela só avisa. */
  await page.locator(`.card[data-sid="${SIDS[0]}"] [data-act="pick"]`).first().click();
  assert.equal(await refused(), 1);
  assert.deepEqual(await chips(page), now);
  /* Enter no destinatário que está recebendo: avisa, e o foco e a lista ficam como estavam. */
  await page.locator(`.rcpt[data-sid="${SIDS[1]}"] [data-act="rcpt-del"]`).focus();
  await page.keyboard.press("Enter");
  assert.equal(await refused(), 2);
  assert.deepEqual(await focused(page), ["rcpt-del", SIDS[1]]);
  assert.deepEqual(await chips(page), now);
  await sendDone(page);
  assert.deepEqual(await sentTo(page), SIDS.slice(0, 3));
  await close();
});

test("tirar destinatário pelo teclado: o foco vai para o seguinte e, sem ele, para o anterior", async () => {
  const { page, close } = await open();
  await pick(page, 4);
  await page.locator(`.rcpt[data-sid="${SIDS[1]}"] [data-act="rcpt-del"]`).focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await focused(page), ["rcpt-del", SIDS[2]], "tirou uma do meio: vai para a seguinte");
  await page.locator(`.rcpt[data-sid="${SIDS[3]}"] [data-act="rcpt-del"]`).focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await focused(page), ["rcpt-del", SIDS[2]], "tirou a última: vai para a anterior mais próxima");
  await page.keyboard.press("Enter");
  assert.deepEqual(await focused(page), ["rcpt-del", SIDS[0]]);
  await page.keyboard.press("Enter");
  assert.deepEqual(await focused(page), ["draft", ""]);
  await close();
});

test("envio com uma confirmada, uma que falha e uma tirada: só o aviso de sucesso conta quem ficou de fora", async () => {
  const { page, close } = await open();
  await page.evaluate(() => (window.__failNext = [null, { code: "tool_error", message: "nope" }]));
  await pickAndSend(page, 3, "Resumo, por favor.", 700);
  await page.locator(`.rcpt[data-sid="${SIDS[2]}"] [data-act="rcpt-del"]`).click();
  await sendDone(page);
  assert.match(await page.locator(".toast", { hasText: "Mensagem agendada" }).textContent(), /entra às \d\d:\d\d\. 1 thread tirada da lista não recebeu\.$/);
  const crit = await page.locator('.toast[data-tone="crit"]').textContent();
  assert.match(crit, /recusou: nope$/);
  assert.deepEqual(await sentTo(page), SIDS.slice(0, 2));
  await close();
});

test("Desfazer de coluna removida funciona depois de adicionar coluna, com o eco do próprio salvamento no meio", async () => {
  const { page, close } = await open();
  const saved = () => page.evaluate(() => ((window.__store["deck/layout"] || {}).columns || []).map((c) => c.id));
  const start = await colOrder(page);
  await page.click("#btn-addcol");
  await page.getByRole("menuitem", { name: /Com erro/ }).click();
  await page.waitForFunction(() => ((window.__store["deck/layout"] || {}).columns || []).some((c) => c.id === "bucket-failed"));
  await page.locator('.col[data-col="done"] .col-head .icon-btn').click();
  await page.getByRole("menuitem", { name: /Remover coluna/ }).click();
  await page.waitForFunction(() => !window.__store["deck/layout"].columns.some((c) => c.id === "done"));
  /* O banco confirma a gravação da própria página com mais uma entrega do mesmo documento. */
  await page.evaluate(() => window.__setDoc("deck/layout", window.__store["deck/layout"]));
  await page.locator(".toast", { hasText: "Coluna removida" }).getByRole("button", { name: "Desfazer" }).click();
  assert.deepEqual(await colOrder(page), start.concat(["bucket-failed"]), "ninguém mais mexeu no arranjo: o Desfazer vale");
  await page.waitForFunction(() => window.__store["deck/layout"].columns.some((c) => c.id === "done"));
  assert.deepEqual(await saved(), start.concat(["bucket-failed"]));
  assert.equal(await page.locator(".toast", { hasText: "não dá mais para desfazer" }).count(), 0);
  await close();
});

test("sincronizar antes de a configuração chegar de verdade: avisa que ainda está lendo e não dispara nada", async () => {
  /* Primeiro chega uma leitura vazia do cache; a do servidor, com a tarefa configurada, só depois. */
  let s = await open({ cacheFirst: ["deck/config"], delay: { "deck/config": 4000 } });
  await s.page.click("#btn-sync");
  assert.match(await s.page.locator(".toast").textContent(), /Ainda lendo a configuração da sincronização/);
  assert.equal((await s.page.evaluate(() => window.__calls)).length, 0);
  await s.close();
  /* O próprio banco ainda não foi entregue à página. */
  s = await open({ useDelay: 3000, wait: false });
  await s.page.waitForSelector("#btn-sync");
  await s.page.click("#btn-sync");
  assert.match(await s.page.locator(".toast").textContent(), /Ainda lendo a configuração da sincronização/);
  await s.close();
});

test("sincronizar clicado antes da leitura do servidor: essa leitura é o ponto de partida, não o resultado", async () => {
  const syncing = (page) => page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
  const fresh = () => ({ ...snapshot(), synced_at: new Date().toISOString(), sessions: snapshot().sessions.slice(0, 2) });
  /* Na tela, a cópia em cache de 5 horas atrás; a do servidor, de 2 minutos atrás, chega 1,5 s depois do clique. */
  let s = await open({ cacheData: { "deck/snapshot": { ...snapshot(), synced_at: iso(300), sessions: snapshot().sessions.slice(0, 3) } }, delay: { "deck/snapshot": 1500 } });
  assert.match(await s.page.locator("#live-age").textContent(), /há 5 h/);
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.waitForFunction(() => document.querySelectorAll('.col[data-col="review"] .card').length === 2); /* chegou a cópia do servidor */
  await s.page.waitForTimeout(150);
  assert.match(await s.page.locator("#btn-sync").textContent(), /Sincronizando/);
  assert.equal(await s.page.locator(".toast", { hasText: "Snapshot atualizado" }).count(), 0);
  /* A mesma leitura do servidor, entregue de novo, continua sendo o ponto de partida. */
  await s.page.evaluate(() => window.__setDoc("deck/snapshot", window.__store["deck/snapshot"]));
  await s.page.waitForTimeout(150);
  assert.match(await s.page.locator("#btn-sync").textContent(), /Sincronizando/);
  assert.equal(await s.page.locator(".toast", { hasText: "Snapshot atualizado" }).count(), 0);
  await s.page.evaluate((d) => window.__setDoc("deck/snapshot", d), fresh());
  await s.page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  assert.match(await s.page.locator(".toast").last().textContent(), /Snapshot atualizado: 2 threads/);
  await s.close();
  /* Sem cache nenhum: o clique vem antes de qualquer snapshot. */
  s = await open({ delay: { "deck/snapshot": 1500 }, wait: false });
  await s.page.waitForFunction(() => window.claude && document.getElementById("btn-sync"));
  await s.page.waitForTimeout(300);
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.waitForSelector(".card");
  await s.page.waitForTimeout(200);
  assert.match(await s.page.locator("#btn-sync").textContent(), /Sincronizando/);
  await s.page.evaluate((d) => window.__setDoc("deck/snapshot", d), fresh());
  await s.page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  await s.close();
});

test("sincronizar clicado logo ao abrir: se a primeira leitura do servidor já é o resultado, a espera termina", async () => {
  /* O servidor guarda o mesmo que o cache e não entrega mais nada até o snapshot mudar. */
  const old = { ...snapshot(), synced_at: iso(300) };
  const { page, close } = await open({ store: { "deck/snapshot": old }, cacheData: { "deck/snapshot": old }, delay: { "deck/snapshot": 10 * 60e3 } });
  await page.click("#btn-sync");
  await page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
  await page.waitForTimeout(300);
  await page.evaluate((d) => window.__setDoc("deck/snapshot", d), { ...snapshot(), synced_at: new Date().toISOString(), sessions: snapshot().sessions.slice(0, 2) });
  await page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  assert.match(await page.locator(".toast").last().textContent(), /Snapshot atualizado: 2 threads/);
  await close();
});

test("sincronizar só com o cache na tela: leitura velha do servidor é ponto de partida nos primeiros 30 s da visita; depois vale a regra normal", async () => {
  const old = { ...snapshot(), synced_at: iso(300), sessions: snapshot().sessions.slice(0, 3) };
  const syncing = (page) => page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
  /* Clique logo ao abrir; a leitura do servidor (snapshot de 2 minutos antes) só chega 45 s depois. */
  let s = await open({ clock: true, cacheData: { "deck/snapshot": old }, delay: { "deck/snapshot": 45e3 } });
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.clock.runFor(46e3);
  assert.equal(await s.page.locator('.col[data-col="review"] .card').count(), 2, "a leitura do servidor chegou");
  assert.match(await s.page.locator("#btn-sync").textContent(), /Sincronizando/);
  assert.equal(await s.page.locator(".toast", { hasText: "Snapshot atualizado" }).count(), 0);
  await s.close();
  /* Clique feito com a página aberta há mais de 30 s: o cache já é tido como o que o servidor guarda. */
  s = await open({ clock: true, cacheData: { "deck/snapshot": old }, delay: { "deck/snapshot": 10 * 60e3 } });
  await s.page.clock.runFor(31e3);
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.evaluate((d) => window.__setDoc("deck/snapshot", d), snapshot());
  await s.page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  assert.match(await s.page.locator(".toast").last().textContent(), /Snapshot atualizado: 5 threads/);
  await s.close();
});

test("botão de cartão que o quadro empurra com o ponteiro apertado: o clique vale para o botão apertado", async () => {
  const { page, errors, close } = await open();
  const [up, other, low] = [SIDS[2], SIDS[0], SIDS[3]]; /* na coluna Para revisar, a terceira fica acima da quarta */
  for (const sid of [up, other, low]) await page.locator(`.card[data-sid="${sid}"] [data-act="pick"]`).first().click();
  await page.fill("#draft", "Resumo, por favor.");
  await page.evaluate(() => (window.__delay = 900));
  await page.click("#btn-send");
  await page.waitForFunction(() => window.__calls.length === 1);
  const btn = page.locator(`.col[data-col="review"] .card[data-sid="${low}"] [data-act="pick"]`);
  const box = await press(page, btn);
  /* A chamada da thread de cima termina: o cartão dela ganha a linha do envio e empurra o de baixo, com o botão apertado. */
  await page.waitForFunction((sid) => window.__calls.length === 2 && !!document.querySelector(`.col[data-col="review"] .card[data-sid="${sid}"] .sent`), up);
  assert.ok((await btn.boundingBox()).y - box.y > box.height, "o botão saiu de baixo do ponteiro");
  await page.mouse.up();
  assert.deepEqual(await page.locator(".rcpt").evaluateAll((els) => els.map((e) => e.dataset.sid)), [up, other]);
  await sendDone(page);
  assert.deepEqual(await sentTo(page), [up, other], "a thread tirada não recebe");
  assert.match(await page.locator(".toast", { hasText: "Mensagem agendada" }).textContent(), /em 2 threads .*1 thread tirada da lista não recebeu/);
  /* O mesmo num toque: o clique é entregue ao que está debaixo do dedo depois que o quadro andou. E o contrário:
     ponteiro que saiu do lugar entre apertar e soltar não vale como clique no botão. */
  const tap = (dx) =>
    page.evaluate(
      ([sid, shift]) => {
        const card = document.querySelector(`.col[data-col="review"] .card[data-sid="${sid}"]`);
        const b = card.querySelector('[data-act="pick"]').getBoundingClientRect();
        const at = { bubbles: true, clientX: b.left + b.width / 2, clientY: b.top + b.height / 2 };
        card.querySelector('[data-act="pick"]').dispatchEvent(new PointerEvent("pointerdown", at));
        card.querySelector(".card-title").dispatchEvent(new MouseEvent("click", { ...at, detail: 1, clientX: at.clientX + shift }));
        return [...document.querySelectorAll(".rcpt")].map((e) => e.dataset.sid);
      },
      [low, dx],
    );
  assert.deepEqual(await tap(40), [], "ponteiro que andou 40 px: nada");
  assert.deepEqual(await tap(0), [low], "ponteiro parado: vale o botão apertado");
  /* Um aperto que não virou clique não sobra para o clique seguinte, feito pelo teclado em outro botão, nem
     quando o clique do teclado informa a mesma posição do aperto. */
  const byKeyboard = page.locator('.col[data-col="needs"] [data-act="pick"]');
  await page.evaluate(() => document.addEventListener("click", (e) => (window.__lastClick = [e.detail, e.clientX, e.clientY]), true));
  await byKeyboard.focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.locator(".rcpt").evaluateAll((els) => els.map((e) => e.dataset.sid)), [low, other]);
  const [detail, x, y] = await page.evaluate(() => window.__lastClick);
  assert.equal(detail, 0, "clique vindo do teclado");
  await page.evaluate(
    ([sid, cx, cy]) => document.querySelector(`.col[data-col="review"] .card[data-sid="${sid}"] [data-act="pick"]`).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: cx, clientY: cy })),
    [low, x, y],
  );
  await byKeyboard.focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.locator(".rcpt").evaluateAll((els) => els.map((e) => e.dataset.sid)), [low], "o Enter vale para o botão em foco");
  assert.deepEqual(errors, []);
  await close();
});

test("envio que passa das 12 horas enquanto o banco confirma outro registro também sai sozinho", async () => {
  const t0 = Date.now();
  /* Um envio incerto de quase 12 horas atrás: passa do prazo 45 s depois de a página abrir. */
  const store = { "sent/a": sentDoc(SIDS[2], "unknown", t0 - 12 * 3600e3 + 45e3) };
  const { page, close } = await open({ clock: t0, store, hot: { draft: "Pode seguir.", recipients: [SIDS[0]] } });
  await page.waitForFunction(() => document.querySelectorAll(".rcpt").length === 1 && !!document.querySelector(".card .sent"));
  /* O banco mostra a escrita na hora e confirma 2,5 s depois, sem entregar a coleção de novo. O envio é registrado
     1,5 s antes do prazo do envio antigo, e a confirmação chega 1 s depois dele, antes do relógio de 20 s. */
  await page.clock.pauseAt(t0 + 43.5e3);
  await page.evaluate(() => ((window.__addLocal = true), (window.__addDelay = 2500)));
  await page.click("#btn-send");
  await page.waitForFunction(() => window.__calls.length === 1 && !!document.querySelector('.col[data-col="needs"] .sent'));
  assert.match((await sentLineOf(page, SIDS[2]))[0], /envio incerto às/, "ainda dentro das 12 horas");
  await page.clock.runFor(3e3);
  await page.clock.runFor(20e3);
  assert.deepEqual(await sentLineOf(page, SIDS[2]), [], "passou das 12 horas com a página parada");
  assert.match((await sentLineOf(page, SIDS[0]))[0], /agendada para/);
  await close();
});

test("sincronizar sem nada na tela: a primeira leitura é o ponto de partida, a qualquer hora da visita e venha de onde vier", async () => {
  const syncing = (page) => page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
  const waitingStill = async (page) => {
    assert.match(await page.locator("#btn-sync").textContent(), /Sincronizando/);
    assert.equal(await page.locator(".toast", { hasText: "Snapshot atualizado" }).count(), 0);
  };
  const result = (page) => page.evaluate((d) => window.__setDoc("deck/snapshot", { ...d, synced_at: new Date().toISOString() }), { ...snapshot(), sessions: snapshot().sessions.slice(0, 2) });
  /* O snapshot demora 200 s para chegar e o clique vem aos 31 s, sem nada na tela: o que chega, quase 3 minutos
     depois do clique, é o snapshot gravado antes dele. */
  let s = await open({ clock: true, delay: { "deck/snapshot": 200e3 }, wait: false });
  await s.page.waitForFunction(() => window.claude && document.getElementById("btn-sync"));
  await s.page.clock.runFor(31e3);
  assert.equal(await s.page.locator(".card").count(), 0);
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.clock.runFor(170e3);
  await s.page.waitForSelector(".card");
  await waitingStill(s.page);
  await result(s.page);
  await s.page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  assert.match(await s.page.locator(".toast").last().textContent(), /Snapshot atualizado: 2 threads/);
  await s.close();
  /* A primeira leitura de todas vem do cache, depois do clique: é ponto de partida, e a do servidor, que chega em
     seguida com um snapshot mais novo mas anterior ao clique, também. */
  const old = { ...snapshot(), synced_at: iso(300), sessions: snapshot().sessions.slice(0, 3) };
  s = await open({ cacheData: { "deck/snapshot": old }, cacheDelay: { "deck/snapshot": 1200 }, delay: { "deck/snapshot": 2400 }, wait: false });
  await s.page.waitForFunction(() => window.claude && document.getElementById("btn-sync"));
  await s.page.waitForTimeout(300);
  assert.equal(await s.page.locator(".card").count(), 0);
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.waitForFunction(() => document.querySelectorAll('.col[data-col="review"] .card').length === 1); /* chegou a cópia em cache */
  await waitingStill(s.page);
  await s.page.waitForFunction(() => document.querySelectorAll('.col[data-col="review"] .card').length === 2); /* chegou a do servidor */
  await s.page.waitForTimeout(150);
  await waitingStill(s.page);
  await result(s.page);
  await s.page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  await s.close();
});

test("sincronizar logo ao abrir num aparelho de relógio adiantado: o resultado que chega minutos depois termina a espera", async () => {
  /* O relógio da página está 10 minutos à frente do de quem grava o snapshot. O servidor guarda o mesmo que o
     cache e só entrega alguma coisa quando o snapshot muda: a primeira leitura do servidor é o próprio resultado,
     com um horário que, por este relógio, é anterior ao clique. */
  const old = { ...snapshot(), synced_at: iso(300) };
  const { page, close } = await open({ clock: Date.now() + 10 * 60e3, store: { "deck/snapshot": old }, cacheData: { "deck/snapshot": old }, delay: { "deck/snapshot": 3600e3 } });
  await page.click("#btn-sync");
  await page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
  await page.clock.runFor(6 * 60e3);
  assert.match(await page.locator("#btn-sync").textContent(), /Sincronizando/);
  await page.evaluate((d) => window.__setDoc("deck/snapshot", d), { ...snapshot(), synced_at: new Date(Date.now() + 6 * 60e3).toISOString(), sessions: snapshot().sessions.slice(0, 2) });
  await page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  assert.match(await page.locator(".toast").last().textContent(), /Snapshot atualizado: 2 threads/);
  await close();
});

test("sincronizar: snapshot novo com horário anterior ao clique termina a espera quando a leitura do servidor já chegou", async () => {
  const syncing = (page) => page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
  const done = async (page) => {
    await page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar", null, { timeout: 4000 });
    assert.match(await page.locator(".toast").last().textContent(), /Snapshot atualizado: 2 threads/);
  };
  /* Gravado 1 minuto antes do clique pelo relógio deste aparelho (adiantado), e mais novo que o da tela (2 minutos). */
  const result = () => ({ ...snapshot(), synced_at: iso(1), sessions: snapshot().sessions.slice(0, 2) });
  /* Clique antes da leitura do servidor: ela vira o ponto de partida, e a espera provisória acaba ali. */
  let s = await open({ cacheData: { "deck/snapshot": { ...snapshot(), synced_at: iso(300), sessions: snapshot().sessions.slice(0, 3) } }, delay: { "deck/snapshot": 1200 } });
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.waitForFunction(() => document.querySelectorAll('.col[data-col="review"] .card').length === 2);
  await s.page.waitForTimeout(150);
  assert.match(await s.page.locator("#btn-sync").textContent(), /Sincronizando/);
  await s.page.evaluate((d) => window.__setDoc("deck/snapshot", d), result());
  await done(s.page);
  await s.close();
  /* Clique com a leitura do servidor já na tela, ainda nos primeiros 30 s da visita: a espera nunca é provisória. */
  s = await open();
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.evaluate((d) => window.__setDoc("deck/snapshot", d), result());
  await done(s.page);
  await s.close();
});

test("sincronizar aos 20 s da visita só com o cache na tela: a leitura velha do servidor ainda é ponto de partida", async () => {
  const old = { ...snapshot(), synced_at: iso(300), sessions: snapshot().sessions.slice(0, 3) };
  const { page, close } = await open({ clock: true, cacheData: { "deck/snapshot": old }, delay: { "deck/snapshot": 28e3 } });
  await page.clock.runFor(20e3);
  assert.equal(await page.locator('.col[data-col="review"] .card').count(), 1, "só o cache na tela");
  await page.click("#btn-sync");
  await page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
  await page.clock.runFor(9e3);
  assert.equal(await page.locator('.col[data-col="review"] .card').count(), 2, "a leitura do servidor chegou");
  assert.match(await page.locator("#btn-sync").textContent(), /Sincronizando/);
  assert.equal(await page.locator(".toast", { hasText: "Snapshot atualizado" }).count(), 0);
  await close();
});

test("tentativa depois de um registro com horário adiantado: o cartão mostra a hora deste aparelho, e o horário de outra thread não interfere", async () => {
  const ahead = Date.now() + 2 * 3600e3;
  /* Outro aparelho, com o relógio 2 horas adiantado, registrou um envio incerto para a primeira thread e um envio para a terceira. */
  const store = { "sent/a": sentDoc(SIDS[0], "unknown", ahead), "sent/b": sentDoc(SIDS[2], "scheduled", ahead + 3600e3) };
  const { page, close } = await open({ store, hot: { draft: "De novo.", recipients: [SIDS[0]] } });
  await page.waitForSelector('.rcpt[data-state="unknown"]');
  const clock = (t) => page.evaluate((x) => window.DeckCore.clock(x), t);
  const attempt = async (fail, label) => {
    const from = Date.now();
    await page.evaluate((e) => (window.__failNext = e), fail);
    await page.click("#btn-send");
    await sendDone(page);
    const line = (await sentLineOf(page, SIDS[0]))[0];
    const shown = (new RegExp(label + " às (\\d\\d:\\d\\d)").exec(line) || [])[1];
    assert.ok([await clock(from), await clock(Date.now())].includes(shown), label + ": mostra a hora da tentativa, não a do outro aparelho (" + line + ")");
  };
  await attempt({ code: "upstream_error", message: "" }, "envio incerto");
  await attempt({ code: "tool_error", message: "nope" }, "não enviada");
  const docs = () => page.evaluate(() => Object.entries(window.__store).filter(([k]) => /^sent\/auto/.test(k)).map(([, v]) => v));
  let mine = await docs();
  assert.equal(mine.length, 2);
  for (const d of mine) {
    assert.ok(Date.parse(d.at) > ahead, "a chave de ordem fica depois do último registro conhecido para a thread");
    assert.ok(Math.abs(Date.parse(d.sent_at) - Date.now()) < 30e3, "o horário guardado para mostrar é o de verdade");
  }
  /* Registro lido do banco (uma tentativa feita em outra aba, 3 horas atrás): a linha mostra o horário guardado
     para mostrar, não a chave de ordem. */
  const real = Date.now() - 3 * 3600e3;
  await page.evaluate((d) => window.__setDoc("sent/outra", d), { ...sentDoc(SIDS[0], "failed", ahead + 60e3, "De outra aba"), sent_at: new Date(real).toISOString() });
  await page.waitForFunction(() => /De outra aba$/.test(document.querySelector('.col[data-col="needs"] .sent').textContent));
  assert.equal(/não enviada às (\d\d:\d\d)/.exec((await sentLineOf(page, SIDS[0]))[0])[1], await clock(real));
  /* Envio para uma thread sem registro nenhum: o horário adiantado da terceira thread não passa para ela. */
  await page.locator('.col[data-col="working"] [data-act="reply"]').click();
  await page.fill("#draft", "Tudo certo?");
  await page.click("#btn-send");
  await sendDone(page);
  mine = (await docs()).filter((d) => d.sid === SIDS[1]);
  assert.equal(mine.length, 1);
  assert.ok(Math.abs(Date.parse(mine[0].at) - Date.now()) < 30e3, "sem registro anterior, a chave de ordem é a hora do envio");
  await close();
});

test("registro novo não fica escondido atrás de um mais antigo da mesma thread enquanto o banco não confirma", async () => {
  const store = { "sent/a": sentDoc(SIDS[0], "scheduled", Date.now() - 3600e3, "Antiga.") };
  const { page, close } = await open({ store, hot: { draft: "Nova.", recipients: [SIDS[0]] } });
  const shows = (re, ms) => page.waitForFunction((src) => new RegExp(src).test((document.querySelector('.col[data-col="needs"] .sent') || {}).textContent || ""), re, { timeout: ms });
  await shows("Antiga\\.$", 5000);
  await page.evaluate(() => (window.__addDelay = 5000)); /* o banco leva 5 s para aceitar o registro novo */
  await page.click("#btn-send");
  await shows("Nova\\.$", 3000);
  assert.equal(await page.evaluate(() => Object.keys(window.__store).filter((k) => k.startsWith("sent/")).length), 1, "o banco ainda não tem o registro novo");
  await close();
});

test("envio para várias threads com o banco lento: o cartão de quem já recebeu mostra o envio antes de o resto terminar", async () => {
  const { page, close } = await open();
  await page.evaluate(() => (window.__addDelay = 20e3));
  await pick(page, 1);
  assert.equal(await page.locator("#rcpts").textContent(), "Thread travada", "com destinatário na caixa, a dica sai");
  await pick(page, 0);
  for (const sid of SIDS.slice(1, 3)) await page.locator(`.card[data-sid="${sid}"] [data-act="pick"]`).first().click();
  await page.fill("#draft", "Resumo, por favor.");
  await page.evaluate(() => (window.__delay = 900));
  await page.click("#btn-send");
  await page.waitForFunction(() => window.__calls.length === 2);
  assert.match((await sentLineOf(page, SIDS[0]))[0], /agendada para/, "a primeira thread já mostra o envio com a segunda chamada em andamento");
  assert.equal(await page.evaluate(() => Object.keys(window.__store).filter((k) => k.startsWith("sent/")).length), 0);
  await close();
});

test("envio incerto com destinatário tirado no meio: um ponto só antes da contagem", async () => {
  const { page, close } = await open();
  await page.evaluate(() => (window.__failNext = { code: "upstream_error", message: "" }));
  await pickTwoAndSend(page, "Resumo, por favor.");
  await page.locator('.rcpt[data-state="pending"] [data-act="rcpt-del"]').click();
  await sendDone(page);
  const text = await page.locator('.toast[data-tone="crit"]').textContent();
  assert.match(text, /[^.]\. 1 thread tirada da lista não recebeu\.$/);
  assert.doesNotMatch(text, /\.\./);
  await close();
});

test("envio em andamento: registro incerto vindo de outra aba não muda o estado de quem este envio já entregou", async () => {
  const { page, close } = await open();
  await pickAndSend(page, 3, "Resumo, por favor.", 900);
  await page.waitForFunction(() => window.__calls.length === 2);
  await page.evaluate((d) => window.__setDoc("sent/outra", d), sentDoc(SIDS[0], "unknown", Date.now() + 60e3, "De outra aba"));
  await page.waitForFunction((sid) => /De outra aba/.test((document.querySelector('.card[data-sid="' + sid + '"] .sent') || {}).textContent || ""), SIDS[0]);
  assert.deepEqual((await chips(page))[0], ["ok", false]);
  await sendDone(page);
  assert.deepEqual(await sentTo(page), SIDS.slice(0, 3));
  await close();
});

test("sincronizar sem resultado em 15 minutos: erro com o quadro na tela; sem acusar falha quando a espera começou sem nada na tela", async () => {
  const syncing = (page) => page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
  const idle = (page) => page.waitForFunction(() => document.getElementById("btn-sync").textContent === "Sincronizar");
  /* Os avisos somem sozinhos: o teste guarda cada um que aparece, com o tom. */
  const record = (page) =>
    page.evaluate(() => {
      window.__toasts = [];
      new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => window.__toasts.push([n.textContent, n.dataset.tone || null])))).observe(document.getElementById("toasts"), { childList: true });
    });
  const toasts = (page) => page.evaluate(() => window.__toasts.splice(0));
  /* Com o quadro na tela e nenhum snapshot novo: a sincronização não respondeu. */
  let s = await open({ clock: true });
  await record(s.page);
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.clock.runFor(15 * 60e3 - 20e3);
  assert.match(await s.page.locator("#btn-sync").textContent(), /Sincronizando/);
  await s.page.clock.runFor(21e3);
  await idle(s.page);
  let seen = await toasts(s.page);
  assert.deepEqual(seen.filter((t) => /15 minutos/.test(t[0])), [["A sincronização não respondeu em 15 minutos. Peça “atualiza o deck” na conversa com o Claude.", "crit"]]);
  await s.close();
  /* Relógio da página 10 minutos adiantado, nada na tela, clique aos 40 s. A primeira leitura chega 6 minutos
     depois e já é o resultado, mas pelo relógio deste aparelho foi gravada antes do clique: vale como ponto de
     partida. O quadro mostra o snapshot novo, e o aviso dos 15 minutos não diz que a sincronização falhou. */
  s = await open({ clock: Date.now() + 10 * 60e3, delay: { "deck/snapshot": 3600e3 }, wait: false });
  await s.page.waitForFunction(() => window.claude && document.getElementById("btn-sync"));
  await record(s.page);
  await s.page.clock.runFor(40e3);
  assert.equal(await s.page.locator(".card").count(), 0);
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.clock.runFor(6 * 60e3);
  await s.page.evaluate((d) => window.__setDoc("deck/snapshot", d), { ...snapshot(), synced_at: new Date(Date.now() + 6 * 60e3).toISOString(), sessions: snapshot().sessions.slice(0, 2) });
  await s.page.waitForSelector(".card");
  await s.page.clock.runFor(9 * 60e3 - 20e3);
  assert.match(await s.page.locator("#btn-sync").textContent(), /Sincronizando/);
  await s.page.clock.runFor(21e3);
  await idle(s.page);
  seen = await toasts(s.page);
  assert.deepEqual(seen.filter((t) => /15 minutos|Snapshot atualizado|não respondeu/.test(t[0])), [["Nenhum snapshot mais novo chegou em 15 minutos. Se o quadro estiver desatualizado, peça “atualiza o deck” na conversa com o Claude.", null]]);
  /* A sincronização seguinte, já com o quadro na tela, volta a acusar a falta de resposta. */
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.clock.runFor(15 * 60e3 + 1e3);
  await idle(s.page);
  seen = await toasts(s.page);
  assert.deepEqual(seen.filter((t) => /15 minutos/.test(t[0])).map((t) => t[1]), ["crit"]);
  await s.close();
  /* Com a cópia em cache na tela, a leitura velha do servidor também vira ponto de partida, mas havia quadro
     antes: a falta de resposta é acusada. */
  s = await open({ clock: true, cacheData: { "deck/snapshot": { ...snapshot(), synced_at: iso(300), sessions: snapshot().sessions.slice(0, 3) } }, delay: { "deck/snapshot": 45e3 } });
  await record(s.page);
  await s.page.click("#btn-sync");
  await syncing(s.page);
  await s.page.clock.runFor(15 * 60e3 + 1e3);
  await idle(s.page);
  assert.equal(await s.page.locator('.col[data-col="review"] .card').count(), 2, "a leitura do servidor chegou");
  seen = await toasts(s.page);
  assert.deepEqual(seen.filter((t) => /15 minutos|Snapshot atualizado/.test(t[0])).map((t) => t[1]), ["crit"]);
  await s.close();
});

test("sincronizar com o cache na tela: a leitura do servidor que chega antes de 2 minutos do clique é ponto de partida; a partir daí segue a regra normal", async () => {
  const old = { ...snapshot(), synced_at: iso(300), sessions: snapshot().sessions.slice(0, 3) };
  const run = async (afterMs) => {
    /* A primeira leitura do servidor chega afterMs depois do clique (ou um pouco mais: o relógio da página também
       anda sozinho), com um snapshot mais novo que o do cache, gravado 2 minutos antes do clique. */
    const s = await open({ clock: true, cacheData: { "deck/snapshot": old }, delay: { "deck/snapshot": 3600e3 } });
    await s.page.clock.runFor(1000);
    await s.page.click("#btn-sync");
    await s.page.waitForFunction(() => /Sincronizando/.test(document.getElementById("btn-sync").textContent));
    await s.page.clock.runFor(afterMs);
    await s.page.evaluate((d) => window.__setDoc("deck/snapshot", d), snapshot());
    await s.page.waitForFunction(() => document.querySelectorAll('.col[data-col="review"] .card').length === 2);
    const out = [await s.page.locator("#btn-sync").textContent(), await s.page.locator(".toast", { hasText: "Snapshot atualizado: 5 threads" }).count()];
    await s.close();
    return out;
  };
  const before = await run(105e3);
  assert.match(before[0], /Sincronizando/, "antes de 2 minutos: ponto de partida");
  assert.equal(before[1], 0);
  assert.deepEqual(await run(120e3), ["Sincronizar", 1], "aos 2 minutos: regra normal");
});

test("botão de cartão apertado: o clique entregue a outro cartão vale para o apertado; aperto antigo, ponteiro que subiu ou desceu e cartão refeito não valem", async () => {
  const { page, errors, close } = await open();
  const [up, low, far] = [SIDS[2], SIDS[3], SIDS[0]];
  const rcpts = () => page.locator(".rcpt").evaluateAll((els) => els.map((e) => e.dataset.sid));
  const clear = () => page.evaluate(() => document.querySelectorAll(".rcpt [data-act]").forEach((b) => b.click()));
  /* Aperto no Juntar de um cartão; o clique chega a "to", em outro cartão, com o ponteiro deslocado em dy. */
  const tap = (from, to, sel, dy) =>
    page.evaluate(
      ([a, b, target, shift]) => {
        const btn = document.querySelector(`.card[data-sid="${a}"] [data-act="pick"]`);
        const r = btn.getBoundingClientRect();
        const at = { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
        btn.dispatchEvent(new PointerEvent("pointerdown", at));
        document.querySelector(`.card[data-sid="${b}"] ${target}`).dispatchEvent(new MouseEvent("click", { ...at, detail: 1, clientY: at.clientY + shift }));
      },
      [from, to, sel, dy],
    );
  await tap(low, up, '[data-act="pick"]', 0);
  assert.deepEqual(await rcpts(), [low], "o quadro pôs o botão de outro cartão debaixo do ponteiro: vale o cartão apertado");
  await clear();
  await tap(low, up, ".card-title", 5);
  assert.deepEqual(await rcpts(), [low], "5 px ainda é ponteiro parado");
  await clear();
  await tap(low, up, ".card-title", 40);
  assert.deepEqual(await rcpts(), [], "ponteiro que desceu 40 px: nada");
  await tap(low, up, ".card-title", -40);
  assert.deepEqual(await rcpts(), [], "ponteiro que subiu 40 px: nada");
  /* Aperto que não virou clique (botão direito) não sobra para o clique seguinte, com o mouse, ali do lado. */
  const box = await page.locator(`.card[data-sid="${low}"] [data-act="pick"]`).boundingBox();
  const edge = [box.x + box.width - 1, box.y + box.height / 2];
  await page.evaluate(() => {
    window.__seen = [];
    document.addEventListener("pointerdown", (e) => window.__seen.push("down" + e.button + (e.target.closest("[data-act]") ? ":botão" : ":vão")), true);
    document.addEventListener("click", (e) => window.__seen.push("click" + (e.target.closest("[data-act]") ? ":botão" : ":vão")), true);
  });
  await page.mouse.click(edge[0], edge[1], { button: "right" });
  await page.mouse.click(edge[0] + 4, edge[1]);
  assert.deepEqual(await page.evaluate(() => window.__seen), ["down2:botão", "down0:vão", "click:vão"], "o clique seguinte chegou à página, no vão entre dois botões");
  assert.deepEqual(await rcpts(), [], "a 4 px do aperto antigo: nada");
  /* O cartão apertado foi refeito por um snapshot (o título mudou): o botão antigo saiu da página e não vale mais. */
  const stale = await page.evaluate(
    ([sid, other, snap]) => {
      const btn = document.querySelector(`.card[data-sid="${sid}"] [data-act="pick"]`);
      const r = btn.getBoundingClientRect();
      const at = { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      btn.dispatchEvent(new PointerEvent("pointerdown", at));
      snap.sessions = snap.sessions.map((x) => (x.id === sid ? { ...x, title: "Título novo" } : x));
      window.__setDoc("deck/snapshot", snap);
      const gone = !btn.isConnected;
      document.querySelector(`.card[data-sid="${other}"] .card-title`).dispatchEvent(new MouseEvent("click", { ...at, detail: 1 }));
      return gone;
    },
    [low, far, snapshot()],
  );
  assert.equal(stale, true, "o cartão foi refeito");
  assert.deepEqual(await rcpts(), [], "botão que saiu da página não vale");
  assert.deepEqual(errors, []);
  await close();
});

test("recarga antes de as threads carregarem: os destinatários guardados continuam guardados", async () => {
  const { page, close } = await open({ hot: { draft: "Rascunho", recipients: ["session_teste03xyz"] }, delay: { "deck/snapshot": 1500 }, wait: false });
  await page.waitForFunction(() => typeof window.__hotSnapshot === "function" && document.getElementById("draft").value === "Rascunho");
  assert.deepEqual((await page.evaluate(() => window.__hotSnapshot())).recipients, ["session_teste03xyz"], "outra recarga agora não perde o que a primeira guardou");
  await page.waitForSelector(".rcpt");
  assert.deepEqual(await page.locator(".rcpt > span").allTextContents(), ["Thread pronta"]);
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
  /* Celular, com um envio em andamento: linha de estado em mais de uma linha e destinatários mostrando o progresso. */
  const phone = await open({ viewport: { width: 390, height: 780 }, scheme: "light" });
  await pickTwoAndSend(phone.page, "Resumo, por favor.");
  await phone.page.screenshot({ path: path.join(SHOTS, "celular-enviando.png") });
  await sendDone(phone.page);
  await phone.close();
  /* Compositor ao abrir (caixa de destinatários vazia) e depois de um envio com falha e com resultado incerto. */
  const dock = await open();
  await dock.page.locator("#dock").screenshot({ path: path.join(SHOTS, "compositor-vazio.png") });
  await dock.page.evaluate(() => (window.__failNext = [{ code: "tool_error", message: "nope" }, { code: "upstream_error", message: "" }]));
  await pickAndSend(dock.page, 3, "Resumo, por favor.", 100);
  await sendDone(dock.page);
  await dock.page.locator("#dock").screenshot({ path: path.join(SHOTS, "compositor-falhas.png") });
  await dock.close();
  /* Compositor com um envio pela metade: enviada, enviando e na fila. */
  for (const scheme of ["dark", "light"]) {
    const wide = await open({ scheme });
    await pickAndSend(wide.page, 4, "Resumo, por favor.", 700);
    await wide.page.waitForFunction(() => window.__calls.length === 2);
    await wide.page.locator("#dock").screenshot({ path: path.join(SHOTS, "enviando-" + scheme + ".png") });
    await sendDone(wide.page);
    await wide.close();
  }
});
