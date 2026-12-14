# Sprints — Responsabilidades delegadas (ADR-056)

Documento central do programa. Atualizado ao fim de cada sprint.

- Especificação: `docs/decisoes/ADR-056_RESPONSABILIDADES_DELEGADAS.md` (a "ADR", citada por seção).
- Ramo: `feat/adr-056-responsabilidades-delegadas`.
- Prefixo das sprints: **RD** (Responsabilidades Delegadas).
- Testes de regressão do programa: a partir de `S518`.

## 1. Regras comuns

### 1.1 Como cada sprint corre

1. Reanalisar o código afetado antes de mudar.
2. Implementar só o escopo da sprint, nada das seguintes.
3. Testes unitários, de regressão (`--afetados` e `tsc --noEmit`) e ponta a ponta sintéticos.
4. Execução real numa instância isolada (porta, banco e workspace próprios), conforme a skill `verify`.
5. Documentar aqui: entregas, decisões, desvios, testes e evidências.
6. Commit local. Sem push sem autorização.
7. Relatório à operadora. A próxima sprint só começa depois do relatório e das decisões que dependem dela.

### 1.2 Definition of Done (vale para toda sprint)

- [ ] Escopo da sprint implementado, nada além.
- [ ] Testes novos reprovam o código errado. Conferido rodando-os contra o código antigo ou uma versão quebrada.
- [ ] `npx tsc --noEmit` sem erro.
- [ ] `npm run test:regression -- --afetados` todo verde. Falha nunca é ignorada: é investigada e corrigida.
- [ ] Execução real isolada: o fluxo da sprint funcionou de verdade, com evidência (log, banco, HTTP).
- [ ] Modos SAFE, DEVELOPER e GOD conferidos quando a sprint toca permissão ou ação.
- [ ] Reinício conferido quando a sprint toca estado persistente ou disparo.
- [ ] Sem dado pessoal nos documentos e no código (S195 verde; nomes de lugar fictícios).
- [ ] Este documento atualizado: situação, commits, pendências.
- [ ] Commit local com mensagem descritiva.

### 1.3 Build

O projeto não tem build Debug/Release separados. O "build" é `npx tsc --noEmit` (tipos) mais a execução por
`ts-node` na instância isolada, que é como a produção roda o código-fonte. Quando a sprint tocar o painel, o painel é
conferido no navegador da instância isolada.

## 2. Roteiro

| Sprint | Nome | Fase da ADR | Depende de | Valores da operadora necessários | Situação |
|---|---|---|---|---|---|
| RD-0 | Preparação | 0 | — | — | **Concluída** (local, 13/12) |
| RD-1 | Fundação: dados, estados e avaliador | 1 | RD-0 | — | **Concluída** (local, 13/12) |
| RD-2 | Nível 0: fonte compartilhada no agendador | 1 | RD-1 | — | **Concluída** (local, 13/12) |
| RD-3 | Falha da fonte: classificação, disjuntor e cegueira | 1 | RD-2 | D4 | Planejada; aguarda D4 |
| RD-4 | Nível 2 e entrega imediata (`CRITICO` e `ALTO`) | 1 | RD-2 | — | Planejada |
| RD-5 | Gestão pela conversa e piloto | 1 | RD-3, RD-4 | D5 | Planejada; aguarda D5 |
| RD-6 | Nível 1 e faixa de prioridade | 2 | RD-5 | — | Planejada |
| RD-7 | Ações declaradas, silêncio por campo, orçamento e retenção | 2 | RD-6 | D12, D14 | Planejada |
| RD-8 | Entrega por prioridade e fila completa | 2 | RD-7 | D11, D16, D18 | Planejada |
| RD-9 | Lugares e previsão por hora | 3 | RD-5, A2 mesclado | — | Planejada |
| RD-10 | Agenda, fonte derivada e cruzamento | 3 | RD-8, RD-9 | D6 (lugares e tempos) | Planejada |
| RD-11 | Painel de responsabilidades | 4 | RD-10 | — | Planejada |
| RD-12 | Webhook | 5 | RD-11, A1 mesclado | Endereço público | Planejada |

