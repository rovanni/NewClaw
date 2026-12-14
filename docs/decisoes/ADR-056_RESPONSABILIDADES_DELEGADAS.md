# ADR-056 — Responsabilidades delegadas: o agente acompanha, cruza e avisa

Data: 13/12/2026. Status: **aceita** (13/12/2026).
- A operadora aprovou a direção arquitetural e pediu a implementação em sprints:
  `docs/responsabilidades-delegadas-2026/SPRINTS_RESPONSABILIDADES_DELEGADAS.md`.
- As escolhas da seção 13 valem como aprovadas com a ADR.
- Continuam pendentes os **valores** de D5 (qual serviço), D6 (lugares e tempos), D11, D12, D14 e parte da D16
  (horário silencioso, horários do resumo, janela do `MEDIO`, repetição do `CRITICO`). Cada sprint só começa com os
  valores de que precisa. D4 foi dada em 13/12; D18 e o teto da D16, em 14/12 (seção 7).

Histórico deste arquivo:
- v1, "loop disparado por evento externo" (462e208);
- v2, "vigilância: monitorar e avisar", com e-mail como primeiro caso (99cc632);
- v3, esta. A operadora ampliou o pedido para um agente pessoal proativo, e a v3 substitui as anteriores.

O texto mudou por inteiro, então o git não liga o arquivo novo ao antigo (`git log --follow` para aqui). As versões
anteriores continuam no histórico:
- `git show 11af1a7:docs/decisoes/ADR-056_VIGILANCIA_MONITORAR_E_AVISAR.md`;
- `git show 462e208:docs/decisoes/ADR-056_LOOP_DISPARADO_POR_EVENTO_EXTERNO.md`.

Evidência, alternativas e revisões: `docs/analises-arquiteturais/AGENTE_PROATIVO_AUDITORIA_E_PROPOSTA_2026-12-13.md`
(a "análise", citada abaixo por seção).

Relacionadas:
- ADRs: ADR-005 (gate de ação perigosa), ADR-018 (só os modelos escolhidos pela usuária), ADR-021 (lista de
  ferramentas do turno), ADR-027 (o trabalho só para por travamento), ADR-028 (apagar só com confirmação), ADR-041
  (agendador), ADR-046 (lembrete de data única), ADR-049 (canal dos avisos do dono), ADR-050 (retomada do turno
  cortado por reinício), ADR-051 (histórico pela janela);
- normas de `docs/ARCHITECTURE/`: `REUTILIZACAO_ANTES_DA_CRIACAO.md`, `NUNCA_ADIVINHAR.md`,
  `RESPONSABILIDADE_ANTES_DO_MECANISMO.md`, `EVIDENCE_PROVIDER_PATTERN.md`, `LOCALIDADE_DA_RECUPERACAO.md`,
  `INFORMACAO_COMPLETA_PARA_DECIDIR.md`.

## 1. Contexto

A operadora quer um agente pessoal proativo:
- ele recebe responsabilidades ("fique de olho no servidor", "me avise se a chuva atrapalhar a aula");
- acompanha fontes de informação continuamente;
- cruza acontecimentos;
- toma a iniciativa de avisar.

Ela não quer um sistema de agendamento nem de notificações. Quer autonomia operacional com segurança, rastreabilidade
e controle dela. Também pediu que não haja modo novo (valem SAFE, DEVELOPER e GOD) nem um segundo AgentLoop.

O que falta hoje (análise, seção 4):
- não existe uma responsabilidade que dure entre os turnos;
- todo disparo do agendador vira um turno inteiro com modelo e uma mensagem;
- nenhuma consulta roda sem modelo;
- não há registro de ocorrências;
- não dá para restringir as ferramentas de um turno pela origem dele;
- a defesa contra injeção está só no prompt;
- o turno agendado chama o modelo sem teto de concorrência.

## 2. Decisão

Cada **responsabilidade delegada** é um registro persistente com objetivo, fontes, regras, permissões, prioridades,
limites e estado.

As **fontes** são consultadas pelo agendador existente, uma vez por rodada, e compartilhadas entre as
responsabilidades.

Cada mudança passa por um **funil de três níveis**:

```
agendador (relógio por fonte)          webhook (fase futura)
            │                                   │
            ▼                                   ▼
 NÍVEL 0 — consulta sem modelo; compara com o último visto; aplica a regra objetiva e a junção entre fontes
            │ nada mudou → linha [VIGIA] no log, zero token
            │ falha da fonte → disjuntor e aviso de falha; nunca "nada mudou"
            ▼
 OCORRÊNCIA gravada no banco (chave, regra, valores, prioridade) — é o histórico, a deduplicação e a fila
            ▼
 NÍVEL 1 — só se a regra pede interpretação: tipo novo do ValidationEngine, SEM ferramentas, JSON fechado
            │ não relevante → "sem_relevancia"
            ▼
 FILA GLOBAL com prioridade (lê as ocorrências pendentes; sequencial no início)
            ▼
 NÍVEL 2 — turno do agente pelo consumidor do agendado, só com as ferramentas do escopo declarado
            ▼
 ENTREGA por prioridade: cabeçalho determinístico + texto do modelo, no canal da ADR-049
```

