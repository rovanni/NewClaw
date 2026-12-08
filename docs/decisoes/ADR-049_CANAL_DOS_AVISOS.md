# ADR-049 — Onde chegam os avisos agendados: o dono escolhe o canal

Data: 08/12/2026. Status: **aceita** (08/12/2026). As decisões D1–D5 são da operadora; ela aprovou as decisões técnicas
T1–T8 no mesmo dia. A Etapa 1 foi implementada em 08/12/2026 (ver "Implementação").

Relacionadas: ADR-046 (lembrete de data única; adendo D8, o lembrete é entregue como gravado), ADR-043 (casca desktop em
Tauri, repositório newclaw-mascote), `docs/ARCHITECTURE.md` (o canal é só um adaptador; o canal web não tem push),
`docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`.

## O incidente (produção Windows, 01 a 08/12/2026)

As tarefas #2 (aula de 03/12) e #3 (P4 de 10/12) foram pedidas no painel web. A ferramenta `schedule` grava a tarefa na
conversa do pedido, então as duas nasceram com o canal `web`.

No disparo de 03/12 às 18h, o log registrou:

    send_voice_queued_orphaned chatId=… sem HTTP pendente — entrega adiada pra próxima mensagem da sessão

O canal web só responde à requisição HTTP que está aberta. Sem ela, a entrega fica na memória do `WebChannelAdapter`
(`orphanedDeliveries`) até a próxima mensagem daquela conversa no painel, e some quando o NewClaw reinicia. A operadora não
recebeu aviso nenhum.

Correção de emergência, no mesmo dia: a tarefa #3 foi movida direto no banco para o Telegram dela, com backup antes. Um
lembrete de teste disparou às 12:44 e chegou no Telegram.

## O que existe hoje (medido no código em 08/12/2026)

- **Quem consegue avisar sozinho:** só os adaptadores com `sendToChat`.
  - Telegram (`TelegramAdapter.ts:343`) e Discord (`DiscordAdapter.ts:247`) têm.
  - WhatsApp e Signal não têm. O `MessageBus.sendToChat` registra `send_to_chat_unsupported` e descarta.
  - O `sendToChat` do canal web não avisa: só enfileira (descrito acima).
- **O painel não tem notificação.**
  - Não usa a API `Notification` do navegador.
  - Só consulta o servidor (`/api/chat/active`) durante um turno ou ao abrir.
- **A casca desktop também não tem notificação.**
  - A janela do mascote carrega a página local dela.
  - A janela "Ajustes" abre o painel.
  - Nenhuma das duas usa plugin de notificação.
- **Dono da instalação:** já existe o `owner_profile` (`OwnerProfileService`). É uma linha só, com `owner_user_id` (vem de
  `OWNER_USER_ID`) e o registro de auditoria `owner_audit_log`.
- **Conversas conhecidas por canal:** são as transcrições gravadas em `data/sessions/<canal>~<conversa>.jsonl`.
- **Tentativa descartada:** a primeira correção (mandar ao Telegram o aviso pedido no painel, quando há um dono só) amarrava
  o aviso ao Telegram. A operadora recusou: quem não usa Telegram ficaria sem aviso.

## Decisões da operadora (08/12/2026)

- **D1 — Primeira vez, o agente pergunta.** Ao criar o primeiro agendamento sem canal escolhido, o agente pergunta por
  qual canal os avisos devem chegar e dá as opções.
- **D2 — A escolha fica gravada e dá para trocar.** A troca pode ser feita nas Configurações do painel ou pela conversa
  ("quero receber os avisos no Telegram").
- **D3 — Os agendamentos que já existem mudam junto.** O canal é lido na hora do disparo, não na hora da criação.
- **D4 — Painel/desktop avisa com a notificação do Windows.** O aviso fica gravado; com o painel e o desktop fechados, ele
  aparece ao abrir.
- **D5 — A correção só-Telegram é descartada** e substituída por esta ADR.

## Decisões técnicas (aprovadas em 08/12/2026)