As sprints da fase 1 seguem a ordem RD-1 → RD-2 → RD-3 → RD-4 → RD-5. RD-3 e RD-4 só dependem de RD-2. Se D4 demorar,
RD-4 pode vir antes de RD-3.

## 3. Sprints

### RD-0 — Preparação (Fase 0)

- **Objetivo:** deixar a ADR aceita, os pré-requisitos de segurança e dados prontos e o plano escrito.
- **Funcionalidades:**
  - ADR-056 aceita na direção, com as decisões aprovadas e os valores pendentes registrados;
  - achado A1 (token da sessão na URL) corrigido no ramo `fix/a1-token-fora-da-url`;
  - achado A2 (cidade homônima) corrigido no ramo `fix/a2-cidade-homonima`;
  - este plano.
- **Arquivos:** `src/dashboard/routes/auth.ts`, `src/dashboard/public/config/api.js`, `.../views/BackupView.js`
  (A1); `src/tools/weather.ts` (A2); documentos.
- **Aceite:** S518 e S519 verdes e reprovando o código antigo; execução real dos dois.
- **Riscos:** A2 muda o uso da previsão do tempo (seção 6, P1).

### RD-1 — Fundação: dados, estados e avaliador

- **Objetivo:** a base persistente e as regras puras sobre as quais todo o resto roda. Ainda não há disparo nem
  aviso: nenhuma mudança de comportamento para a operadora.
- **Funcionalidades:**
  - tabelas `responsabilidades`, `vigia_fontes` e `vigia_ocorrencias` (ADR, seção 3), criadas no boot no banco
    principal;
  - repositório: criar, ler, listar, mudar estado com motivo, gravar versão nova da especificação, ligar a fontes,
    gravar e encerrar ocorrências;
  - chave estável da fonte (ferramenta + argumentos normalizados, ou hash do comando);
  - máquina de estados pura (ADR 3.1), com a regra da D1 na ativação;
  - avaliador puro da condição: item novo, item mudou, comparação, pertencer a uma lista, todas e alguma. Devolve os
    valores comparados, para a explicação;
  - diferença contra os itens já vistos (novos, mudados, iguais);
  - deduplicação por episódio aberto: a mesma chave não abre duas ocorrências enquanto a primeira está aberta;
  - mudanças de ciclo de vida no `owner_audit_log`.
- **Arquivos:** novos `src/services/ResponsabilidadesStore.ts`, `src/services/avaliadorDaCondicao.ts`; alterados
  `src/services/OwnerProfileService.ts` (evento de auditoria) e `src/core/AgentController.ts` (instancia o
  repositório).
- **Aceite:**
  - tabelas criadas no boot real sem erro;
  - dados sobrevivem a fechar e reabrir o banco;
  - transição proibida é recusada com motivo;
  - no SAFE, ativar sem aprovação é recusado; no DEVELOPER e no GOD, não;
  - avaliador: campo ausente ou de tipo errado dá "indeterminado", nunca "falso";
  - a mesma chave não abre duas ocorrências; depois de encerrada, abre de novo.
- **Testes:** unitário do avaliador e da máquina de estados; integração do repositório com SQLite real em arquivo
  temporário, incluindo reabrir o banco; boot real isolado.
- **Riscos:** os itens já vistos ficam como JSON na fonte. Para fonte com milhares de itens, medir na RD-2 e trocar
  por tabela se pesar.

### RD-2 — Nível 0: fonte compartilhada no agendador

- **Objetivo:** fontes consultadas de verdade, sem modelo, gerando ocorrências.
- **Funcionalidades:**
  - uma tarefa do agendador por fonte (tipo `vigia_fonte`), com intervalo = o menor pedido pelas responsabilidades
    ativas e deslocamento fixo derivado da chave;
  - execução da fonte pelos executores existentes (`weather`, `api_request` GET, `exec_command` com o comando
    aprovado);
  - saída JSON → itens; código de saída e status HTTP viram campos do item;
  - primeira rodada só grava; depois, diferença + avaliador → ocorrências `pendente`;
  - encerramento da ocorrência quando a condição deixa de valer;
  - log `[VIGIA]` em toda rodada, inclusive sem mudança;
  - fonte sem responsabilidade ativa fica pausada.
