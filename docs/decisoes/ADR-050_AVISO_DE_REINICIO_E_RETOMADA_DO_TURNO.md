# ADR-050 — Avisar quando desliga e quando volta, e retomar o pedido que o reinício cortou

Data: 10/12/2026. Status: **aceita** (10/12/2026). As decisões D1 e D2 são da operadora; a implementação é a Etapa 1.

Relacionadas: ADR-049 (canal dos avisos do dono), ADR-045 (complemento reprocessado, `MENSAGEM_JA_GRAVADA`), ADR-048
(resposta falada), S291/issue 045 (goals órfãos abandonados no boot), `docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`,
`docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`.

## O incidente (VPS, 10/12/2026)

- 09:00:10: chega por voz no Telegram "Consegue listar essas peças que você falou que eu procure na internet não achei."
  A transcrição funciona e o agente começa a pesquisar.
- 09:00:01: a tarefa agendada do sistema (`apt-get upgrade -y`) atualiza o `nodejs`. O `needrestart` do Ubuntu roda
  `systemctl restart pm2-<usuário>.service`.
- 09:02:24: o NewClaw recebe SIGINT no passo 2 do AgentLoop. Às 09:02:31 está de volta.
- A mensagem ficou gravada na conversa, sem resposta. Ninguém avisou. Às 09:28 a pessoa perguntou "Cadê a resposta?".

O mesmo reinício por atualização aconteceu em 12/11, 13/11 e 09/12/2026 (na última, o `unattended-upgrades` atualizou a
`libc6`). A causa de sistema foi corrigida na própria VPS, fora do repositório: a atualização passou para as 04:00 e o
needrestart não reinicia mais o `pm2-*`. Esta ADR trata do que o NewClaw faz quando é reiniciado mesmo assim (deploy,
queda, desligamento da máquina).

## O que existia (medido no código em 10/12/2026)

- O goal órfão é abandonado no boot (`AgentController`, issue 045), em silêncio. O turno sem goal (AgentLoop direto, o
  caso do incidente: `[SHUTDOWN-ACTIVE-GOALS] count=0`) não tinha registro nenhum.
- Nenhum aviso no desligamento nem na volta.
- `TelegramAdapter.send` só responde com o `ctx` vivo (`if (!ctx) return`); o `ctx` morre com o processo.

## Decisões da operadora

- **D1** (10/12/2026): ao voltar, **avisar e retomar** o pedido cortado. Opções recusadas: só retomar, sem aviso (o
  padrão do OpenClaw); só avisar e perguntar.
- **D2** (10/12/2026): **avisar sempre** que desligar e que voltar, pelo canal em que a pessoa conversa com ele (por
  exemplo, o Telegram).

## Pesquisa

OpenClaw (`docs.openclaw.ai/gateway/restart-recovery`): no desligamento, fecha a admissão e grava um marcador por sessão
em execução, sem drenar o turno até o fim. No boot, cada sessão marcada recebe uma única entrada de sistema pedindo para o
agente conferir o estado atual e continuar. A página avisa que efeitos externos não têm garantia de execução única e que
o agente deve conferir o que já mudou. Quando a retomada não é possível, mostra um aviso pedindo para mandar de novo.

Hermes: não encontrei fonte que confirme aviso de reinício no canal. A decisão D2 não depende disso.

## Decisão técnica

1. **Registro de fatos, não dedução.** `ReinicioDoProcesso` (SQLite, banco principal) tem duas tabelas:
   - `turnos_em_andamento`: o `MessageBus` registra o turno no `processing_start` e o tira no `finally` do
     `processMessageCore`, com resposta ou com erro. O que sobra no boot é o que o processo anterior não terminou.
     Ler "última mensagem da conversa sem resposta" seria inferência: um erro antigo também deixa a conversa assim.
   - `ciclos_do_processo`: cada boot abre um ciclo; o desligamento normal grava hora e sinal. Ciclo sem desligamento
     gravado é dito como tal ("o processo parou sem passar pelo desligamento normal"), sem supor a causa.
2. **Para onde vai o aviso** (`AvisosDoDono.destinoDoAvisoDoSistema`, reuso da ADR-049): a escolha do dono, quando existe.
   Sem escolha, a conversa do dono (mesma regra de `ehDoDono`) com a atividade mais recente medida (hora do arquivo da
   transcrição) num canal que avisa sozinho. Sem conversa medida, ou com empate que a medição não desfaz, o painel, com o
   motivo no log. A conversa de cada pedido cortado também é avisada; quando é a do dono, vai uma mensagem só.
3. **Desligamento** (`AgentController.stop`, antes de os canais pararem): "Vou desligar agora: recebi o sinal SIGINT
   (pedido para desligar)", mais o pedido que ficou no meio, se houver.
4. **Volta** (`AgentController.start`, depois de `messageBus.startAll()`): "Voltei", com a hora e o motivo do desligamento
   anterior, e "Fui reiniciado no meio do seu pedido de …: «…». Já estou continuando." Primeiro boot da instalação não avisa.