O funil é o quarto loop, o loop por evento. A ocorrência é o evento. Ela nasce de uma consulta (puxar) e, numa fase
futura, de um webhook (empurrar). Os loops interativo, delegado e agendado continuam como são.

## 3. Modelo de dados

Três tabelas novas no SQLite do agendador, mais o `owner_audit_log`, que já existe.

### 3.1 `responsabilidades`

| Grupo | Campos |
|---|---|
| Identidade | id, título curto, objetivo (pedido do dono, íntegro), conversa e canal de origem |
| Fontes | ids em `vigia_fontes`; regra de fonte derivada |
| Regras | condições objetivas (dado, não código); chaves de cruzamento (tempo, lugar, entidade); pergunta do nível 1 (opcional); para cada regra, a prioridade base e a faixa permitida |
| Observação × falha | quais resultados da fonte são observação ("timeout = fora do ar") e quais códigos são credencial |
| Escopo de ação | avisar (padrão), perguntar, ou ações declaradas com argumentos fixos |
| Frequência | intervalo desejado por fonte |
| Entrega | canal (ADR-049) ou "segue o aviso do dono"; avisar a volta ao normal (D15) |
| Limites | avisos por hora; orçamento diário de tokens (D12) |
| Silêncios | regras estruturadas (chave exata, ou campo = valor), com validade opcional |
| Encerramento | primeiro achado; até uma data; depois de N avisos; até cancelar |
| Estado | `proposta`, `ativa`, `pausada`, `suspensa`, `concluida`, `cancelada`; motivo; desde quando; "cega desde" |
| Contadores | falhas, avisos e tokens do dia; última rodada; último aviso |
| Versão | número da versão da especificação; toda mudança de regra cria versão nova |

Transições:
- `proposta → ativa`: no SAFE, com aprovação; no DEVELOPER e no GOD, direto, com aviso.
- `ativa ↔ pausada`: pelo dono.
- `ativa → suspensa`: cegueira longa (D4) ou orçamento esgotado; aviso único.
- `suspensa → ativa`: pelo dono; o orçamento também volta sozinho no dia seguinte.
- `ativa → concluida`: pela condição de encerramento.
- qualquer estado `→ cancelada`: pelo dono.

`concluida` e `cancelada` são finais.

Cancelar é mudança de estado, e o histórico fica. Não cai na confirmação da ADR-028. Apagar o histórico seria outra
ação, e essa cai.

### 3.2 `vigia_fontes`

Uma linha por consulta distinta. A chave é a ferramenta e os argumentos normalizados, ou o hash do comando aprovado.
A linha guarda:
- a tarefa do agendador que serve de relógio;
- a última observação e os itens já vistos, só dentro do horizonte da consulta;
- o último sucesso;
- o estado do disjuntor (`CLOSED`, `OPEN`, `HALF_OPEN`, `credencial_invalida`), as falhas seguidas e a próxima
  tentativa.

Uma fonte sem responsabilidade ativa fica pausada.

### 3.3 `vigia_ocorrencias`

Uma linha por mudança que passou do nível 0, ou que foi segurada por silêncio, duplicidade ou teto.

| Campo | Para quê |
|---|---|
| `responsabilidade_id`, `versao_da_especificacao` | Qual responsabilidade, com a regra daquele momento |
| `fonte_id`, `consultada_em` | De onde vieram os dados e quando |
| `chave_do_item`, campos observados (cortados no tamanho declarado) | O que foi visto |
| `regra_acionada`, valores comparados, `cruzamento` | Qual condição foi identificada e com quais fatos |
| `veredito_n1` (JSON, modelo, tokens) | A interpretação, quando houve |
| `prioridade`, `origem_da_prioridade` | Qual prioridade e por quê |
| `entrega` (canal, horário, direta, agrupada, resumo, determinística) | Como chegou |
| `supressoes` | O que segurou, quando segurou |
| `resultado` | `pendente`, `avisada`, `agrupada`, `no_resumo`, `silenciada`, `repetida`, `sem_relevancia`, `perdida_por_falha` |

A retenção é em dias (D14). Rodada sem mudança não vira linha, só linha de log.

## 4. Fontes e nível 0

- Uma fonte é:
  - uma ferramenta determinística com argumentos fixos (`weather`, `api_request` GET); ou
  - um comando aprovado com saída JSON (o comando de e-mail, de agenda ICS ou de infraestrutura que as skills
    aprendidas ensinam).