- **Arquivos:** `SchedulerService.ts` (tipo e disparo sem turno), `AgentController.ts` (desvio do
  `SCHEDULER_TRIGGER` para o executor de fonte), novo executor do nível 0 (provavelmente dentro do repositório ou
  ao lado dele; decidido com o código aberto).
- **Aceite:**
  - zero chamada ao modelo nas rodadas, medido no log;
  - duas responsabilidades na mesma fonte → uma consulta;
  - mudança real gera uma ocorrência; repetição não gera;
  - reinício no meio não perde o "último visto".
- **Testes:** integração com fonte HTTP local de teste; ponta a ponta com o agendador real em tempo curto; reinício
  da instância isolada.
- **Riscos:** o turno agendado de hoje e o disparo de fonte dividem o mesmo evento; o desvio não pode mudar os
  agendamentos existentes (S-tests do agendador entram no `--afetados`).

### RD-3 — Falha da fonte: classificação, disjuntor e cegueira

- **Objetivo:** "falha nunca é nada aconteceu" (ADR, seção 8).
- **Funcionalidades:**
  - observação × falha declarada na responsabilidade;
  - classificação transitória, credencial ou indeterminada;
  - retentativa curta pela `ProactiveRecovery`;
  - disjuntor por fonte (`CircuitBreaker` com estado salvo e restaurado);
  - credencial para na primeira;
  - "cega desde";
  - avisos determinísticos de falha e de volta (na RD-3, gravados como ocorrência; a entrega vem com a RD-4);
  - suspensão por cegueira longa;
  - recuperação pela diferença desde o último sucesso.
- **Valores necessários (D4):** falhas para abrir o disjuntor; espera inicial e teto; horas de cegueira até suspender.
- **Arquivos:** `src/core/CircuitBreaker.ts` (estado salvo), executor do nível 0, repositório.
- **Aceite:** fonte derrubada de propósito → uma ocorrência de falha e uma de volta, nunca "nada mudou"; disjuntor
  aberto sobrevive ao reinício; 401 não repete.
- **Riscos:** o `CircuitBreaker` atual é usado por provedores; a extensão não pode mudar o comportamento deles.

### RD-4 — Nível 2 e entrega imediata

- **Objetivo:** a ocorrência vira aviso.
- **Funcionalidades:**
  - fila sequencial lendo as ocorrências `pendente` do banco;
  - turno de nível 2 pelo consumidor do agendado;
  - filtro de ferramentas pela origem do turno: escopo "avisar" = nenhuma ferramenta; turno de responsabilidade não
    vê `schedule_tool` nem `memory_write`;
  - conversa da responsabilidade + aviso final na conversa do dono com o id da ocorrência (D10);
  - cabeçalho determinístico;
  - `CRITICO` e `ALTO` entregues na hora. `MEDIO` e `BAIXO` ficam `pendente`, visíveis, até a RD-8;
  - dono primeiro: enquanto um turno do dono roda, a fila só despacha `CRITICO`.
- **Arquivos:** `AgentLoop` (parâmetro de ferramentas permitidas; ADR-021), `AgentController.ts`, `AvisosDoDono`.
- **Aceite:** aviso no canal certo com cabeçalho; nenhuma ferramenta disponível no turno "avisar" (comprovado pelo
  registro do turno); reinício com ocorrência pendente → entregue depois de subir.
- **Testes:** filtro de ferramentas com modelo simulado; ponta a ponta com modelo real **só com autorização de
  cota**.
- **Riscos:** mexe no `AgentLoop`, que é central. A mudança é um parâmetro opcional; sem ele, nada muda.

### RD-5 — Gestão pela conversa e piloto