5. **Retomada**: o pedido volta à fila da mesma conversa (`messageBus.processMessage`), com `MENSAGEM_JA_GRAVADA` (o texto
   original já está na conversa) e com o fato para o agente, no formato do `[DISPARO ATRASADO]` do agendador:
   `[RETOMADA APÓS REINÍCIO: … confira o que existe antes de repetir.]`. O `metadata` original segue junto (a resposta
   falada da ADR-048 continua falada).
6. **Sem laço**: cada pedido é retomado uma vez (`retomadasAposReinicio` no `metadata`). Se o processo cair de novo no
   meio da retomada, a pessoa é avisada ("Não vou repetir sozinho") e nada se repete.
7. **Responder sem o contexto vivo**: `MessageBus.responder` usa o `send` de sempre quando a mensagem tem `rawContext` e
   `sendToChat` quando não tem (o mesmo caminho do agendador). Vale para o pedido retomado e para qualquer mensagem sem
   contexto vivo.

## Riscos e limites conhecidos

- **Efeito repetido.** Se algo já tinha saído antes da queda (um áudio, um arquivo), pode sair de novo. O agente recebe o
  fato e a instrução de conferir. É o mesmo limite que o OpenClaw declara. A operadora aceitou o risco em D1. Desde a
  revisão de 11/12/2026, os arquivos entregues e prontos pelo objetivo vão como fato para a retomada (ver abaixo).
- **Mensagens na fila** que ainda não tinham começado quando o processo caiu (só em memória, na
  `ConversationQueueManager`) não entram no registro e se perdem. O caso medido foi o turno em andamento.
- **Texto fixo em pt-BR.** No desligamento não há turno de modelo para verbalizar no idioma configurado. É o gap
  conhecido de `docs/ARCHITECTURE.md`.
- **Envio no desligamento sem prazo próprio.** O aviso é enviado antes de os canais pararem. Se a rede estiver fora, o
  PM2/systemd encerra o processo no prazo deles. Nada além do aviso depende disso: o ciclo já foi gravado antes do envio.
- **Laço de quedas** (o processo cai logo depois de subir) gera um "Voltei" a cada boot. Não há disjuntor; fica para
  quando acontecer.
- **Turno que termina durante o desligamento:** depois do aviso de desligamento, `fechar` não tira mais o turno do
  registro (achado do /code-review). O aviso prometeu retomá-lo, e se a resposta chegar com os canais já parados, ela se
  perde. Se a resposta chegou a ser entregue, o pedido se repete na volta: é o risco de efeito repetido já aceito.
- **"Conversa mais recente" pela hora do arquivo:** a hora da transcrição também muda quando o NewClaw grava sozinho
  (um lembrete entregue). Com dois canais e sem escolha do dono, o aviso pode ir para o canal que só recebe lembretes.
  A escolha do canal dos avisos (ADR-049) resolve.

## Implementação (Etapa 1)

- `src/core/ReinicioDoProcesso.ts`: registro, ciclos, textos e os planos puros (`planoDoDesligamento`, `planoDaVolta`).
- `src/channels/MessageBus.ts`: `RegistroDeTurnos`, `setRegistroDeTurnos`, `responder`.
- `src/services/AvisosDoDono.ts`: `destinoDoAvisoDoSistema`, dependência `ultimaAtividade`.
- `src/core/AgentController.ts`: `avisarDesligamento`, `avisarVoltaERetomar`, `entregarAvisoDoSistema`.
- Teste `S513_ReinicioAvisaERetomaOTurno` (29 verificações; com `responder` sem o caminho `sendToChat`, ou sem fechar o
  turno no `finally`, reprova).
- `S71-10` aceita `await this.responder(` como entrega antes da gravação na conversa: é o ponto único de entrega do
  `MessageBus`.

## Teste real (instância isolada no Windows, Qwen4-35B-A3B local, 10/12/2026)

Pedido pelo painel, processo encerrado à força (`taskkill /F`) no meio do turno, depois ligado de novo:

- Primeiro boot da instalação: `primeiro boot desta instalação: nada a avisar`.
- Depois da queda: o turno cortado estava em `turnos_em_andamento`; o ciclo anterior, sem desligamento gravado.
- Na volta: `aviso_de_volta anterior=sem desligamento registrado interrompidos=1 retomados=1`. O pedido foi retomado e
  respondido (212 s e 113 s com o modelo local). O pedido ficou gravado uma vez só na conversa, e a resposta foi gravada.
  O registro de turnos ficou vazio.
- **Achado:** o aviso de um pedido feito no painel saía por `sendToChat('web')`, que só enfileira na memória (o mesmo
  incidente da ADR-049). Corrigido em `porConversa`: vai para os avisos do painel, numa mensagem só com o "Voltei" quando
  o dono também recebe no painel. Na segunda rodada, o painel recebeu as duas linhas juntas.
- **Não verificado no Windows:** o desligamento normal (SIGINT/SIGTERM). Fora de um console, o Windows não entrega esses
  sinais a um processo Node. A verificação fica para a primeira publicação na VPS: o próprio `newclaw update restart`
  manda SIGINT, e o Telegram da dona deve receber "Vou desligar agora" e "Voltei".

