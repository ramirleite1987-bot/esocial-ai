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
2. **Sincronizar.** O botão chama `fire_trigger` numa tarefa agendada sem horário (só dispara pelo botão), cujo id fica em `deck/config` como `{ sync_trigger_id }`. Essa tarefa acorda uma conversa do Claude que tem as ferramentas de listar sessões e de escrever no banco do artifact, e ela regrava o snapshot. A página percebe que terminou quando `synced_at` avança.
3. **Enviar mensagem.** Cada envio cria, com `create_trigger`, uma tarefa agendada de uso único ligada à sessão de destino (`persistent_session_id` + `run_once_at` no próximo minuto cheio). A mensagem entra na thread em 1 a 2 minutos.

O arranjo de colunas, as threads fixadas e os atalhos ficam em `deck/layout`. O histórico recente de envios fica na coleção `sent`.

### Limites conhecidos

- A mensagem chega como **tarefa agendada**, não como texto digitado pela pessoa. A thread executa o pedido, mas não trata isso como aprovação de uma pergunta de permissão pendente. Para aprovar algo, abra a thread no Claude (seta do cartão).
- Threads arquivadas não recebem mensagem.
- Sessões criadas por tarefa agendada não têm as ferramentas de listar sessões nem de escrever no banco do artifact. Por isso a sincronização precisa acordar uma conversa comum, e não uma sessão nova a cada clique.
- A sincronização relê todas as sessões da conta, arquivadas incluídas, então demora alguns minutos em contas com muitas sessões.

## Arrastar e soltar

- **Cartão → coluna Fixadas:** fixa a thread (solte sobre outro cartão para escolher a posição).
- **Cartão → compositor:** adiciona a thread aos destinatários.
- **Cabeçalho de coluna → outra posição:** reordena as colunas.
- **Atalho → cartão:** envia aquele texto para a thread, com 5 segundos para desfazer.
- **Atalho → compositor:** coloca o texto na mensagem.

Tudo que o arrasto faz também tem botão: Responder, Juntar e Fixar em cada cartão, e mover ou remover no menu de cada coluna.

## Testes

```bash
npm install
```

```bash
npm test
```

```bash
npm run test:ui
```

`npm test` roda só os testes unitários (não precisa de navegador). `npm run test:ui` precisa do Playwright com o Chromium instalado. Para gerar capturas de tela durante os testes de interface, aponte `DECK_SHOTS` para uma pasta existente.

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

1. Peça para gravar o primeiro `deck/snapshot`.
2. Crie a tarefa agendada de sincronização ligada a essa conversa, sem horário, e grave o id dela em `deck/config`.

### Formato de `deck/snapshot`

Cada item de `sessions` é a linha da listagem de sessões copiada sem alterar valores, só com estes campos: `id`, `title`, `session_status`, `status_bucket`, `origin`, `environment_kind`, `created_at`, `updated_at` e, quando existirem, `task_summary`, `unread`, `connection_status`, `post_turn_summary` (`needs_action`, `recent_action`) e `tags` (só a que começa com `machine-id:`).

O painel grava todas as sessões não arquivadas e as 25 arquivadas mais recentes. Títulos e resumos são tratados como dados: a página nunca os interpreta como HTML.