- **Objetivo:** a operadora cria e administra responsabilidades falando.
- **Funcionalidades:**
  - `schedule_tool`: tipo `vigia` e ações `update`, `silenciar` (por chave), `ocorrencias`, `explicar`;
  - `list`, `toggle` e cancelar para responsabilidades;
  - criação conforme o modo (D1);
  - ambiguidade vira pergunta;
  - piloto da D5 (serviço do homelab).
- **Valores necessários (D5):** qual serviço e qual consulta.
- **Aceite:** o fluxo inteiro pela conversa na instância isolada; SAFE pede aprovação com o comando, DEVELOPER e GOD
  criam e avisam; "por que você me avisou?" responde da tabela.
- **Riscos:** o modelo escolher a ação errada da ferramenta; medido com o modelo real, com autorização de cota.

### RD-6 — Nível 1 e faixa de prioridade

- **Objetivo:** interpretação só quando a regra pede.
- **Funcionalidades:** tipo novo no `ValidationEngine` (sem ferramentas, JSON fechado, `OBSERVER_MODEL`); faixa de
  prioridade (D17); lote por responsabilidade.
- **Aceite:** testes de injeção: instrução no assunto; pedido de silêncio; "URGENTE" tentando virar crítico.
- **Riscos:** custo por ocorrência; medido pelo perfil do juiz.

### RD-7 — Ações declaradas, silêncio por campo, orçamento e retenção

- **Funcionalidades:** ações com argumentos fixos e conferência antes de executar; silêncio por campo e por
  validade; orçamento diário (D12); retenção (D14).
- **Valores necessários:** D12 e D14.
- **Aceite:** ação com argumento vindo da fonte é recusada; orçamento esgotado suspende os níveis 1 e 2 e avisa
  uma vez.

### RD-8 — Entrega por prioridade e fila completa

- **Funcionalidades:** agrupamento de `MEDIO`; resumo de `BAIXO`; horário silencioso; teto por hora; repetição do
  `CRITICO`; aviso determinístico por prazo (D18); envelhecimento (D11); semáforo por provedor configurável; espera
  da fila no 429.
- **Valores necessários:** D11, D16 e D18.
- **Aceite:** fila cheia de `BAIXO` com um `CRITICO` chegando: o `CRITICO` sai primeiro; nada espera para sempre.

### RD-9 — Lugares e previsão por hora

- **Funcionalidades:** lugares no `OwnerProfileService` com coordenadas confirmadas; previsão `hourly` na
  ferramenta `weather` por coordenada.
- **Depende de:** A2 mesclado.

### RD-10 — Agenda, fonte derivada e cruzamento

- **Funcionalidades:** fonte ICS; fonte derivada no horizonte; junção por tempo, lugar e entidade; histerese por
  faixa; `perdida_por_falha`; lembretes calculados (ADR-046).
- **Valores necessários:** lugares e tempos de deslocamento (D6).
- **Aceite:** lugar desconhecido vira pergunta; oscilação na faixa não repete.

### RD-11 — Painel de responsabilidades

- **Funcionalidades:** lista, estado e cegueira, fontes e comando aprovado, silêncios, ocorrências com explicação,
  custos, pausar e cancelar.
- **Aceite:** navegação como pessoa leiga no fluxo completo.

### RD-12 — Webhook

- **Funcionalidades:** entrada por webhook para fontes que só empurram, gravando na mesma tabela de ocorrências.
- **Depende de:** A1 mesclado e decisão sobre endereço público.

## 4. Histórico de entregas

### RD-0 — Preparação (13/12/2026)

| Item | Ramo | Commit |
|---|---|---|
| A1: token da sessão fora da URL; download de backup por ticket (S518) | `fix/a1-token-fora-da-url` | `8cf38a0` |
| A2: a previsão não escolhe entre cidades homônimas (S519) | `fix/a2-cidade-homonima` | `550317f` |
| ADR-056 aceita na direção; este plano | `feat/adr-056-responsabilidades-delegadas` | `7df8abc` |