## Publicação e primeira retomada real (10/12/2026)

- PR #90 publicado nas 2 produções. Na VPS, o `newclaw update restart` mandou SIGINT. Os dois avisos saíram pelo Telegram,
  com `falhas=0`.
- No Windows, o reinício pelo PM2 não grava o desligamento: o log diz `sem desligamento registrado`. Lá sai só o
  "Voltei", e o aviso de "vou desligar" não sai.
- **Primeira retomada real (VPS, 19:18).** A publicação do PR #89 reiniciou o processo no meio de um pedido de vídeo com
  voz de fundo, que rodava desde 18:58.
  - Os avisos saíram (`turnos_no_meio=1`, `retomados=1`, `falhas=0`).
  - O vídeo já estava pronto (`[DELIVERY-REGISTRY] status=deferred_registered`), esperando a entrega no fim do objetivo.
  - A retomada recebeu só o texto do pedido. Faltaram duas coisas:
    - o complemento que a pessoa mandou 7 s depois do pedido ("Transcrição"), que tinha entrado no turno;
    - o vídeo pronto.
  - O juiz de suficiência perguntou o que a voz devia falar, e o vídeo pronto nunca foi entregue.

## Revisão (11/12/2026): a retomada recebe o que o turno já fez

**Pergunta:** o que o turno cortado já tinha recebido e produzido?

**Quem responde:** cada componente anota o que ele mesmo observou, no registro do turno (`turnos_em_andamento.fatos`, em
JSON). O registro some junto com o turno quando o turno termina.

- **Complemento:** `MessageBus`, no desvio do complemento (`trySupplementActiveGoal` e
  `guardarComplementoDoTurnoEmAndamento`). Anota por canal e pessoa, porque a fila é serial por conversa.
- **Arquivo pronto:** `GoalExecutionLoop.deferSendDocument`, a entrega adiada.
- **Arquivo entregue:** `GoalExecutionLoop.trackArtifact`, o mesmo ponto que grava `sentArtifacts` no objetivo. A chave
  sentinela do áudio (`__send_audio_delivered__`) fica de fora, porque não é arquivo.
- **Ligação:** o `MessageBus` põe no `ChannelContext` um anotador do turno (`registroDoTurno`) só quando o turno está
  registrado. Falha ao anotar só gera aviso no log e não derruba o turno.

**Quem decide:** o agente, na retomada. Recebe os fatos, sem nenhuma entrega automática:

- `[COMPLEMENTOS: …]`;
- `[JÁ PRODUZIDO, AINDA NÃO ENTREGUE: …]`, pedindo para conferir se o arquivo existe e está completo antes de entregar;
- `[JÁ ENTREGUE …]`.

Um arquivo que ficou pronto e depois foi entregue conta só como entregue.

**Por que não o objetivo (`GoalStore`):**

- O objetivo cortado é abandonado no boot.
- Os complementos e a entrega adiada vivem só na memória do processo. O que o objetivo grava no SQLite é só o que já foi
  entregue (`sentArtifacts`).
- Ler o objetivo exigiria juntar turno e objetivo pela sessão e pela hora, e o turno sem objetivo ficaria de fora.

A cópia dos entregues no registro do turno é de outro consumidor (a retomada) e some com o turno.

**Limites:**

- Um arquivo mandado direto pelo AgentLoop sem objetivo (sem entrega adiada) não é anotado.
- O texto da retomada cita o caminho como o turno o registrou (relativo ao workspace, em geral).
- "Pronto" quer dizer registrado para a entrega adiada, não aprovado. Se a validação depois reprovar o arquivo e o
  objetivo for refazê-lo, o registro continua dizendo "pronto". Por isso o fato pede para conferir se o arquivo existe e
  está completo antes de entregar.

**Testes:**

- S513-7 e S513-8 (42 verificações no total).
- Cada uma destas mutações reprova o teste:
  - o `MessageBus` sem anotar o complemento;
  - o `MessageBus` sem o anotador no `ChannelContext`;
  - o `GoalExecutionLoop` sem anotar o arquivo pronto;
  - a retomada sem tirar dos prontos o que já foi entregue;
  - o registro anotando o mesmo arquivo duas vezes.

**Teste real (instância isolada, Qwen4 local, 11/12/2026):**

- Pedido pelo painel: "Crie um arquivo chamado poema_retomada.txt … e me envie o arquivo". Quinze segundos depois, o
  complemento "Use rimas.", que foi guardado antes de o objetivo existir.
- O processo foi encerrado à força logo depois de `deferred_registered`. O registro tinha
  `{"complementos":["Use rimas."],"prontos":["poema_retomada.txt"],"entregues":[]}`.
- A retomada recebeu os dois fatos. O agente listou o workspace, leu o arquivo (já com rimas, gravado antes da queda),
  não o reescreveu (a hora do arquivo ficou a de antes da queda) e o entregou: `DELIVERY-REGISTRY status=delivered`.
  Respondeu "o arquivo já estava criado no workspace e completo, então não foi necessário recriá-lo".
- O registro de turnos ficou vazio.