**T1 — A preferência é do dono e mora no `owner_profile`.**
- Duas colunas: `aviso_canal` (`telegram`, `discord`, `painel` ou vazio) e `aviso_conversa` (o destino dentro do canal;
  vazio para `painel`).
- Cada troca grava um evento `aviso_canal_changed` no `owner_audit_log`, com a origem (painel ou conversa).
- Reaproveita o perfil do dono que já existe, em vez de uma tabela nova.

**T2 — As opções são medidas, não uma lista fixa.**
- Entram os canais com adaptador registrado nesta instalação e `sendToChat` implementado, mais "Painel/desktop".
- WhatsApp e Signal ficam fora enquanto não tiverem `sendToChat`. A pergunta e as Configurações dizem isso como fato.

**T3 — O destino dentro do canal vem de um fato, nunca de palpite.**
- **Escolha feita numa conversa daquele canal:** o destino é essa conversa.
- **Escolha feita no painel:** as opções são as conversas daquele canal que já existem em `data/sessions`.
  - Uma só: é ela.
  - Várias: a pessoa escolhe na lista.
  - Nenhuma: a opção aparece desativada, com o motivo ("escolha pela conversa do Telegram").
  - Achado na implementação: a sessão guarda o id de quem escreveu, e o envio precisa do id da conversa. Os dois só
    coincidem no Telegram (a conversa privada com o bot tem o id do usuário). No Discord, a conversa é o canal, que a
    sessão não guarda. Por isso, pelo painel, só o Telegram lista conversas; o Discord é escolhido pela própria conversa.

**T4 — Quais agendamentos seguem a preferência (D3).**
- Seguem os do dono: os criados no painel e os criados numa conversa do dono (a mesma regra do T5).
- Uma coluna nova em `scheduled_tasks`, `segue_aviso_do_dono`, guarda isso na criação.
- Em instalação com mais de uma pessoa no Telegram, os agendamentos das outras pessoas continuam na conversa delas.
- Migração:
  - As tarefas antigas com canal `web` ganham `segue_aviso_do_dono = 1`.
  - As outras ganham 0, porque não se sabe se são do dono.

**T5 — Quem pode trocar a preferência.**
- O painel (autenticado).
- A conversa do dono, isto é, aquela cujo `chat_id` é o `OWNER_USER_ID` ou o destino atual da preferência.
- Sem nenhum dos dois configurados, só aceita a troca se o canal tiver um único usuário permitido.
- Em qualquer outro caso, a ferramenta recusa com o motivo.

**T6 — Ferramenta `schedule`.**
- Ação nova, `aviso`, com `canal` e `conversa` (opcional, para o caso de várias no T3).
- `canal` é texto no esquema, conferido na execução contra as opções medidas do T2. Um `enum` no esquema seria uma lista
  fixa, e os canais configurados mudam.
- O dono enxerga e controla, de qualquer conversa dele, os agendamentos que seguem a preferência.
- `create` sem preferência gravada recusa com o fato e as opções ("os avisos ainda não têm canal; opções: …"). O agente
  pergunta (D1); com a resposta, chama `aviso` e depois `create`.
- O recibo do `create` diz onde o aviso vai chegar.

**T7 — O disparo resolve o destino na hora (D3).**
- **Com `segue_aviso_do_dono = 1` e preferência gravada:** entrega no canal e na conversa da preferência, tanto no
  lembrete entregue como gravado (ADR-046 D8) quanto no turno do agente (`custom`). O histórico fica na conversa onde a
  entrega saiu.
- **Sem preferência:** entrega no canal da própria tarefa, como hoje. Uma tarefa `web` vai para os avisos do painel, em
  vez da fila em memória.

**T8 — Avisos do painel e do desktop (D4).**
- **Gravação:** tabela `avisos_do_painel` (id, texto, tarefa, criado_em, visto_em).
- **Rotas:**
  - `GET /api/avisos?depois=<id>` devolve os avisos novos.
  - `POST /api/avisos/<id>/visto` marca um aviso como visto.