Evidências:
- **S518 (A1):** 17 verificações verdes. Contra o código antigo, 7 falham (o `?token=` abria `/api/config`).
- **A1 em execução real**, numa instância isolada com senha:
  - `?token=` devolveu 401;
  - o ticket devolveu 200 com o backup inteiro (561152 bytes);
  - o ticket em outra rota devolveu 401;
  - no painel, o link montado usa `?ticket=` e baixa sem cookie.
- **S519 (A2):** verde. Contra o código antigo, falha (usava a primeira cidade).
- **A2 em execução real**, contra o open-meteo:
  - "Curitiba" tem 3 homônimas exatas, "São Paulo" 7, "Maringá" 8, "Londrina" 3, "Florianópolis" 4;
  - "Nome, Estado" resolve.
- `--afetados`: 40/40 (A1) e 50/50 (A2). `tsc` sem erro nos dois.

### RD-1 — Fundação: dados, estados e avaliador (13/12/2026)

Ramo `feat/adr-056-responsabilidades-delegadas`, commit `ec3c0b0`. Sem mudança de comportamento para a operadora: nada dispara, nada
avisa. As tabelas são criadas no boot e ficam vazias até a RD-5.

**Arquivos:**
- novo `src/services/avaliadorDaCondicao.ts`, com funções puras:
  - condições `item_novo`, `item_mudou`, `comparar`, `em_lista`, `todas` e `alguma`;
  - veredito em três valores, com as comparações feitas;
  - validação da condição vinda de fora;
  - JSON e hash estáveis;
  - diferença contra o que já foi visto: novos, mudados com os campos que mudaram, iguais, sem chave e chave repetida.
- novo `src/services/ResponsabilidadesStore.ts`:
  - as três tabelas e seus índices;
  - máquina de estados pura (`decidirTransicao`), com a D1;
  - validação da especificação;
  - chave estável da fonte;
  - o repositório: fontes compartilhadas, responsabilidades versionadas, transições com motivo e data, ocorrências
    com deduplicação por episódio;
  - auditoria.
- alterado `src/services/OwnerProfileService.ts`: evento `responsabilidade` no `owner_audit_log` e
  `auditarResponsabilidade()`.
- alterado `src/core/AgentController.ts`: cria o repositório no boot, ao lado do agendador; `getResponsabilidades()`.
- novo `src/__tests__/regression/S520_ResponsabilidadesFundacao.test.ts`.

**Testes e evidências:**
- **S520:** 87 verificações verdes. Cobre avaliador, validação, diferença, máquina de estados nos três modos,
  especificação, chave da fonte, e o repositório em SQLite real num arquivo, com reabertura do banco.
- **O teste reprova código errado.** Três versões quebradas de propósito; cada uma reprovou:
  - campo ausente tratado como "falso": 4 falhas;
  - regra do SAFE removida: 3 falhas;
  - índice de deduplicação sem `UNIQUE`: 4 falhas.
- `npx tsc --noEmit`: sem erro.
- `--afetados`: 110 selecionados. 109 passaram, 0 falharam e 1 foi ignorado: S167 ou S168, que exigem o pacote opcional
  `newclaw-kernel-adapter`, ausente nesta máquina. Ignorar é a convenção do executor (código 77, com motivo); a mudança
  não toca o gate do kernel.
- **Execução real**, numa instância isolada (porta própria, cópia de um banco de teste que já existia, sem modelo):
  - o boot criou as 3 tabelas e os 4 índices no banco existente: zero erro no log, painel com HTTP 200;
  - responsabilidade gravada com o modo lido do perfil real (`safe`): ativar sem aprovação foi recusado, com
    aprovação ativou, e a recusa ficou no `owner_audit_log` com `blocked=1`;
  - **reinício:** depois de parar e subir de novo, a responsabilidade continuava ativa, a ocorrência continuava
    aberta e a mesma chave não abriu outra;
  - **modos:** com o modo trocado pela API real (`PUT /api/system/capability-mode`), DEVELOPER e GOD ativaram sem
    aprovação e reusaram a mesma fonte. O modo foi devolvido para SAFE.