- O comando aprovado não muda. Trocar o comando é uma versão nova, com aprovação conforme o modo.
- Compartilhamento:
  - o intervalo da fonte é o menor pedido pelas responsabilidades ativas;
  - **toda rodada avalia todas as responsabilidades ativas da fonte** (P6, aceito pela operadora em 13/12/2026).
    O texto original dizia que quem pediu mais devagar seria avaliado a cada k rodadas. Isso perderia eventos: o
    último visto é da fonte, e um item novo ou mudado numa rodada pulada já estaria "igual" na vez da responsabilidade
    lenta. Avaliar não custa modelo; o custo, que é a consulta, já é o do menor intervalo. Efeito aceito: quem pediu
    mais devagar pode ser avisado no ritmo do intervalo menor;
  - fontes com o mesmo intervalo recebem um deslocamento fixo dentro dele, derivado da chave.
- O avaliador da condição é uma função pura: item novo, item mudou, comparação de campo com valor, código de saída,
  status HTTP, pertencer a uma lista. Nada de regex sobre texto.
- Decisões da operadora (13/12/2026):
  - **P7:** um item que some da observação não encerra o episódio aberto;
  - **P8:** o veredito indeterminado (campo ausente ou de outro tipo) fica só no log;
  - **P9:** o aviso de volta ao normal vem com a entrega (RD-4).
- Primeira rodada de uma fonte: só grava o que viu, sem avisar.

## 5. Cruzamento contextual

- O cruzamento é uma **junção sem modelo sobre fatos estruturados**, por três chaves declaradas:
  - tempo: a janela do evento, da saída até o fim;
  - lugar: um lugar confirmado;
  - entidade: o mesmo nome ou a mesma chave.
- **Fonte derivada**: a previsão por hora de um lugar só é consultada quando um evento com lugar confirmado entra no
  horizonte declarado. Eventos no mesmo lugar dividem a consulta.
- **Histerese**: a chave da ocorrência cruzada leva a faixa da condição, não o número cru. Oscilar dentro da faixa não
  avisa de novo; mudar de faixa avisa.
- A junção recalcula só quando um dos lados muda.
- Um cruzamento que as três chaves não expressam vai para o nível 1, com os fatos já juntados.
- O turno de nível 2 recebe, como fatos, as ocorrências abertas das outras responsabilidades nas últimas horas
  (Evidence Provider). Não há chamada extra.

## 6. Contexto pessoal e localização

- **Lugares do dono** ficam num registro estruturado no `OwnerProfileService`. Cada lugar tem:
  - nome e apelidos;
  - cidade e estado confirmados;
  - coordenadas confirmadas;
  - deslocamento e a origem dele;
  - preparo.
- O nível 0 consulta por coordenada, nunca por nome.
- **Ambiguidade**: uma cidade com mais de um candidato vira pergunta, nunca o primeiro resultado (achado A2,
  `weather.ts:100`, PR próprio).
- O lugar do evento (`LOCATION` do ICS) casa com um lugar só por igualdade com nome ou apelido. Sem casamento, o
  agente pergunta uma vez e guarda o apelido.
- Sem lugar, sem hora (evento de dia inteiro) ou sem fuso: é ausência, e não há cruzamento.
- A posição atual do dono é desconhecida. O deslocamento parte da origem declarada, e o aviso diz isso por extenso.
  Com dois eventos seguidos em lugares diferentes, a origem do segundo é desconhecida e vira pergunta.
- Privacidade:
  - as coordenadas vão para o open-meteo, como já vão hoje;
  - o log registra o nome do lugar, nunca o endereço.

## 7. Prioridade e entrega

Classes: `CRITICO`, `ALTO`, `MEDIO`, `BAIXO`.

Atribuição:
- Na criação, o agente propõe a classe de cada regra a partir das palavras do dono. O dono confirma; `CRITICO` pede
  confirmação explícita.
- Nas rodadas, a classe é a gravada na regra (determinística).
- O nível 1 só move a classe dentro da faixa declarada, com motivo, e nunca para `CRITICO`, salvo se a faixa
  permitir (D17).
- A falha de uma fonte recebe a maior classe entre as responsabilidades que dependem dela.

Entrega (D16):

| Classe | Quando sai | Agrupa | Teto por hora | Horário silencioso | Sem modelo (D18) |
|---|---|---|---|---|---|
| `CRITICO` | Na hora, só com o cabeçalho; o texto do modelo vem depois (P16) | Não | Não | Fura | Aviso determinístico na hora, sem complemento |
| `ALTO` | Na hora | Não | Sim | Fura | Aviso determinístico assim que o modelo falha (sem prazo; D18 revista) |
| `MEDIO` | Depois de uma janela curta | Sim, por canal | Sim; o excesso vai para o resumo | Espera o fim | Espera; fica pendente no banco |
| `BAIXO` | No resumo, nos horários dela | Sempre | — | Espera o fim | Resumo como lista determinística |