- **Painel:**
  - Consulta as rotas a cada 15 s enquanto está aberto e mostra a notificação do Windows (API `Notification`, com a
    permissão pedida uma vez).
  - Também mostra a lista de avisos não vistos na tela.
  - A notificação do sistema só existe em contexto seguro (localhost ou HTTPS), medido por `window.isSecureContext`.
    Aberto por IP da rede sem HTTPS, o painel mostra só a lista e diz por quê.
- **Casca desktop (Etapa 2, repositório newclaw-mascote):**
  - A janela do mascote consulta a mesma rota e mostra a notificação pelo plugin de notificação do Tauri.
  - Funciona com o painel fechado, enquanto a casca está aberta.

## Etapas

1. **Núcleo e painel** (este repositório): T1–T8, menos a casca. Testes de regressão para cada decisão, mais o teste
   real: lembrete de 2 minutos com a preferência em Telegram e depois em Painel.
2. **Casca desktop** (newclaw-mascote): a consulta e a notificação pelo Tauri.

## Consequências

- O aviso chega por onde a pessoa quer, e a troca vale para tudo o que já foi agendado.
- O painel deixa de perder aviso: o que não pode ir por push fica gravado e aparece ao abrir.
- **Limite:** com "Painel/desktop" escolhido e tudo fechado, o aviso só aparece quando a pessoa abrir. A pergunta do D1
  diz isso ao oferecer a opção.

## Implementação (Etapa 1, 08/12/2026)

- **`src/services/AvisosDoDono.ts` (novo):** é o dono das opções (T2), do destino (T3), da regra de quem é o dono (T5), do
  destino do disparo (T7) e da tabela `avisos_do_painel` (T8).
  - As dependências medidas são injetadas pelo `AgentController`:
    - os adaptadores com `sendToChat`;
    - as conversas de `data/sessions`;
    - as listas de acesso;
    - o `OWNER_USER_ID`.
- **`OwnerProfileService`:** colunas `aviso_canal` e `aviso_conversa`, `getAviso`/`setAviso` e o evento
  `aviso_canal_changed` (T1).
- **`SchedulerService`:** coluna `segue_aviso_do_dono`, com a migração que roda uma vez (T4).
- **`schedule_tool.ts`:**
  - ação `aviso`;
  - recusa do primeiro agendamento do dono sem canal (D1);
  - recibo com o destino;
  - lista do dono (T4, T6).
- **`AgentController`:**
  - o disparo resolve o destino na hora;
  - o aviso para o painel é gravado na tabela;
  - o histórico e o turno do agente ficam na conversa da tarefa (T7).
- **Painel:**
  - rotas `/api/avisos` (`src/dashboard/routes/avisos.ts`);
  - sino no cabeçalho de todas as páginas, com a lista e a notificação do sistema (`shared.js`);
  - cartão "Onde chegam os avisos" em Configurações → Integrações (`CanalDosAvisos.js`).
- **Teste:** `S510_CanalDosAvisosEscolhidoPeloDono` (29 verificações).
- **Achado do teste real (Qwen4 local, 08/12/2026):** só com a recusa da ferramenta, o agente gravou "painel" sozinho,
  porque era a única opção.
  - **Correção:** quem pergunta é o juiz de suficiência, o mesmo que já pergunta a hora do lembrete (ADR-046, D4),
    estendido sem juiz novo:
    - nas preferências salvas, ele recebe "Canal dos avisos agendados", com o canal escolhido ou "NÃO ESCOLHIDO" e as
      opções;
    - o checklist dele ganhou a regra correspondente.
  - **Teste depois da correção:**
    1. "Me lembra de revisar a prova P4…": o juiz perguntou o canal.
    2. "Pode ser no painel": o agente gravou o canal e criou o lembrete de data única (`segue_aviso_do_dono = 1`).
    3. O recibo dizia onde o aviso chega.
- **Disparo real para o painel (instância isolada, 08/12/2026 13:52):**
  - o log registrou `→ avisos do painel` e `aviso_do_painel_gravado`;
  - o sino mostrou o aviso, e "Marcar como visto" o tirou da lista;
  - o cartão das Configurações gravou o canal.