- **Build:** não há build Debug/Release no projeto (seção 1.3). O `tsc` e o boot real por `ts-node` cobrem o
  equivalente.

**Decisões técnicas:**
- O "último visto" da fonte fica como JSON na própria linha (`vistos`), com o hash do item e o hash de cada campo de
  primeiro nível. Basta para dizer quais campos mudaram sem guardar o item inteiro. O risco de volume está na seção 6.
- A deduplicação é um índice único parcial (`WHERE encerrada_em IS NULL`). Sem lógica de aplicação, vale também depois
  de reiniciar e com duas gravações concorrentes.
- A ocorrência guarda a regra inteira e a versão da especificação do momento. A explicação não depende da versão atual.
- Os intervalos não têm padrão no código. O intervalo da fonte é o menor pedido pelas responsabilidades ativas; sem
  nenhuma ativa, é `null` e a fonte fica parada.
- Texto numérico ("95") não é convertido para número: a comparação dá `indeterminado`. A fonte declara o tipo.
- O avaliador aceita só os seis tipos de condição. Regex não está entre eles (ADR seção 4).

**Desvios:** nenhum em relação à ADR.

**Problemas resolvidos na sprint:**
- ao gravar a memória local depois do commit, um heredoc sem aspas fez o shell executar o documento de sprints como
  script;
- a execução parou num erro de sintaxe na linha 5 e não alterou nenhum arquivo do ramo (`git status` limpo);
- a memória foi corrigida.

### RD-2 — Nível 0: fonte compartilhada no agendador (13/12/2026)

Ramo `feat/adr-056-responsabilidades-delegadas`, commit `3c01d93`. As fontes passam a ser consultadas de verdade, sem modelo, e as
mudanças viram ocorrências `pendente` no banco. Nada é avisado ainda: a entrega é a RD-4. Sem responsabilidade
criada, nada roda; criar pela conversa é a RD-5.

**Arquivos:**
- novo `src/services/VigiaDasFontes.ts`:
  - relógio por fonte: uma tarefa `vigia_fonte` no `SchedulerService`, que cria, troca o intervalo, pausa e retoma;
  - cron com deslocamento fixo derivado da chave;
  - consulta pela ferramenta ou pelo comando aprovado;
  - a saída vira itens, com `_fonte.statusHttp` e `_fonte.codigoDeSaida`;
  - comparação com o último visto, avaliação das regras e ocorrências, numa transação;
  - log `[VIGIA]` em toda rodada.
- alterado `src/services/ResponsabilidadesStore.ts`:
  - intervalos aceitos;
  - ferramentas que servem de fonte (`api_request` só com GET);
  - coluna `aprovada_na_versao` (D1);
  - aviso `aoMudarFontes`;
  - `definirTarefaDaFonte`, `fontesEmUso`, `registrarRodada` e `emTransacao`.
- alterado `src/tools/api_request.ts` e `src/loop/agentLoopTypes.ts`: `ToolResult.statusHttp`, como já existia
  `exitCode`.
- alterado `src/core/AgentController.ts`:
  - cria a vigia;
  - o disparo de tarefa de fonte vai para o nível 0 antes de qualquer turno;
  - confere o relógio das fontes antes do `startAll`;
  - executa a ferramenta pelo registro, com o estado ligado ou desligado, validação de argumentos e segredos
    (ADR-019).
- novo `src/__tests__/regression/S521_NivelZeroDasResponsabilidades.test.ts`.

**Testes e evidências:**
- **S521:** 68 verificações verdes. Usa SQLite real em arquivo, o agendador real, reinício e a `api_request` real
  contra um servidor HTTP local. A S520 continua verde.
- **O teste reprova código errado.** Seis versões quebradas de propósito; cada uma reprovou:
  - primeira rodada que avisa: 2 falhas;
  - falha da ferramenta tratada como lista vazia: 3;
  - sem a trava do modo: 3;
  - fonte que não pausa: 1;
  - condição falsa que não encerra o episódio: 5;
  - cron sem deslocamento: 1.