Repetição e reconhecimento:
- Uma condição que persiste não avisa de novo; só a mudança de estado avisa.
- `CRITICO` não reconhecido pode repetir num intervalo escolhido por ela, ou nunca.
- Responder ao aviso ou silenciar conta como reconhecido.

Duplicidade, em três camadas:
- a chave do item por responsabilidade;
- a chave do fato entre responsabilidades (um aviso só, citando as duas);
- o agrupamento no envio.

Entrega garantida (RD-4, pedido e valores da operadora em 14/12/2026):
- **Fila persistente.** `vigia_entregas` guarda uma entrega por ocorrência e motivo, e `vigia_entregas_tentativas`
  guarda cada tentativa do modelo e do envio. A fila é lida do banco (seção 9). É o padrão Outbox na forma de leitor
  do banco: a ocorrência já é o registro durável do evento. A geração (`VigiaDasFontes`) não conhece a entrega.
- **Idempotência.**
  - a chave única `ocorrencia:<id>:<motivo>`;
  - a tomada para envio por compare-and-set;
  - o texto composto uma vez e gravado, para o reenvio repetir o mesmo texto.
- **Pelo menos uma vez.**
  - só conta como entregue o envio que o canal confirma (`NormalizedResponse.confirmarEntrega`);
  - um envio de resultado desconhecido volta como reenvio, e o texto diz que pode ter chegado antes (ver P13 abaixo);
  - "exatamente uma vez" não é possível: a API do Telegram não tem chave de idempotência, e o bot não lê a conversa
    para conferir se a mensagem chegou.
- **Envio pelo canal (P13, decisões da operadora em 14/12/2026).**
  - Num `sendMessage`, nada indica progresso entre o pedido e a resposta, que é um JSON curto de uma vez. A API
    demorando e a API travada não se distinguem por sinal. A conexão morta, o TCP detecta sozinho e o envio falha.
  - Para o servidor que segura a conexão viva sem responder, vale o prazo da resposta do grammY, 500 s
    (`PRAZO_DA_RESPOSTA_DO_TELEGRAM_S`). Ele faz o papel do prazo do primeiro pedaço da ADR-027, não de um limite de
    duração do trabalho. O valor é o padrão da biblioteca, que já valia antes. Não há teto de 30 s: nenhuma medição o
    sustenta.
  - Cada tentativa grava a duração (`vigia_entregas_tentativas.duracao_ms`), para trocar o valor por medição.
  - O adaptador, que vê os erros da biblioteca, classifica o envio não confirmado (`ErroDeEnvio.desfecho`):
    - `recusado`: não saiu. O Telegram respondeu com erro (`GrammyError`, com o `retry_after` que ele pedir), ou a
      conexão não abriu (DNS, recusada, sem rota);
    - `desconhecido`: pode ter saído. Conexão caída depois do pedido, prazo da resposta vencido, parte de uma mensagem
      longa já entregue, ou qualquer erro que ninguém classificou.
  - A fila marca o reenvio só no desconhecido; o recusado volta sem a marca. A espera é a da fila ou a que a
    plataforma pediu, a maior das duas.
  - Cada tentativa fica no histórico com o desfecho (`entregue`, `recusado`, `desconhecido`). O envio cortado pelo
    reinício entra como desconhecido, sem duração, antes do reenvio.
  - Estados da entrega: não mudam. `pendente`, `enviando` (com `enviando_desde`), `entregue` e `descartada` cobrem o
    ciclo. "Tentando de novo" é `pendente` com tentativas; "desconhecido" é o desfecho de uma tentativa, não da
    entrega, porque a entrega volta para a fila de qualquer jeito.
  - O adaptador do Telegram só cai no texto puro quando o Telegram recusou o HTML como malformado (erro 400). Antes,
    qualquer erro, inclusive queda de rede depois da entrega, mandava a mensagem de novo. Vale para todo envio do
    Telegram, não só para os avisos.
- **Canal fora.**
  - a espera é de 1 min, dobrando até 30 min, sem limite de tentativas;
  - depois de 3 falhas seguidas, vai também uma cópia para os avisos do painel;
  - nada é apagado.
- **Teto (D16).** Só o `limites.avisosPorHora` da responsabilidade. O `CRITICO` fura; o resto espera a hora liberar.
  Sem valor declarado, não há teto.
- **D18, revista em 14/12/2026 pela ADR-027** ("limites são para detectar travamento, não para parar por tempo"). O valor
  de 5 min dado de manhã saiu, e não há prazo fixo para o texto do modelo:
  - o modelo trabalhando é esperado o quanto precisar; o corte por silêncio da ADR-027 pega o travamento;
  - o modelo que falhou (erro, travamento detectado ou resposta vazia, por sinal estruturado) não é chamado de novo: o
    aviso sai na hora só com o cabeçalho;
  - com um turno do dono em andamento, o aviso espera o turno terminar, sem prazo. A fila confere a cada 1 min, que é a
    1ª espera da fila.
  - O `CRITICO` não espera.
