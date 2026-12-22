# Deck de threads

Painel em colunas, no estilo "deck", para acompanhar as threads (sessões) do Claude Code: ver o que pede atenção, fixar e reorganizar por arrastar e soltar, e mandar mensagens para uma ou várias threads.

É uma página estática (HTML, CSS e JavaScript sem build) feita para rodar como **artifact do Claude**. Fora do Claude ela abre com dados de exemplo e com o envio desligado.

## Arquivos

| Arquivo | Papel |
| --- | --- |
| `index.html` | Estrutura e estilos (tema claro e escuro, layout responsivo). |
| `deck-core.js` | Lógica pura, sem DOM: normalização das sessões, colunas, layout, tempo relativo, montagem do pedido de envio e mensagens de erro. Roda no navegador (`window.DeckCore`) e no Node (`require`). |
| `deck-app.js` | Interface: renderização, arrastar e soltar, compositor, sincronização e leitura do banco do artifact. |
| `tests/deck-core.test.js` | Testes unitários da lógica pura. |
| `tests/deck-ui.test.js` | Testes de integração: a página real no Chromium, com o runtime do Claude simulado. |

## Como funciona

Uma página de artifact não consegue listar sessões nem mandar mensagem direto para uma sessão. O painel contorna isso assim:

1. **Leitura (snapshot).** Um agente do Claude lista as sessões e grava uma cópia no banco do artifact, no documento `deck/snapshot`: `{ synced_at, total, sessions: [...] }`. A página só lê esse documento, então o quadro é uma foto, não um espelho ao vivo. O topo mostra há quanto tempo foi a última sincronização.
2. **Sincronizar.** O botão chama `fire_trigger` numa tarefa agendada sem horário (só dispara pelo botão), cujo id fica em `deck/config` como `{ sync_trigger_id }`. Essa tarefa acorda uma conversa do Claude que tem as ferramentas de listar sessões e de escrever no banco do artifact, e ela regrava o snapshot. A página percebe que terminou quando `synced_at` avança. Se o banco parar de responder no meio da espera, o botão volta ao normal com um aviso. Se o botão for clicado antes de a leitura do servidor chegar (nos primeiros 30 segundos da visita, só com a cópia em cache na tela; ou a qualquer hora, sem nada na tela ainda), essa leitura vale como ponto de partida da espera, a não ser que o snapshot dela tenha sido gravado depois do clique: aí ela já é o resultado. Essa comparação junta o relógio de quem gravou com o do aparelho. Por isso, com uma cópia na tela, uma leitura que chega mais de 2 minutos depois do clique segue a regra normal (um snapshot mais novo que o da tela encerra a espera): é o que faz o resultado terminar a espera num aparelho de relógio adiantado. Passados os 30 segundos da visita, a cópia em cache é tida como o que o servidor guarda, e qualquer snapshot mais novo encerra a espera.

   Dois casos em que o aviso "Snapshot atualizado" pode sair antes da hora, com o resultado de verdade chegando depois, sem aviso: o relógio do aparelho atrasado em mais do que a idade do snapshot que o servidor guarda, e a primeira leitura do servidor demorando mais de 2 minutos depois do clique.

   E um caso em que a espera não termina sozinha: sem nada na tela na hora do clique e com o relógio do aparelho adiantado em mais do que a sincronização demorou, a primeira leitura já é o resultado, mas vale como ponto de partida. O quadro mostra o snapshot novo e o botão continua contando. Aos 15 minutos, como não dá para saber qual dos dois casos foi, o aviso diz só que nenhum snapshot mais novo chegou, sem acusar falha.
3. **Enviar mensagem.** Cada envio cria, com `create_trigger`, uma tarefa agendada de uso único ligada à sessão de destino (`persistent_session_id` + `run_once_at` no próximo minuto cheio). A mensagem entra na thread em 1 a 2 minutos.

O arranjo de colunas, as threads fixadas e os atalhos ficam em `deck/layout`. O histórico recente de envios fica na coleção `sent`. O envio aparece no cartão na hora, sem esperar o banco; se o banco recusar a gravação, o registro continua valendo até a página ser recarregada. Além de `run_at` (o minuto para o qual a mensagem foi agendada, que o cartão mostra num envio agendado), cada registro guarda dois horários: `at` é a chave de ordem, que nunca fica atrás do último registro conhecido da mesma thread (é ela que diz qual foi o último envio, mesmo com o relógio de outro aparelho adiantado), e `sent_at` é a hora do envio neste aparelho, que o cartão mostra quando o envio falhou ou ficou incerto. O prazo de 12 horas conta pela chave de ordem: depois de um registro com horário adiantado, a marca dura esse tanto a mais.

### Limites conhecidos