- `npx tsc --noEmit`: sem erro.
- `--afetados`: 281 selecionados, porque `agentLoopTypes` é central. 280 passaram, 0 falharam e 1 foi ignorado: S501,
  que precisa da dependência opcional `puppeteer-core`, ausente nesta máquina.
- **Execução real**, numa instância isolada (porta própria, sem modelo: `OLLAMA_URL` aponta para uma porta morta).
  As fontes eram um servidor HTTP de teste e um comando `cmd /c type` lendo um arquivo JSON:
  - **o boot agendou as duas fontes:** tarefas #1 e #2, cron `* * * * *`. As três responsabilidades tinham sido
    gravadas antes de subir;
  - **compartilhamento:** duas responsabilidades na mesma fonte, com 60 s e 120 s, fizeram uma consulta por minuto. O
    servidor recebeu 7 GET em 7 rodadas;
  - **primeira rodada** só gravou. A seguinte foi "iguais 2, abertas 0, sem modelo";
  - **mudança real** (`db` → 503 no JSON): abriu as ocorrências #1 e #2, uma por responsabilidade. A rodada seguinte
    só repetiu. A volta para 200 encerrou as duas;
  - **modos:**
    - no SAFE, o comando de uma responsabilidade criada no GOD sem aprovação ficou **BLOQUEADO**;
    - no DEVELOPER, trocado pela API real, rodou, e o disco em 95% abriu a ocorrência #3 `CRITICO`;
    - de volta ao SAFE, bloqueou de novo (ADR seção 10).
  - **falha real** (HTTP 503 do servidor): registrada como "FALHOU", sem mexer nas ocorrências;
  - **reinício:** com a instância parada, um disparo passou. Ao subir, o disparo perdido rodou uma vez por fonte, sem
    duplicar tarefa e sem reabrir o que estava aberto;
  - **zero chamada a modelo:** o log só tem as linhas de configuração do provedor; nenhum erro além do 503 provocado.
- **Medição (P5):** o último visto em JSON custa por rodada:

  | Itens | Tempo | Tamanho |
  |---|---|---|
  | 1000 | 31 ms | 221 KiB |
  | 5000 | 101 ms | 1,1 MiB |
  | 20000 | 469 ms | 4,4 MiB |

**Decisões técnicas:**
- **Intervalos aceitos:** os que o cron do agendador representa exatamente. São os divisores de 60 minutos e de
  24 horas, de 60 s a 86400 s; outro valor é recusado com a lista. A alternativa, um relógio próprio em segundos,
  duplicaria o agendador (ARCH-REUSE).
- **Tarefa da fonte:** usa a conversa `vigia`, que nenhuma conversa real tem. Assim o `schedule_tool` não a lista, não
  a apaga e não a desliga.
- **Permissão:** antes de cada consulta, `ToolRegistry.requiresAuthorization` diz se o modo atual pede aprovação. Se
  pede, a fonte só roda se a versão atual de alguma das suas responsabilidades foi aprovada pelo dono. A aprovação fica
  em `aprovada_na_versao` e cai quando a especificação muda.
- **Falha na RD-2:** fica no log e não mexe em nada. Classificação, cegueira, disjuntor e aviso são da RD-3.
- **Fontes aceitas:** `api_request` GET e comando (`exec_command`, `ssh://` com `host`). A `weather` entra na RD-9.

**Desvio — precisa da decisão da operadora (P6):** a ADR, na seção 4, diz que "quem pediu mais devagar é avaliado a
cada k rodadas". **Não implementei isso.** Toda rodada avalia todas as responsabilidades ativas da fonte.

O motivo: o último visto é da fonte, e não de cada responsabilidade. Se a responsabilidade lenta pulasse rodadas, um
item novo ou mudado visto numa rodada pulada já estaria "igual" quando chegasse a vez dela, e ela **perderia o
evento**. Avaliar não custa modelo; o custo da fonte (a consulta) já é o menor intervalo pedido.