- **O `CRITICO` não espera nem o modelo que responde (P16, decisão da operadora em 14/12/2026).**
  - O cabeçalho sai na hora, sem chamar o modelo.
  - O texto do modelo vem depois, numa segunda mensagem: o `complemento`. Ela abre com a 1ª linha do cabeçalho e termina
    com "continuação".
  - O complemento é uma entrega própria, criada na mesma transação que marca o cabeçalho como entregue. A chave é
    `entrega:<id>:complemento`, e o reenvio do cabeçalho não o duplica.
  - Ele segue a D18 revista: espera o modelo trabalhando e o turno do dono, sem prazo. Se o modelo falhar, é descartado
    (fica no banco), porque o cabeçalho com os fatos já saiu.
  - Ele vai atrás de qualquer cabeçalho de `CRITICO` na fila e não ocupa vaga do teto.
  - Sem modelo configurado, não há complemento.
  - Motivo: na ponta a ponta com o Qwen4 local, o turno de nível 2 segurava o `CRITICO` por 3 min. Com o complemento,
    o cabeçalho saiu 4 ms depois de entrar na fila.
- **Volta ao normal (D15, P9).**
  - só para a responsabilidade que pediu na criação;
  - a volta da fonte sempre sai, porque fecha uma falha avisada;
  - toda volta espera a entrega da sua origem.

Todo aviso começa por um cabeçalho determinístico com os fatos do nível 0 (responsabilidade, fonte, valores,
horário). Depois vem o texto do modelo.

## 8. Tolerância a falhas

1. **Falha de consulta nunca é "nada aconteceu".** A rodada com falha não atualiza o último visto e não avalia as
   regras. A única ocorrência que ela pode gerar é a da própria falha (item 7). As responsabilidades ficam "cegas
   desde". Falha também nunca conta como recuperação.
2. **Observação × falha.** A responsabilidade declara quais resultados são observação. O resto é falha da fonte.
   Quando não dá para distinguir, o aviso diz "indeterminado" (`LOCALIDADE_DA_RECUPERACAO.md`).
   Na RD-3, a declaração fica na definição da fonte que a responsabilidade cria (`observacao`: status HTTP, códigos de
   saída ou "sem resposta"), com os `camposFixos` que identificam o item observado. Ela entra na chave: quem lê o mesmo
   resultado de outro jeito usa outra fonte.
3. **Classificação** por sinal estruturado:
   - transitória: timeout, rede, HTTP 5xx ou 429. O sinal estruturado vem primeiro: `ToolResult.prazoEsgotado`,
     `ToolResult.erroDeRede` e `statusHttp` (RD-3). Os padrões de `src/shared/transientErrorPatterns.ts` só valem para
     o texto do comando;
   - credencial: HTTP 401/403 ou código declarado;
   - indeterminada: o resto.
4. **Retentativa** dentro da rodada só para a transitória, com a espera crescente de `ProactiveRecovery`.
5. **Disjuntor por fonte** (`CircuitBreaker`, API manual), com o estado salvo em `vigia_fontes` e restaurado depois de
   um reinício. Valores da D4, dados pela operadora em 13/12/2026:
   - 3 rodadas seguidas com falha abrem o disjuntor (fonte indisponível);
   - 2 consultas seguidas com sucesso fecham (recuperação);
   - teto de 15 s por requisição HTTP e de 30 s por comando;
   - a espera entre os testes é o próprio intervalo do agendador: cada rodada agendada é um teste;
   - a retentativa dentro da rodada usa a espera crescente que já existe.
6. **Credencial**: para na primeira falha, avisa na hora e só tenta de novo quando o dono pedir. Isso evita bloquear a
   conta.
7. **Avisos de falha**: determinísticos, um quando o disjuntor abre e um quando a fonte volta. Depois de cegueira
   longa (D4), a responsabilidade é suspensa. As horas de cegueira até suspender não foram dadas na D4. Enquanto não
   forem, não há suspensão automática, a opção "nunca" desta mesma decisão.
8. **Recuperação**: a fonte que volta compara com o último sucesso. Uma janela com hora que passou durante a falha
   vira `perdida_por_falha`, citada no aviso de volta.
9. **Falha do modelo**: a ocorrência fica `pendente`, e a fila tenta de novo com espera crescente. `CRITICO` e `ALTO`
   seguem a D18.

## 9. Fila global do modelo

- A fila é uma **visão das ocorrências `pendente` no banco**. Depois de um reinício ela se refaz sozinha. O turno
  cortado no meio é coberto pela ADR-050.