- A mensagem chega como **tarefa agendada**, não como texto digitado pela pessoa. A thread executa o pedido, mas não trata isso como aprovação de uma pergunta de permissão pendente. Para aprovar algo, abra a thread no Claude (seta do cartão).
- Threads arquivadas não recebem mensagem.
- Durante um envio para várias threads, a lista de destinatários só encolhe: dá para tirar quem ainda não recebeu, e Responder e Juntar esperam o envio terminar. Quem está recebendo ou já recebeu mostra um sinal no lugar do X, e tentar tirá-la, pelo destinatário ou pelo cartão, só avisa que não dá mais. O aviso final, de sucesso ou de erro, diz quantas ficaram de fora. O que vale é o instante em que o clique é solto: se a chamada da thread já começou entre apertar e soltar, a página avisa que não dá mais. Um botão de cartão que sai de baixo do ponteiro porque o quadro andou (o cartão de cima ganhou a linha do envio) continua valendo, desde que o ponteiro não tenha saído do lugar. Duas exceções raras, que dependem de algo acontecer entre apertar e soltar: se um aviso aparece debaixo do ponteiro, o clique se perde; e, no toque, se chega um snapshot que move a coluna e redesenha o cartão apertado, o toque vale para o cartão que ficou debaixo do dedo.
- Um envio nunca é repetido sozinho. Quando o resultado fica incerto, confira a thread antes de repetir. O cartão mostra "envio incerto" até o próximo envio para ela, e o destinatário fica marcado no compositor até um envio seguinte para ela ser confirmado, feito aqui ou em outra aba: uma nova tentativa que falha não tira a marca. As duas marcas somem depois de 12 horas, mesmo com a página parada.
- Se a página recarregar no meio de um envio, só voltam como destinatários as threads que ainda não tinham recebido.
- Sessões criadas por tarefa agendada não têm as ferramentas de listar sessões nem de escrever no banco do artifact. Por isso a sincronização precisa acordar uma conversa comum, e não uma sessão nova a cada clique.
- A sincronização relê todas as sessões da conta, arquivadas incluídas, então demora alguns minutos em contas com muitas sessões.

## Arrastar e soltar

- **Cartão → coluna Fixadas:** fixa a thread (solte sobre outro cartão para escolher a posição; soltar nele mesmo não muda nada).
- **Cartão → compositor:** adiciona a thread aos destinatários.
- **Cabeçalho de coluna → outra posição:** reordena as colunas.
- **Atalho → cartão:** envia aquele texto para a thread, com 5 segundos para desfazer.
- **Atalho → compositor:** coloca o texto na mensagem.

Quase tudo que o arrasto faz também tem botão: Responder, Juntar e Fixar em cada cartão, e mover ou remover no menu de cada coluna. A exceção é a posição dentro de Fixadas: o botão Fixar sempre põe a thread no fim, e a ordem só muda arrastando.

O painel só aceita arrastos que começaram nele. Um link, texto ou arquivo arrastado de fora não envia nem adiciona nada.

O arrasto foi testado só no Chromium; em Firefox e Safari o comportamento não foi verificado. O Enter que confirma uma composição de IME na busca salva é ignorado, mas isso só é testado com eventos simulados, não com um IME de verdade.

## Testes

```bash
npm install
```

```bash
npm test
```

```bash
npx playwright install chromium
```

```bash
npm run test:ui
```

`npm test` roda só os testes unitários (não precisa de navegador nem do `npm install`). `npm run test:ui` precisa do Chromium do Playwright, que o `npm install` não baixa: é o que o segundo comando faz. Os testes de interface não dependem de rede (as fontes externas são bloqueadas e a página usa as de reserva). Para gerar capturas de tela durante esses testes, aponte `DECK_SHOTS` para uma pasta existente.

## Publicar como artifact

Publique `index.html`, `deck-core.js` e `deck-app.js` como arquivos do artifact e declare estas capacidades:

```json
{
  "db": { "rules": [{ "path": "", "read": "owner", "write": "owner" }] },
  "mcp": { "servers": [{ "server": "Claude Code Remote", "tools": ["create_trigger", "fire_trigger"] }] },
  "ui": { "claims": "all" },
  "desktop": {}
}
```

Depois, numa conversa do Claude que tenha as ferramentas de sessões e do banco do artifact:

1. Peça para gravar o primeiro `deck/snapshot`, no formato descrito abaixo.
2. Crie a tarefa agendada de sincronização ligada a essa conversa, sem horário, e grave o id dela em `deck/config`. O texto da tarefa deve pedir exatamente o que a seção abaixo descreve: listar todas as sessões, montar o documento e regravar `deck/snapshot` com um `synced_at` novo.

Quando a sincronização pelo botão não estiver disponível, a página sugere pedir "atualiza o deck" nessa conversa. É o mesmo pedido: regravar `deck/snapshot`.

### Formato de `deck/snapshot`

Cada item de `sessions` é a linha da listagem de sessões copiada sem alterar valores, só com estes campos: `id`, `title`, `session_status`, `status_bucket`, `origin`, `environment_kind`, `created_at`, `updated_at` e, quando existirem, `task_summary`, `unread`, `connection_status`, `post_turn_summary` (`needs_action`, `recent_action`) e `tags` (só a que começa com `machine-id:`).

A página nunca grava este documento, só o lê. Quem grava é o agente da sincronização, e ele deve incluir todas as sessões não arquivadas e as 25 arquivadas atualizadas mais recentemente. Por isso as colunas de concluídas e de todas as threads mostram só uma parte das arquivadas.

- `synced_at`: o instante da gravação, em ISO 8601 UTC terminando em `Z` (por exemplo `2026-01-31T12:00:00Z`). A página também entende ISO sem fuso (contado como UTC) e época numérica em segundos ou milissegundos; qualquer outro texto (data em outro formato, número como texto) vale como "sem snapshot". Cada sincronização precisa gravar um `synced_at` maior que o anterior: é assim que a página sabe que terminou. Um horário mais de 5 minutos adiantado em relação ao relógio de quem vê aparece com aviso próprio, e nesse caso a página aceita como novo o próximo snapshot com horário diferente.
- `created_at` e `updated_at`: no mesmo formato, como vêm da listagem.
- `total`: quantas sessões a listagem devolveu ao todo. É informativo; hoje a página não o exibe.

Títulos e resumos são tratados como dados: a página nunca os interpreta como HTML.