Efeito colateral: quem pediu 120 s pode receber a ocorrência no ritmo de 60 s, se outra responsabilidade pedir 60 s na
mesma fonte.

**Problemas encontrados e resolvidos:**
- o cron de 1 hora saía `m 0/1 * * *`; corrigido para `m * * * *`;
- um teste esperava errado no caso do `_fonte.statusHttp` e foi corrigido;

## 5. Decisões técnicas e desvios

| Data | Sprint | Decisão ou desvio | Motivo |
|---|---|---|---|
| 13/12 | RD-0 | A1 resolvido com ticket HMAC de um minuto, preso ao caminho exato de `/api/maintenance/backup/` | O token da sessão não expira; o download nativo precisa de autenticação na URL |
| 13/12 | RD-0 | A2 só conta homônimas de **nome igual** | A busca do open-meteo é aproximada ("Curitiba" trazia "Curitibanos" e um aeroporto). Achado na execução real |
| 13/12 | RD-0 | A1 e A2 em ramos próprios a partir do `main`, fora do ramo da implementação | Cada um vira um PR pequeno, como a ADR pede |
| 13/12 | RD-2 | Intervalos restritos aos que o cron representa exatamente (60 s a 86400 s) | Reusar o agendador sem relógio próprio; sem arredondar o pedido |
| 13/12 | RD-2 | Aprovação do dono por versão da especificação (`aprovada_na_versao`) e trava do modo antes de cada consulta | D1 e ADR seção 10: "se o modo cair, o gate volta a pedir aprovação" |
| 13/12 | RD-2 | `ToolResult.statusHttp` na `api_request` | Status HTTP como fato estruturado, não como texto do erro |
| 13/12 | RD-2 | **Desvio (P6):** toda rodada avalia todas as responsabilidades da fonte; o "a cada k rodadas" da ADR, seção 4, ficou de fora | Pular rodadas perde item novo ou mudado, porque o último visto é compartilhado |

## 6. Pendências e riscos

| # | Pendência ou risco | Dono | Situação |
|---|---|---|---|
| P1 | **A2 muda o uso da previsão.** Medido: quase toda cidade grande tem homônima exata. Sem estado, a ferramenta devolve as candidatas, e o modelo precisa de mais uma chamada (ou pergunta). A instrução da ferramenta pede o estado. Alternativa: devolver a primeira e listar as outras como fato. Decisão da operadora antes do merge do A2 | Operadora | Aberta |
| P2 | Valores D4, D5, D11, D12, D14, D16 e D18 (ADR, seção 13) | Operadora | Abertas; cada sprint só começa com os seus |
| P3 | Ramos locais sem push: `feat/adr-056-responsabilidades-delegadas`, `fix/a1-token-fora-da-url`, `fix/a2-cidade-homonima` | Operadora | Aguarda autorização |
| P4 | Testes de ponta a ponta com modelo real (RD-4 em diante) gastam cota de nuvem | Operadora | Pedir antes |
| P5 | Volume do "último visto" em JSON numa fonte com milhares de itens | RD-2 | **Fechada:** medido na RD-2 (5000 itens ≈ 100 ms e 1,1 MiB por rodada). Fica em JSON; volta a ser aberta se uma fonte real passar de ~5000 itens no horizonte |
| P6 | Desvio da RD-2: avaliar toda rodada em vez de "a cada k rodadas" (ADR seção 4) | Operadora | Aberta: aceitar o desvio, e a ADR ganha a correção, ou pedir outra saída |
| P7 | Item que some da observação deixa o episódio aberto (nada o avalia). Precisa de regra para "sumiu" | RD-3 ou RD-4 | Aberta |
| P8 | Veredito indeterminado (campo ausente) só vai para o log; o aviso de "indeterminado" é da RD-3 e da RD-4 | RD-3/RD-4 | Aberta |
| P9 | A volta ao normal só encerra o episódio; o aviso de volta (D15) é da RD-4 | RD-4 | Aberta |