- Ordem:
  1. `CRITICO` primeiro;
  2. depois, a classe mais o envelhecimento (cada período de espera sobe um degrau, no máximo até `ALTO`);
  3. dentro da mesma classe, a mais antiga.
- Concorrência:
  - sequencial no início;
  - desenhada como semáforo por provedor, com o número de vagas configurável;
  - com mais de uma vaga, uma fica reservada para `CRITICO`.
- Orçamento (D12):
  - é conferido antes de cada chamada;
  - esgotado, `CRITICO` e `ALTO` saem determinísticos, e `MEDIO` e `BAIXO` esperam ou vão como lista.
- HTTP 429 do provedor faz a fila inteira esperar, com espera crescente. Não é falha da ocorrência.
- Turnos do dono não entram na fila. Enquanto um turno do dono roda, a fila só despacha `CRITICO`.
- Implementação: estender o `ConversationQueueManager`, se couber sem distorcer o papel dele. Senão, uma fila pequena
  lendo do banco. A escolha sai do gate "Extensão antes de Criação", refeito na fase 1 com o código aberto.
- Gate refeito na RD-4 (14/12/2026): fila pequena lendo do banco, no `EntregaDosAvisos`.
  - O `ConversationQueueManager` serializa mensagens por conversa, em memória, e não persiste nada.
  - Estendê-lo para guardar entregas, tentativas e esperas mudaria o papel dele e o deixaria com estado durável.
  - A fila nova não duplica nenhum mecanismo existente:
    - o destino é o `AvisosDoDono`;
    - o envio é o `MessageBus`;
    - o painel é o `avisos_do_painel`;
    - o texto do modelo é o `AgentLoop`;
    - a máscara é `mascararSegredos`.
  - Turno do dono em andamento = linha em `turnos_em_andamento` (ADR-050), que o `MessageBus` registra para toda
    mensagem recebida.

## 10. Segurança

1. **Permissão efetiva = escopo da responsabilidade ∩ modo atual.**
   - O GOD não amplia o escopo.
   - Se o modo cair, o gate volta a pedir aprovação.
   - Subir o modo não faz o escopo crescer.
2. **Lista fechada por responsabilidade**: ler as fontes declaradas, entregar no canal escolhido e agir só pelas ações
   declaradas, com argumentos fixos. Ela só muda por um turno do dono, e cada mudança gera versão nova e registro no
   `owner_audit_log`.
3. **Dado de fora não vira argumento.** O conteúdo das fontes só chega ao texto do aviso.
   - Com escopo "avisar", o nível 2 roda sem ferramenta nenhuma.
   - Com ações declaradas, o filtro confere os argumentos antes de executar, deterministicamente.
   - O filtro é uma extensão de `AgentLoop.process()` e da montagem da lista de ferramentas (ADR-021). Não é um loop
     novo.
4. **Responsabilidade não gerencia responsabilidade.** Um turno com origem em responsabilidade não vê `schedule_tool`
   nem `memory_write`. Conteúdo de fora não cria vigilância, não silencia aviso e não grava memória.
5. **Nível 1 em quarentena**: sem ferramentas; saída JSON com campos fechados e motivo de tamanho limitado. Ele não
   sobe a prioridade para fora da faixa.
6. **Cabeçalho determinístico** em todo aviso. Um texto enganoso do modelo não apaga os fatos.
7. **Segredo só por referência** na especificação.
8. **`isDestructive()`** vale em toda execução. Apagar dado do dono pede confirmação em todos os modos (ADR-028).
9. **Criação conforme o modo (D1)**: no SAFE, pede aprovação com o comando inteiro. No DEVELOPER e no GOD, cria e
   avisa com fontes, comando, intervalo, fim, escopo e prioridades.

## 11. Gestão pela conversa

O modelo interpreta a frase do dono; a ferramenta executa a ação estruturada. Extensão da `schedule_tool` (D13):

| Ação | Frases | Regras |
|---|---|---|
| `create` com tipo `vigia` | "Fique de olho em…", "me avise se…" | O agente pergunta o que faltar: frequência, fim, prioridade, volta ao normal, lugar. Nunca inventa valor |
| `list` | "O que você está monitorando?" | Estado, motivo, cegueira, frequência, último aviso, consumo do dia, silêncios |
| `toggle` | "Pause…", "retome…" | Ambiguidade vira pergunta. Antes de retomar uma responsabilidade suspensa, mostra a causa |
| `delete` (vira `cancelada`) | "Cancele…" | O histórico fica |
| `update` | "Aumente a frequência", "mude o limite" | Recusa com o fato abaixo do mínimo da fonte. Mudar o comando é versão nova com aprovação conforme o modo |
| `silenciar` | "Não me avise de novo sobre esse tipo" | "Esse" sai do id da ocorrência no histórico (D10). Regra por chave ou por campo, com validade opcional; mostrada ao dono |
| `ocorrencias` | "Resumo de hoje" | Devolve as linhas; o modelo resume no mesmo turno |
| `explicar` | "Por que você me avisou disso?", "por que não me avisou de Y?" | Devolve a linha da ocorrência. Para "por que não", reavalia a regra sobre a última observação e mostra silêncio, duplicidade ou cegueira |

Só turnos com origem no dono (conversa ou painel) veem essas ações.

## 12. Escala e custos

- As consultas crescem com o número de fontes distintas, não com o de responsabilidades.
- As chamadas ao modelo crescem com as mudanças relevantes, não com as rodadas.
- O agendador mantém um temporizador por tarefa (`SchedulerService.ts:172`). Com uma tarefa por fonte, centenas de
  responsabilidades não pesam.
- Lote: as ocorrências da mesma responsabilidade numa rodada viram uma chamada de nível 1 e um turno de nível 2.
- Medidas por responsabilidade no painel: rodadas, mudanças, chamadas de nível 1, turnos de nível 2, tokens e avisos.
- Estimativa, não medição: 100 responsabilidades sobre 20 fontes de 5 em 5 minutos dão cerca de 4 consultas por
  minuto, sem token.

## 13. Decisões

| # | Decisão | Escolha | Situação | Valor que ela dá |
|---|---|---|---|---|
| D1 | Criação nos modos | Seção 10 (9) | **Aprovada** com a ADR 13/12 | — |
| D2 | O que o turno pode fazer | Só o escopo declarado ∩ modo | **Aprovada** com a ADR 13/12 | — |
| D3 | Modelo do nível 1 | `OBSERVER_MODEL`, pelo motor de juízes | **Aprovada** com a ADR 13/12 | — |
| D4 | Limiares de falha | Disjuntor por fonte; suspensão por cegueira longa | **Aprovada**; valores dados 13/12 (seção 8, item 5) | 3 falhas abrem; 2 sucessos fecham; HTTP 15 s; comando 30 s; espera = intervalo do agendador. **Falta:** horas de cegueira até suspender (sem valor = sem suspensão) |
| D5 | Piloto da fase 1 | Serviço do homelab caiu | **Aprovada** com a ADR 13/12 | Qual serviço e qual consulta |
| D6 | Deslocamento | Declarado por ela, por lugar | **Aprovada** com a ADR 13/12 | Lugares e tempos, na fase 3 |
| D7 | Conversa do aviso | Substituída pela D10 | — | — |
| D8 | Onde vive a responsabilidade | Tabela própria; relógio por fonte | **Aprovada** 13/12 | — |
| D9 | Lugares | `OwnerProfileService`, coordenadas confirmadas | **Aprovada** 13/12 | — |
| D10 | Conversa | Trabalho na conversa da responsabilidade; aviso na conversa dela, com id | **Aprovada** 13/12 | — |
| D11 | Fila do modelo | Global, sequencial; semáforo por provedor configurável | **Aprovada** 13/12 | Período de envelhecimento |
| D12 | Orçamento | Diário, por responsabilidade e global | **Aprovada** 13/12 | Os dois valores, ou "sem limite" |
| D13 | Ferramenta | Estender `schedule_tool` | **Aprovada** 13/12 | — |
| D14 | Retenção | Em dias | **Aprovada** 13/12 | Dias, ou "guardar tudo" |
| D15 | Volta ao normal | Por responsabilidade, na criação | **Aprovada** 13/12 | Nenhum global |
| D16 | Entrega por prioridade | Seção 7 | **Aprovada** com a ADR 13/12 | Teto dado 14/12: só o `avisosPorHora` da responsabilidade. **Falta:** horário silencioso; horários do resumo; janela do `MEDIO`; repetição do `CRITICO` |
| D17 | Quem muda a prioridade | Regra gravada; nível 1 só dentro da faixa, nunca para `CRITICO` | **Aprovada** com a ADR 13/12 | — |
| D18 | Aviso sem modelo | `CRITICO` na hora; `ALTO` assim que o modelo falha | **Aprovada**; revista em 14/12 pela ADR-027 (sem prazo fixo). P16 (14/12): o `CRITICO` também não espera o modelo que responde, e o texto vem como complemento | Sem prazo |

Nenhum valor tem padrão no código. Sem o valor, a fase que depende dele não começa.

## 14. Componentes

**Reutilizados sem mudança de papel:**
- `SchedulerService` (relógio, persistência);
- consumidor do `SCHEDULER_TRIGGER` (nível 2);
- `ValidationEngine` (nível 1, como tipo novo);
- `AvisosDoDono` (canal);
- `ReinicioDoProcesso` / `turnos_em_andamento` (ADR-050);
- `ToolRegistry.requiresAuthorization()` e os modos;
- `isDestructive()`;
- `ProactiveRecovery` (retentativa);
- `transientErrorPatterns`;
- `owner_audit_log` e `newclaw-audit.log`;
- `reminder` de data única (ADR-046, lembretes calculados da agenda);
- as ferramentas `weather`, `api_request`, `exec_command` e `ssh_exec`;
- as skills aprendidas, como fonte do comando.

**Estendidos:**
- `schedule_tool`: tipo `vigia` e as ações `update`, `silenciar`, `ocorrencias`, `explicar`;
- `AgentLoop.process()` e a lista de ferramentas: filtro pela origem do turno;
- `CircuitBreaker`: salvar e restaurar o estado;
- `OwnerProfileService`: lugares;
- `weather`: previsão por hora, e candidatos em vez do primeiro resultado (A2);
- `ConversationQueueManager`: prioridade e semáforo, se couber (seção 9);
- `MessageBus.sendToChat`, `TelegramAdapter` e `DiscordAdapter`: confirmação de entrega quando pedida (RD-4).

**Novos:**
- as tabelas `responsabilidades`, `vigia_fontes` e `vigia_ocorrencias`;
- o avaliador da condição e da junção (função pura);
- o despachante de entrega por prioridade: `EntregaDosAvisos` (RD-4: fila, idempotência, tentativas, teto e D18;
  janela, resumo e horário silencioso na RD-8);
- a fila global, se a extensão do `ConversationQueueManager` não couber.

**Descartados**, com o porquê na análise (seção 6.8):
- responsabilidade como Goal;
- heartbeat com modelo a cada batida;
- sonda tipada em código por fonte;
- receptor como `ChannelAdapter`.

## 15. Fases

| Fase | Entrega | Critério de aceite |
|---|---|---|
| 0 | Aceite desta ADR; valores da seção 13; PRs dos achados A1 (token na URL, `auth.ts:240`) e A2 | ADR aceita; A1 e A2 mesclados |
| 1 | Tabelas; fonte compartilhada; nível 0; observação × falha; disjuntor salvo; avisos de falha e de volta; estados; criação conforme o modo; filtro pela origem; fila sequencial lendo do banco; prioridade na regra; `CRITICO` e `ALTO` na hora; `list`, `toggle`, cancelar, `update`, `ocorrencias`, `explicar`, silêncio por chave | Piloto D5. Zero token sem mudança; aviso certo; sem repetição; duas responsabilidades, uma consulta; fonte derrubada de propósito → aviso de falha e de volta; reinício não perde ocorrência; "por que você me avisou?" responde da tabela |
| 2 | Nível 1; faixa de prioridade; ações declaradas; silêncio por campo; orçamento; envelhecimento; agrupamento de `MEDIO`; resumo de `BAIXO`; horário silencioso; D18 | E-mail importante. Testes de injeção: instrução no assunto, pedido de silêncio, "URGENTE" tentando virar crítico; fila cheia com `CRITICO` chegando |
| 3 | Agenda ICS; lugares; previsão por hora; fonte derivada; junção; histerese; lembretes calculados; `perdida_por_falha` | Aula numa cidade com chuva na janela; lugar desconhecido vira pergunta; oscilação na faixa não repete |
| 4 | Painel de responsabilidades com explicação e custos | Navegação como pessoa leiga |
| 5 | Webhook para fontes que só empurram | Depende do A1 e de endereço público |

Cada fase vai num PR, com testes que reprovam o código errado e execução real numa instância isolada (etapa 4 da
diretriz).

## 16. Riscos

- A economia de tokens é hipótese até a medição da fase 1.
- A injeção é reduzida, não eliminada. O que garante é o escopo (D2), não o prompt. Um aviso enganoso continua
  possível.
- Uma declaração errada de observação × falha faz falha parecer acontecimento, ou o contrário.
- Uma falha de senha numa fonte por comando sem código declarado cai em "indeterminada".
- A prioridade proposta na criação pode estar errada se o dono não ler a confirmação.
- O lugar do evento casado só por igualdade gera perguntas no começo.
- Os limiares de chuva precisam de calibração.
- As skills aprendidas mudam por máquina. A responsabilidade guarda o comando aprovado e não acompanha a skill.
- A cota de nuvem é compartilhada com outros agentes. O 429 é tratado, mas não previsto.

## 17. Consequências

- O NewClaw passa a ter um registro do que lhe foi delegado, com estado, histórico e explicação. Isso não depende da
  memória do modelo.
- Monitorar custa consultas, não tokens. O modelo é chamado para interpretar e para escrever.
- O agendado continua existindo para "faça X às 8h". A responsabilidade é para "acompanhe e me avise".
- Um conceito novo no núcleo, sem modo novo, sem segundo AgentLoop e sem juiz de outro padrão.
