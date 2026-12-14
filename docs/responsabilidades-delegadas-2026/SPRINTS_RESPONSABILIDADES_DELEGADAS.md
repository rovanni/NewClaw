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
| RD-3 | Falha da fonte: classificação, disjuntor e cegueira | 1 | RD-2 | D4 (dado 13/12) | **Concluída** (local, 13/12) |
| RD-4 | Nível 2 e entrega dos avisos (`CRITICO` e `ALTO`) | 1 | RD-2 | D18 e teto da D16 (dados 14/12) | **Concluída** (local, 14/12), com ponta a ponta no Qwen4 local |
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
- **Valores (D4, dados em 13/12):**
  - 3 rodadas seguidas com falha abrem o disjuntor;
  - 2 consultas seguidas com sucesso fecham;
  - teto de 15 s para HTTP e de 30 s para comando;
  - a espera entre testes é o intervalo do agendador;
  - a retentativa dentro da rodada usa a espera crescente da `ProactiveRecovery`.
- **Sem valor:** as horas de cegueira até suspender. Sem esse valor, não há suspensão automática.
- **Funcionalidades:**
  - **observação × falha:** a definição da fonte declara que resultados são observação, como status HTTP, código de
    saída ou "sem resposta", e os campos fixos do item que esse resultado representa. O resto é falha;
  - **classificação por sinal estruturado:**
    - transitória: prazo esgotado, erro de rede, HTTP 5xx ou 429, ou os padrões de `transientErrorPatterns` no texto do
      comando;
    - credencial: HTTP 401 ou 403, ou código declarado;
    - indeterminada: o resto;
  - **retentativa:** uma, só para a transitória com o disjuntor fechado. É o mesmo `maxRetries` e a mesma espera da
    `ProactiveRecovery`, agora exportada como função;
  - **disjuntor por fonte:** usa o `CircuitBreaker`, com a API manual. O estado é salvo em `vigia_fontes` e restaurado a
    cada rodada e no reinício. O `CircuitBreaker` ganha só `exportarEstado` e `restaurarEstado`;
  - **credencial:** para na primeira falha. A fonte pausa e só volta quando o dono libera (`liberarCredencialDaFonte`,
    auditado; o pedido pela conversa é da RD-5);
  - **"cega desde"** em cada responsabilidade da fonte, a partir da primeira falha;
  - **ocorrência de falha:** uma por responsabilidade, quando o disjuntor abre ou a credencial falha. A prioridade é a
    maior das regras daquela fonte (ADR seção 7);
  - **ocorrência de volta:** quando o disjuntor fecha. A entrega das duas é da RD-4;
  - **recuperação:** compara com o último sucesso, que a falha nunca altera;
  - **prazo nas ferramentas:**
    - `api_request` ganha o parâmetro opcional `timeout`, com `prazoEsgotado` e `erroDeRede` no resultado;
    - `exec_command` marca `prazoEsgotado` quando o teto dele estoura.
- **Fora da RD-3:**
  - suspensão por cegueira (falta valor);
  - `perdida_por_falha` (janela com hora é da RD-9);
  - entrega dos avisos (RD-4).
- **Arquivos:**
  - `src/services/VigiaDasFontes.ts` e `src/services/ResponsabilidadesStore.ts`;
  - `src/core/CircuitBreaker.ts` e `src/loop/ProactiveRecovery.ts`;
  - `src/tools/api_request.ts`, `src/tools/exec_command.ts` e `src/loop/agentLoopTypes.ts`;
  - novo teste S522.
- **Critérios de aceite:**
  - **A1:** uma ou duas falhas seguidas não abrem o disjuntor e não criam ocorrência. A terceira abre o disjuntor e cria
    uma ocorrência de falha por responsabilidade, com a maior prioridade.
  - **A2:** a rodada com falha não altera o último visto, não avalia regra e não encerra ocorrência.
  - **A3:** depois de aberto:
    - um sucesso não declara a volta;
    - dois sucessos declaram a volta: a ocorrência de falha é encerrada, a de volta é criada e o "cega desde" é limpo;
    - uma falha no meio volta a abrir o disjuntor sem nova ocorrência.
  - **A4:** o que mudou durante a falha aparece na volta como novo ou mudado, comparado com o último sucesso.
  - **A5:** HTTP 401 cria a ocorrência de falha na primeira vez e pausa a fonte, que não é consultada até o dono liberar.
  - **A6:** a transitória tenta mais uma vez dentro da rodada. A credencial e a indeterminada não tentam.
  - **A7:** o estado do disjuntor, as falhas seguidas e o "cega desde" sobrevivem ao reinício.
  - **A8:** um resultado declarado como observação vira item e regra, e não conta como falha.
  - **A9:** o prazo esgotado de HTTP e de comando é transitório, por sinal estruturado, não por texto.
  - **A10:** sem mudança no comportamento do `CircuitBreaker` dos provedores, nem da `api_request` e do
    `exec_command` sem `timeout`.
  - **A11:** a trava do modo continua valendo. "Bloqueada pelo modo" não conta como falha da fonte.
- **Testes:**
  - S522, com unidade, integração em SQLite real com o agendador real e falhas provocadas, e de ponta a ponta com a
    `api_request` e o `exec_command` reais;
  - as quebras propositais;
  - `--afetados`;
  - a instância isolada.
- **Riscos:**
  - o `CircuitBreaker` é usado pelos provedores: a extensão só acrescenta métodos;
  - a `api_request` sem `timeout` continua sem teto.

### RD-4 — Nível 2 e entrega dos avisos

- **Objetivo:** a ocorrência vira aviso, entregue com garantia, sem o modelo decidir o que é evento.
- **Pedido da operadora (14/12/2026), além do plano original:**
  - fila persistente de entrega (padrão Outbox);
  - identificador único e idempotência;
  - tentativas com espera crescente;
  - pendentes sobrevivem ao reinício;
  - avisos de abertura, de falha da fonte e de recuperação;
  - nada de duplicação nem inundação;
  - sucesso e falha de entrega registrados;
  - canal fora do ar não apaga nada;
  - canais novos entram sem mudar a fila;
  - geração e entrega separadas.
- **Valores dados pela operadora em 14/12/2026:**
  - texto do aviso: cabeçalho determinístico mais o texto do modelo (nível 2), como no plano;
  - espera entre tentativas de envio: 1 min, dobrando até 30 min, sem limite de tentativas;
  - cópia nos avisos do painel depois de 3 falhas seguidas do canal, sem parar de tentar o canal;
  - teto contra inundação: só o `limites.avisosPorHora` da responsabilidade; sem valor declarado, sem teto. O
    `CRITICO` fura o teto;
  - D18 (revista em 14/12 pela ADR-027, sem prazo):
    - o modelo trabalhando é esperado;
    - o modelo que falhou → só o cabeçalho;
    - o dono ocupado → o aviso espera o turno terminar.
  - O `CRITICO` sai na hora só com o cabeçalho, e o texto do modelo vem como complemento (P16).
- **Desenho:**
  - **Geração × entrega.** A `VigiaDasFontes` só grava ocorrências. O `EntregaDosAvisos` lê as ocorrências do
    banco e cria as entregas (ADR seção 9: a fila é uma visão do banco). É o Outbox na forma de leitor do banco
    (*polling publisher*): a tabela de ocorrências já é o registro durável do evento.
  - **Fila:** tabela `vigia_entregas`, com uma entrega por ocorrência e motivo, e `vigia_entregas_tentativas`, com
    cada tentativa do modelo e do envio.
  - **Idempotência:** a chave única `ocorrencia:<id>:<motivo>` vale contra varredura repetida. A tomada da entrega é
    compare-and-set (`pendente` → `enviando`) e vale contra dois despachos ao mesmo tempo. O texto é composto uma vez
    e gravado; o reenvio usa o mesmo texto.
  - **Motivos:**
    - `ocorrencia`: a condição, a falha da fonte ou a volta da fonte;
    - `volta_ao_normal`: a condição deixou de valer, só com `avisarVoltaAoNormal` (D15).
  - **Ordem:** a volta só sai depois da entrega da sua origem. Entre as prontas, `CRITICO` vem primeiro e, dentro
    da classe, a mais antiga.
  - **Entrega garantida pelo menos uma vez:**
    - o envio só conta como entregue com a confirmação do canal (`NormalizedResponse.confirmarEntrega`);
    - Telegram e Discord passam a devolver o erro quando a confirmação é pedida;
    - os outros chamadores não mudam;
    - um envio cortado por reinício volta para a fila marcado como reenvio, e o texto avisa que pode ter chegado
      antes.
  - **Destino:** o de `AvisosDoDono.destinoDoDisparo` (ADR-049), lido na hora. Um canal sem push vai para o painel.
  - **Nível 2:**
    - o turno do `AgentLoop` roda na conversa `responsabilidade:<id>` (D10), com `ChannelContext.ferramentasPermitidas`;
    - com escopo `avisar` ou `perguntar`, nenhuma ferramenta. As ações declaradas (`acoes`) são da RD-7: até lá,
      o turno também roda sem ferramenta;
    - falha do modelo = os sinais estruturados `providerFailure`, `groundingBlock`, `concurrentTurnRejected`, exceção
      ou texto vazio. Nunca a leitura do texto;
    - dono primeiro: com um turno do dono em andamento (`turnos_em_andamento`, ADR-050), o `ALTO` espera; o
      `CRITICO`, não.
  - **Histórico:** o aviso entregue também é gravado na conversa de destino, como faz o agendador, para o dono
    perguntar "por quê" no turno seguinte.
- **Critérios de aceite:**
  - **A1** cada ocorrência `CRITICO` ou `ALTO` pendente vira uma entrega; `MEDIO` e `BAIXO`, não (RD-8);
  - **A2** varrer de novo e despachar ao mesmo tempo nunca duplicam a entrega nem o envio;
  - **A3** canal com erro: a tentativa conta e a próxima sai em 1, 2, 4, 8, 16 e depois 30 min, com o mesmo texto;
  - **A4** reinício: a pendente sai depois de subir; a cortada no envio sai como reenvio;
  - **A5** abertura, falha da fonte e volta da fonte são entregues; a volta ao normal só com D15; a volta nunca sai
    antes da origem;
  - **A6** o `limites.avisosPorHora` segura o `ALTO` sem perder nada; o `CRITICO` fura;
  - **A7** cada tentativa fica gravada; a ocorrência vira `avisada`, com o canal e a hora;
  - **A8** canal fora: nada é apagado; depois de 3 falhas seguidas, cópia no painel, e o canal continua sendo
    tentado;
  - **A9** a fila não conhece canal: o destino vem do `AvisosDoDono` e o envio do `MessageBus`;
  - **A10** a `VigiaDasFontes` não ganha código de entrega;
  - **A11** nível 2:
    - o cabeçalho sempre vem antes do texto do modelo;
    - o turno roda com 0 ferramentas, e a execução de uma ferramenta pedida pelo modelo é recusada;
    - `CRITICO` sai na hora (o texto do modelo vem como complemento);
    - `ALTO` espera o modelo trabalhando e sai só com o cabeçalho se ele falhar;
    - o dono tem a vez;
  - **A12** o cabeçalho não leva URL, comando nem segredo; o texto inteiro passa por `mascararSegredos`.
- **Arquivos:** `AgentLoop` (parâmetro de ferramentas permitidas; ADR-021), `agentLoopTypes.ts`, `ChannelAdapter.ts`,
  `MessageBus.ts`, `TelegramAdapter.ts`, `DiscordAdapter.ts`, `AgentController.ts`, `ResponsabilidadesStore.ts`
  (marcar o resultado), novo `EntregaDosAvisos.ts`.
- **Testes:**
  - unitários, negativos e de integração com modelo e canal simulados;
  - instância isolada sem modelo;
  - ponta a ponta com modelo real **só com autorização de cota**, pedida com a estimativa de chamadas e tokens.
- **Riscos:**
  - mexe no `AgentLoop`, que é central. A mudança é um parâmetro opcional; sem ele, nada muda;
  - o Telegram divide texto acima de 4096 caracteres: se a 2ª parte falhar, o reenvio repete a 1ª. Não há chave de
    idempotência na API do Telegram.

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

### RD-3 — Falha da fonte: classificação, disjuntor e cegueira (13/12/2026)

Ramo `feat/adr-056-responsabilidades-delegadas`, commit `67c0f74`. Valores da D4 dados pela operadora no mesmo dia.

**Arquivos:**
- `src/services/VigiaDasFontes.ts`:
  - `LIMITES_D4`;
  - `classificarFalha`, `observacaoDeclarada` e `maiorPrioridadeDaFonte`;
  - retentativa só da transitória;
  - disjuntor restaurado do banco a cada rodada;
  - `registrarFalha` e `registrarSucesso`, com as ocorrências de falha e de volta;
  - a fonte parada por credencial fica pausada no agendador, inclusive depois do reinício.
- `src/services/ResponsabilidadesStore.ts`:
  - definição da fonte com `camposFixos`, `observacao` e `credencial`, que entram na chave; fontes antigas mantêm a
    chave;
  - colunas `sucessos_seguidos`, `falha_atual` e `vigia_ocorrencias.tipo`, com migração de banco antigo;
  - `gravarDisjuntor`, `marcarCegueira`, `liberarCredencialDaFonte` (auditado) e `ocorrenciasAbertasDaFonte`.
- `src/core/CircuitBreaker.ts`: só `exportarEstado` e `restaurarEstado`.
- `src/loop/ProactiveRecovery.ts`: a espera virou a função exportada `esperaDeRetentativaMs`, com a mesma fórmula.
- `src/tools/api_request.ts`: `timeout` opcional, `prazoEsgotado` e `erroDeRede` (código do sistema, como
  `ECONNREFUSED`).
- `src/tools/exec_command.ts`: `prazoEsgotado` quando o teto pedido estoura.
- `src/loop/agentLoopTypes.ts`: os dois campos novos do `ToolResult`.
- Testes:
  - novo: `S522_FalhaDaFonte.test.ts`;
  - `S520` ajustado: com a `regra` podendo ser `null`, o teste a lê com `?.` e confere o `tipo`.

**Testes e evidências:**
- **S522:** 92 verificações verdes, cobrindo os critérios A1–A11 da seção 3.
  - Unidade: classificação, observação, chave, validação e `CircuitBreaker`.
  - Integração: SQLite real em arquivo e o agendador real.
  - Ponta a ponta: `api_request` real contra um servidor HTTP local, com prazo, 401 e conexão recusada; `exec_command`
    real com prazo; a rodada real com retentativa e espera reais.
- **S520 e S521:** continuam verdes.
- **O teste reprova código errado.** Dez versões quebradas de propósito; cada uma reprovou entre 1 e 31 verificações:
  - falha que abre ocorrência sem o disjuntor abrir: 4;
  - falha tratada como lista vazia: 31;
  - credencial tratada como transitória: 11;
  - disjuntor que não restaura o estado salvo: 15;
  - toda classe tentando de novo: 3;
  - volta com um sucesso: 10;
  - observação ignorada: 4;
  - sem `semResposta=false`: 1;
  - bloqueio do modo contado como falha: 2;
  - falha sem marcar a cegueira: 4.
- `npx tsc --noEmit`: sem erro.
- `--afetados`: 364 selecionados, porque a mudança alcança `ToolResult`, `CircuitBreaker` e `exec_command`. 361
  passaram, 0 falharam e 3 foram ignorados por dependência opcional ausente: S167 e S168 (`newclaw-kernel-adapter`) e
  S501 (`puppeteer-core`). Depois do último ajuste (rótulo das voltas), S520, S521 e S522 rodaram de novo e passaram.
- **Execução real**, numa instância isolada, sem modelo, sobre **uma cópia do banco real da RD-2**. A fonte HTTP era um
  servidor de teste cujo status e atraso eu controlava:
  - **migração:** as colunas foram criadas no banco existente; as chaves das duas fontes continuaram iguais; as
    ocorrências antigas viraram `condicao`;
  - **disjuntor:**
    - três rodadas com 503, com duas requisições cada (retentativa de 400 ms), deixaram o disjuntor fechado, fechado e
      aberto;
    - na terceira, as ocorrências de falha #4 e #5, `ALTO`, uma por responsabilidade;
    - "cega desde" na primeira falha;
  - **reinício com o disjuntor aberto:** banco com `OPEN`, 3 falhas e a cegueira. Depois de subir, a falha seguinte
    contou como a 4ª, sem retentativa e sem ocorrência nova;
  - **rede real:** servidor derrubado → `ECONNREFUSED`, transitória;
  - **prazo real de 15 s:** servidor com 20 s de atraso. Requisição às :12:00, falha "prazo esgotado" às :12:15;
  - **volta:**
    - o primeiro sucesso deixou o disjuntor meio-aberto e já mostrou o que mudou durante a queda: `web` em 500 abriu as
      ocorrências #6 e #7, e o `cache` apareceu como novo;
    - o segundo sucesso fechou o disjuntor, encerrou as falhas #4 e #5 e registrou as voltas #8 e #9;
  - **credencial (401):**
    - uma requisição só, com as ocorrências #10 e #11 abertas na hora e a tarefa da fonte pausada;
    - nenhuma requisição nos minutos seguintes, **nem depois de reiniciar a instância**;
  - **modo:** a fonte de comando, bloqueada no SAFE, ficou com o disjuntor fechado e 0 falhas;
  - **sem erro e sem modelo:** nenhuma linha de erro nos três logs de subida, nenhuma chamada a modelo, painel em
    HTTP 200.

**Decisões técnicas:**
- **Observação × falha na definição da fonte.** A ADR diz que "a responsabilidade declara" quais resultados são
  observação. A declaração fica na definição da fonte que a responsabilidade cria, com os `camposFixos` que identificam
  o item observado. Como entra na chave, duas responsabilidades que leem o mesmo 503 de jeitos diferentes não dividem a
  fonte.
- **Sinal estruturado antes do texto.** `prazoEsgotado` e `erroDeRede` viraram campos do `ToolResult`, como o
  `exitCode` e o `statusHttp`. O texto só é usado no comando, pelos padrões compartilhados que a ADR cita.
- **Disjuntor.** É o `CircuitBreaker` existente, recriado a partir do banco a cada rodada, e o banco é a única fonte de
  verdade. Os disjuntores da vigia não entram no `circuitRegistry`, então o painel dos provedores não muda.
- **Retentativa.** Uma, a mesma quantidade (`maxRetries`) que a `ProactiveRecovery` usa para ferramentas de rede, e só
  com o disjuntor fechado. Aberto, cada rodada agendada é o teste.
- **Rodada meio-aberta.** O sucesso nessa rodada é dado real: atualiza o último visto e avalia as regras. A volta só
  vem no segundo sucesso seguido (D4).
- **A volta é um fato, não um episódio.** A ocorrência de volta nasce encerrada, `pendente` de entrega na RD-4.
- **Bloqueio pelo modo** é política do dono, não falha da fonte: não conta no disjuntor nem marca cegueira.

**Limites conhecidos:**
- **Mensagens do ssh.** "Connection timed out" e "Connection refused" do ssh não casam os padrões compartilhados e
  ficam indeterminadas. Contam no disjuntor do mesmo jeito, mas sem retentativa. Ampliar a lista é decisão de projeto
  (`transientErrorPatterns` é compartilhado com `GoalEvaluator` e `ProactiveRecovery`).
- **Liberar a credencial** existe no repositório e está testado, mas não tem caminho pela conversa nem pelo painel. Isso
  vem na RD-5, quando a responsabilidade nasce pela conversa.
- **Fora desta sprint:**
  - suspensão por cegueira longa: sem o valor de horas, não há suspensão (ADR seção 8, item 7);
  - `perdida_por_falha`: janela com hora é da RD-9.

**Problemas encontrados e resolvidos:**
- **Rótulo errado no log.** Na instância real, as ocorrências de volta apareciam como "abertas", embora nasçam
  encerradas. Ganharam campo (`voltas`) e rótulo próprios, e o S522 agora verifica isso.
- **Teste esperava o valor errado.** O agendador devolve `active` como 0/1, não como `false`.

### RD-4 — Nível 2 e entrega dos avisos (14/12/2026)

- **Implementado:**
  - fila persistente `vigia_entregas` + `vigia_entregas_tentativas` no novo `src/services/EntregaDosAvisos.ts`;
  - a fila lê as ocorrências do banco; a `VigiaDasFontes` não mudou;
  - idempotência pela chave única `ocorrencia:<id>:<motivo>`, mais a tomada por compare-and-set e o texto composto
    uma vez;
  - espera de 1 min dobrando até 30 min, sem limite de tentativas;
  - cópia no painel na 3ª falha seguida do canal;
  - teto pelo `limites.avisosPorHora`, que o CRITICO fura;
  - ordem: a volta só sai depois da origem, e o CRITICO vem primeiro;
  - volta ao normal (D15) e volta da fonte (P9);
  - D18 sem prazo (ADR-027): CRITICO na hora, ALTO só com o cabeçalho quando o modelo falha;
  - dono primeiro;
  - descarte (sem apagar) da entrega de responsabilidade cancelada.
  - **Cabeçalho determinístico:**
    - classe, responsabilidade, id da ocorrência, regra, valor visto, item, campos, horário local;
    - a fonte só por id e ferramenta, nunca URL ou comando;
    - o texto inteiro passa por `mascararSegredos`.
  - **Nível 2:**
    - `AgentLoop.process` na conversa `responsabilidade-<id>` (D10), com `ChannelContext.ferramentasPermitidas = []`;
    - falha do modelo por sinal estruturado (`providerFailure`, `groundingBlock`, `concurrentTurnRejected`, exceção,
      texto vazio).
  - **Filtro de ferramentas no `AgentLoop`:**
    - `registroDoTurno`, `ferramentaDoTurno` e `filtrarPelaOrigemDoTurno`;
    - aplicado na lista do turno, no catálogo da ADR-021, no `carregar_ferramenta` e em todos os caminhos de execução
      (nativo, protocolo JSON, entrega, atalho do roteador, retentativas e retomada de autorização);
    - sem o parâmetro, nada muda.
  - **Confirmação de entrega:**
    - `NormalizedResponse.confirmarEntrega`;
    - o `MessageBus` recusa canal sem adaptador ou sem `sendToChat`;
    - Telegram e Discord devolvem o erro em vez de só registrá-lo;
    - só quem pede a confirmação vê a diferença.
  - **Integração no `AgentController`:**
    - despacho depois de cada rodada da vigia;
    - no boot, recupera os envios cortados e despacha;
    - `parar()` no desligamento;
    - o aviso também entra no histórico da conversa.
  - **`ResponsabilidadesStore`:** `marcarResultadoDaOcorrencia` e `registrarUltimoAviso`.
- **Arquivos:**
  - `src/services/EntregaDosAvisos.ts` (novo), `src/services/ResponsabilidadesStore.ts`, `src/loop/AgentLoop.ts`,
    `src/loop/agentLoopTypes.ts`;
  - `src/channels/ChannelAdapter.ts`, `src/channels/MessageBus.ts`, `src/channels/TelegramAdapter.ts`,
    `src/channels/DiscordAdapter.ts`, `src/core/AgentController.ts`;
  - `src/__tests__/regression/S523_EntregaDosAvisos.test.ts` (novo), `S71_UnifiedIntentRouter_ContextualClassification.test.ts` (recenseamento);
  - ADR-056 (seções 1, 7, 9, 13 e 14) e este plano.
- **Decisões técnicas:**
  - Outbox como leitor do banco, sem escrever na transação da geração. A ocorrência já é o evento durável, e assim
    geração e entrega ficam separadas;
  - pelo menos uma vez, com o reenvio marcado no texto;
  - sem o modelo configurado (dependência ausente), o aviso sai só com o cabeçalho, sem esperar;
  - "dono ocupado" = qualquer linha em `turnos_em_andamento`. Numa instalação de um dono só, é o turno dele;
  - o escopo `acoes` também roda sem ferramenta até a RD-7.
- **Testes:**
  - **S523:** 74 verificações em 15 seções, todas passando, também pelo executor com checagem de tipos;
  - **S413** (catálogo da ADR-021): passa;
  - `npx tsc --noEmit`: limpo;
  - `--afetados`: 387 de 511 selecionados; 383 passaram, 3 ignorados por dependência opcional ausente (S167, S168,
    S501) e 1 falhou;
  - a falha foi do S71, o recenseamento de `recordAssistantMessage`:
    - o aviso entra no histórico por um 5º ponto do `AgentController`, e a entrega acontece no serviço, fora da janela
      que o teste lê;
    - a garantia vale, mas não estava provada;
    - o S71 agora conta 5 e prova a ordem dentro de `EntregaDosAvisos.enviar`: envio aguardado → falha com `return`
      → `entregue` → histórico;
    - a mutação "grava antes de enviar" reprova;
  - S71 e S523 passam pelo executor.
- **Quebras propositais:** 15 mutações, todas pegas (exit 1). Arquivos restaurados idênticos (`cmp`).
  - M1: MEDIO entra na fila;
  - M2: sem compare-and-set;
  - M3: espera linear;
  - M4: reinício sem a marca de reenvio;
  - M5: volta sem dependência;
  - M6: teto aplicado ao CRITICO;
  - M7: CRITICO espera o modelo;
  - M8: cópia no painel tardia;
  - M9: URL no cabeçalho;
  - M10: execução sem filtro;
  - M11: lista sem filtro;
  - M12: o Telegram engole o erro;
  - M13: dono ignorado;
  - M14: recompõe o texto a cada tentativa;
  - M15: a ocorrência não vira `avisada`.
- **Instância isolada, sem modelo:**
  - cópia do banco da RD-3, com 11 ocorrências reais pendentes; porta própria; `OLLAMA_URL` numa porta morta e sem
    modelo escolhido;
  - nenhuma chamada a provedor saiu (`attempts=0` em todas);
  - **Boot 1:**
    - a migração criou as tabelas e 11 entregas;
    - na passada seguinte, as 2 voltas ao normal (D15);
    - o CRITICO #3 saiu na hora, só com o cabeçalho, para o painel (as responsabilidades vieram do canal web, que não
      tem push);
    - os ALTO foram adiados pelo modelo fora;
    - cada turno de nível 2 registrou "0 ferramenta(s) na lista; permitidas: nenhuma".
  - **Processo morto no meio da espera.**
  - **Boot 2:**
    - a fila estava inteira no banco;
    - aos 5 min da entrada na fila, os 8 ALTO saíram só com o cabeçalho;
    - as voltas da fonte (#8, #9) saíram depois das falhas (#4, #5);
    - as voltas ao normal saíram depois das aberturas.
  - **Resultado:**
    - 13 de 13 entregues; 11 de 11 ocorrências `avisada`, com o canal;
    - 13 envios e 27 tentativas do modelo gravados;
    - `ultimo_aviso` preenchido;
    - 13 avisos no histórico da conversa de origem;
    - nenhuma URL nem comando nos textos do painel;
    - os únicos erros do log são "nenhum modelo escolhido";
  - a instância foi parada.
- **Auditoria de segurança e concorrência:**
  - o turno de nível 2 não executa ferramenta, provado no caminho nativo com `exec_command`; o `carregar_ferramenta`
    recusa;
  - nenhum comando novo é executado pela entrega;
  - nenhum dado da fonte vira argumento;
  - segredos conhecidos mascarados; a URL e o comando da fonte nunca entram no aviso;
  - uma passada por vez dentro do processo; compare-and-set entre processos (S523.7 com duas instâncias no mesmo
    banco: 3 avisos, 3 envios);
  - o erro de envio é gravado com no máximo 300 caracteres, mascarado.
- **Problemas resolvidos no caminho:**
  - Telegram e Discord engoliam o erro do `sendToChat`, e o `MessageBus` respondia em silêncio a um canal sem
    adaptador. Nenhum envio era confirmável;
  - variável sem uso no teste (o executor reprovou; corrigido).
- **Limitações e pendências:**
  - a ponta a ponta com modelo real não foi feita: gasta cota;
  - o envio real por Telegram não foi exercitado na instância (sem bot). O caminho de falha do canal está coberto
    com o adaptador do Telegram e um envio que falha (S523.15) e com o canal simulado (S523.5);
  - um envio que trava sem nunca responder segura a fila (P13, fechada no mesmo dia: ver abaixo);
  - o texto acima de 4096 caracteres vai em partes; o reenvio repete as que já saíram, e desde a P13 sai marcado;
  - o turno de nível 2 é um turno inteiro do `AgentLoop`, com roteador, classificadores e juízes (P14);
  - o juiz de groundedness pode barrar o texto do modelo, e então o aviso sai só com o cabeçalho.
- **Ponta a ponta com modelo real (14/12):**
  - modelo escolhido pela operadora: Qwen4 local (`llama-server` direto, sem fechar o Ollama da produção), o mesmo em
    todos os `MODEL_*`;
  - zero cota de nuvem;
  - cópia nova do banco da RD-3 com 3 avisos: 1 CRITICO, 1 ALTO e a volta ao normal dele;
  - 3 de 3 entregues com texto do modelo, na ordem certa (CRITICO, ALTO, volta);
  - cada turno de nível 2 registrou "0 ferramenta(s)";
  - zero erros no log.
  - **Custo medido por aviso:** 4 chamadas, cerca de 5,2 mil tokens de entrada e 2,2 mil de saída. Os maiores são o juiz
    de qualidade da resposta, com 1,6 mil de entrada e 1,5 mil de saída, e o turno principal, com 2,2 mil de entrada.
    As chamadas são:
    - roteador;
    - classificador de domínio;
    - turno principal;
    - juiz de qualidade da resposta.
  - **Tempo medido:** de 1 min 40 s a 3 min por aviso no Qwen4. O CRITICO saiu 3 min depois de entrar na fila (P16).
  - **Achado no 1º turno, corrigido no mesmo trabalho:**
    - o modelo leu "ocorrência #3" como "terceira vez que o alerta dispara" e escreveu "três pontos acima" para 95
      contra 90;
    - o juiz de qualidade deixou passar;
    - o pedido ao nível 2 agora diz que o número depois de "#" é identificador e proíbe conta que o cabeçalho não
      traga (S523.2 cobra);
    - na nova rodada, nada de contagem nem conta.
  - **Ainda sobram afirmações sem base**, como "única violação registrada" e "não há outros discos nessa condição".
    O cabeçalho determinístico segue correto, e é o que tem os fatos (P17).
- **P16, opção (a) da operadora (14/12):**
  - O CRITICO sai na hora só com o cabeçalho, e o texto do modelo vem depois como entrega `complemento`.
  - O complemento é criado na mesma transação que marca o cabeçalho como entregue, com chave
    `entrega:<id>:complemento`. Reenvio do cabeçalho não o duplica.
  - Se o modelo falhar, ele é descartado, porque o cabeçalho já saiu (sem prazo; ver a D18 revista abaixo).
  - Na fila, vai atrás dos cabeçalhos de CRITICO e não ocupa vaga do teto.
  - **S523.16:**
    - cabeçalho sem o modelo;
    - continuação sem repetir os fatos;
    - chave e dependência;
    - reenvio sem duplicar;
    - o 2º CRITICO antes do complemento pendente;
    - o teto.
  - As seções S523.3, .6, .7, .10 e .11 foram ajustadas ao novo número de mensagens. S523: 85 verificações.
  - **8 quebras propositais, todas pegas:**
    - o CRITICO chama o modelo;
    - o complemento passa na frente;
    - o teto conta o complemento;
    - o `INSERT` sem `OR IGNORE`: o teste antigo deixava passar o cabeçalho preso em `enviando`, e agora reprova;
    - o complemento no prazo repete o cabeçalho;
    - não há complemento;
    - o prompt não sabe que é continuação;
    - a continuação repete os fatos.
  - **Instância isolada com o Qwen4:**
    - o cabeçalho do CRITICO saiu 4 ms depois de entrar na fila (antes, 3 min);
    - a continuação saiu 4 min depois, atrás do ALTO mais antigo;
    - 4 de 4 entregues;
    - zero erros no log.
- **D18 revista pela ADR-027 (14/12, a pedido da operadora):**
  - A ADR-027 (23/10) já dizia: "limites são para detectar travamento, não para parar por tempo". O prazo de 5 min
    contrariava isso, e eu não apontei o conflito quando perguntei o valor.
  - Agora:
    - o modelo trabalhando é esperado o quanto precisar (o silêncio da ADR-027 pega o travamento);
    - o modelo que falhou não é chamado de novo: o aviso sai só com o cabeçalho, e o complemento é descartado;
    - com turno do dono em andamento, o aviso espera o turno terminar, sem prazo.
  - `prazoDoAltoSemModeloMs` foi removido.
  - **S523.11 reescrita:**
    - o ALTO sai só com o cabeçalho na mesma passada em que o modelo falha;
    - o modelo não é chamado de novo;
    - uma hora inteira de dono ocupado não solta nada.
  - S523: 86 verificações. 4 quebras propositais pegas: insistir no modelo que falhou, mandar o complemento sem texto,
    prazo de 30 min para o dono ocupado, ignorar o dono.
  - **Instância isolada, com o Qwen4 desligado** (porta recusando):
    - o ALTO saiu só com o cabeçalho em 23 s, o tempo até o provedor dar erro;
    - o complemento foi descartado na hora;
    - a volta saiu em seguida.
  - **Com o Qwen4 ligado:** 4 de 4 com texto do modelo, zero erros. O complemento levou 4 min 18 s, perto do prazo
    antigo, que agora não corta nada.
- **P13, envio pelo canal (14/12, decisões da operadora):**
  - **Investigação:**
    - o grammY 1.42 já cortava cada chamada aos 500 s (`timeoutSeconds`, padrão da biblioteca), com `AbortController`
      próprio. O envio travado segurava a fila até 8 min 20 s, não para sempre;
    - num `sendMessage` não há sinal de progresso entre o pedido e a resposta. "Demorando" e "travado" não se
      distinguem; a conexão morta o TCP detecta;
    - o Telegram não tem chave de idempotência, e o bot não lê a conversa. Resultado desconhecido não tem como ser
      consultado depois;
    - três causas de duplicata calada: (1) erro de rede depois do pedido voltava para a fila sem a marca de reenvio;
      (2) o adaptador do Telegram mandava a mensagem de novo, em texto puro, depois de qualquer erro do envio em HTML,
      inclusive de rede; (3) a mensagem longa com parte já entregue era reenviada sem marca;
    - o envio cortado pelo reinício não entrava no histórico das tentativas.
  - **Decisões da operadora:** manter os 500 s, agora com nome, e medir a duração; reenviar o desconhecido marcado
    (pelo menos uma vez); corrigir o fallback do HTML para todo envio do Telegram.
  - **Crítica ao prompt:** os estados `RETRYING` e `UNKNOWN` não entraram na entrega. "Tentando de novo" já é
    `pendente` com tentativas, e um estado a mais seria segunda fonte de verdade. "Desconhecido" é o desfecho de uma
    tentativa, não da entrega: ela volta para a fila de qualquer jeito.
  - **Feito:**
    - `ErroDeEnvio` e `desfechoDoErro` em `ChannelAdapter.ts`, o idioma comum dos canais. Erro sem classificação
      vale como desconhecido;
    - `classificarFalhaDoTelegram` e `PRAZO_DA_RESPOSTA_DO_TELEGRAM_S` no `TelegramAdapter`. O texto puro só sai
      depois de um 400; um 429 não gera segundo pedido. O prazo vencido aparece no log; a mensagem interna de outros
      erros não, porque pode trazer a URL com o token do bot;
    - `MessageBus` sem adaptador e Discord sem o canal: `recusado`;
    - `vigia_entregas_tentativas` ganhou `desfecho` e `duracao_ms`, por `ALTER TABLE` no banco que já existe;
    - `registrarFalhaDeEnvio` marca o reenvio só no desconhecido e respeita o `retry_after`;
    - `recuperarAposReinicio` grava a tentativa cortada como desconhecida;
    - o aviso de reenvio virou genérico: "o envio anterior deste aviso não foi confirmado; ele pode ter chegado
      antes".
  - **Testes:**
    - S523.17 com os 8 cenários pedidos, no adaptador e na fila. S523: 112 verificações; S523.15 cobra o
      `recusado` do `MessageBus` e do Discord;
    - 14 quebras propositais, todas pegas: GrammyError como desconhecido, fallback em qualquer erro, fallback em
      qualquer GrammyError, mensagem interna sem filtro, desconhecido sem marca, recusado com marca, reinício sem
      histórico, `retry_after` ignorado, parte entregue ignorada, erro sem classificação como recusado, conexão
      recusada como desconhecida, prazo não passado ao grammY, sem migração, duração não gravada.
  - **Etapa 4, HTTP real:** grammY, `node-fetch` e socket reais contra uma API do Telegram local que se comporta mal
    de propósito. 8 de 8: normal; resposta em 3 s (espera, 1 pedido); conexão cortada depois do pedido (desconhecido,
    sem 2º pedido); 429 (recusado, `retry_after` 7 s, 1 pedido); HTML recusado (texto puro, entregue); sem resposta
    até o prazo (desconhecido, prazo no log); porta fechada e DNS inexistente (recusado).
    - Essa etapa achou dois erros que o teste com erro montado à mão não achou: o prazo vencido chega embrulhado
      num `HttpError` de mensagem genérica, e o 429 gerava um segundo pedido em texto puro. Os dois foram corrigidos,
      e o teste passou a montar o erro como a biblioteca monta.
  - **Etapa 4, app real** (instância isolada, banco com as tabelas da RD-4 no formato antigo e um envio cortado):
    - o boot migrou as colunas, e as tentativas antigas ficaram;
    - a tentativa cortada entrou como desconhecida;
    - o aviso foi reentregue no painel com a marca, "na tentativa 2 (reenvio)";
    - zero erros no log.
  - **Executor:** `--afetados` escolheu 387 de 511; 384 passaram, 0 falhas, 3 ignorados por dependência opcional
    ausente (S167, S168, S501). `tsc` limpo.
  - **O que não foi exercitado:** o Telegram de verdade. Mandar uma mensagem real pelo bot da operadora precisaria
    de autorização.
- **Commit:** a051b4b (local, sem push).

## 5. Decisões técnicas e desvios

| Data | Sprint | Decisão ou desvio | Motivo |
|---|---|---|---|
| 13/12 | RD-0 | A1 resolvido com ticket HMAC de um minuto, preso ao caminho exato de `/api/maintenance/backup/` | O token da sessão não expira; o download nativo precisa de autenticação na URL |
| 13/12 | RD-0 | A2 só conta homônimas de **nome igual** | A busca do open-meteo é aproximada ("Curitiba" trazia "Curitibanos" e um aeroporto). Achado na execução real |
| 13/12 | RD-0 | A1 e A2 em ramos próprios a partir do `main`, fora do ramo da implementação | Cada um vira um PR pequeno, como a ADR pede |
| 13/12 | RD-2 | Intervalos restritos aos que o cron representa exatamente (60 s a 86400 s) | Reusar o agendador sem relógio próprio; sem arredondar o pedido |
| 13/12 | RD-2 | Aprovação do dono por versão da especificação (`aprovada_na_versao`) e trava do modo antes de cada consulta | D1 e ADR seção 10: "se o modo cair, o gate volta a pedir aprovação" |
| 13/12 | RD-2 | `ToolResult.statusHttp` na `api_request` | Status HTTP como fato estruturado, não como texto do erro |
| 13/12 | RD-2 | **Desvio (P6):** toda rodada avalia todas as responsabilidades da fonte; o "a cada k rodadas" da ADR, seção 4, ficou de fora | Pular rodadas perde item novo ou mudado, porque o último visto é compartilhado. **Aceito pela operadora em 13/12; ADR corrigida (seção 4)** |
| 13/12 | RD-3 | D4: 3 falhas abrem, 2 sucessos fecham, HTTP 15 s, comando 30 s, espera = intervalo do agendador | Valores da operadora; sem valor para a suspensão por cegueira, não há suspensão |
| 13/12 | RD-3 | Observação × falha declarada na definição da fonte (`observacao` + `camposFixos`), dentro da chave | A mesma leitura é a mesma fonte; leitura diferente é outra fonte |
| 13/12 | RD-3 | `ToolResult.prazoEsgotado` e `ToolResult.erroDeRede` | Classificação por sinal estruturado, não pelo texto |
| 13/12 | RD-3 | Disjuntor da vigia = `CircuitBreaker` restaurado do banco a cada rodada, fora do `circuitRegistry` | Reuso sem mudar os provedores; o banco é a única fonte de verdade |
| 13/12 | RD-3 | Credencial pausa a tarefa da fonte até `liberarCredencialDaFonte` | Repetir bloquearia a conta (ADR seção 8, item 6) |
| 13/12 | RD-3 | P7, P8 e P9 decididos pela operadora: item ausente não encerra; indeterminado só no log; aviso de volta na RD-4 | Registrado na ADR, seção 4 |
| 14/12 | RD-4 | Valores da operadora: texto = cabeçalho + modelo; espera 1 min dobrando até 30 min; cópia no painel na 3ª falha; teto só o da responsabilidade; D18 = 5 min | Perguntados antes do código; nenhum padrão inventado |
| 14/12 | RD-4 | P13: prazo da resposta do Telegram fica em 500 s (o do grammY), com nome e medição da duração; desconhecido reenvia marcado; texto puro só depois de um 400, para todo envio do Telegram | Decisões da operadora; estados `RETRYING`/`UNKNOWN` do prompt recusados (segunda fonte de verdade) |
| 14/12 | RD-4 | D18 revista: sem prazo fixo (ADR-027). Modelo que falhou → só o cabeçalho; dono ocupado → espera sem prazo. P16: CRITICO na hora + complemento | Decisões da operadora no mesmo dia |
| 14/12 | RD-4 | Outbox como leitor do banco (`EntregaDosAvisos`), não escrita na transação da geração | A ocorrência já é o evento durável; mantém geração e entrega separadas (pedido 10) |
| 14/12 | RD-4 | Pelo menos uma vez, com reenvio marcado no texto | "Exatamente uma vez" não existe na API do Telegram |
| 14/12 | RD-4 | `confirmarEntrega` opcional no `NormalizedResponse` | Os canais engoliam o erro; mudar para todos quebraria o progresso e o aviso de skill |
| 14/12 | RD-4 | Fila nova em vez de estender o `ConversationQueueManager` (gate da ADR seção 9) | Ele é serial e em memória; virar fila durável mudaria o papel dele |

## 5.1 Matriz de requisitos

Cada requisito da ADR já implementado, com o lugar onde vive e o teste que o cobra. Um requisito sem teste não conta
como pronto.

| Requisito (ADR) | Seção | Sprint | Onde | Teste |
|---|---|---|---|---|
| Responsabilidade, fonte e ocorrência no banco, com a máquina de estados | 3, 5 | RD-1 | `ResponsabilidadesStore` | S520 |
| Ativação no SAFE só com aprovação do dono (D1) | 10 | RD-1/RD-2 | `decidirTransicao`, `aprovada_na_versao` | S520, S521 |
| Avaliador puro de condição, com veredito de três valores | 4 | RD-1 | `avaliadorDaCondicao` | S520 |
| Uma consulta por fonte compartilhada, com relógio no agendador | 4 | RD-2 | `VigiaDasFontes.sincronizarFonte` | S521 |
| Primeira rodada só grava | 4 | RD-2 | `executarRodada` | S521 |
| Toda rodada avalia todas as responsabilidades (P6) | 4 | RD-2 | `executarRodada` | S521 |
| Trava do modo antes de cada consulta; bloqueio não é falha | 10 | RD-2/RD-3 | `consultar` | S521, S522.7 |
| Falha nunca é "nada aconteceu" | 8.1 | RD-2/RD-3 | `registrarFalha` | S521, S522.4 |
| Observação × falha declarada | 8.2 | RD-3 | `observacaoDeclarada`, `camposFixos` | S522.8 |
| Classificação por sinal estruturado | 8.3 | RD-3 | `classificarFalha` | S522.1, S522.11 |
| Retentativa só da transitória, com a espera da `ProactiveRecovery` | 8.4 | RD-3 | `consultar` | S522.4 |
| Disjuntor por fonte salvo e restaurado (D4) | 8.5 | RD-3 | `disjuntorDe`, `gravarDisjuntor` | S522.4, S522.6 |
| Credencial para na primeira; só o dono libera | 8.6 | RD-3 | `registrarFalha`, `liberarCredencialDaFonte` | S522.5 |
| Ocorrência de falha e de volta (entrega na RD-4) | 8.7 | RD-3 | `registrarFalha`, `registrarSucesso` | S522.4 |
| Recuperação contra o último sucesso | 8.8 | RD-3 | `diferencaContraVistos` | S522.4 (A4) |
| Teto da D4: HTTP 15 s, comando 30 s | 8.5 | RD-3 | `chamadaDaFonte` | S522.2, S522.11 |
| Suspensão por cegueira longa | 8.7 | — | sem valor (P10) | — |
| Fila de entrega persistente, lida do banco | 9 | RD-4 | `EntregaDosAvisos.enfileirar` | S523.3, S523.6 |
| Idempotência (chave única, compare-and-set, texto único) | 7 | RD-4 | `vigia_entregas.chave`, `enviar` | S523.3, S523.7, S523.5 |
| Tentativas com espera crescente; cópia no painel | 7 | RD-4 | `registrarFalhaDeEnvio` | S523.5 |
| Pendente sobrevive ao reinício; reenvio marcado | 9 | RD-4 | `recuperarAposReinicio` | S523.6 |
| Abertura, falha, volta da fonte, volta ao normal (D15) em ordem | 7, 8.7 | RD-4 | `enfileirar`, `prontas` | S523.8, S523.9, S523.13 |
| Teto por responsabilidade; o CRITICO fura | 7 | RD-4 | `processar` | S523.10 |
| D18 e dono primeiro | 7, 9 | RD-4 | `compor` | S523.11 |
| Cabeçalho determinístico, sem URL nem segredo | 7, 10.6 | RD-4 | `cabecalhoDoAviso`, `mascarar` | S523.2 |
| Turno de nível 2 sem ferramenta | 10.3, 10.4 | RD-4 | `AgentLoop.ferramentaDoTurno` | S523.14 |
| Canal confirma a entrega quando pedido | 7 | RD-4 | `confirmarEntrega` | S523.15 |
| Desfecho do envio não confirmado (recusado, desconhecido) classificado pelo canal | 7 (P13) | RD-4 | `ErroDeEnvio`, `classificarFalhaDoTelegram` | S523.15, S523.17 |
| Reenvio marcado só no desconhecido; `retry_after` respeitado | 7 (P13) | RD-4 | `registrarFalhaDeEnvio` | S523.17 |
| Histórico de cada tentativa com desfecho e duração, inclusive a cortada pelo reinício | 7 (P13) | RD-4 | `registrarTentativa`, `recuperarAposReinicio` | S523.17 |
| Prazo da resposta do Telegram com nome (500 s, o do grammY) | 7 (P13), ADR-027 | RD-4 | `PRAZO_DA_RESPOSTA_DO_TELEGRAM_S` | S523.17 |
| Texto puro só depois de um 400 do Telegram | 7 (P13) | RD-4 | `TelegramAdapter.sendToChat` | S523.17 |
| `perdida_por_falha` | 8.8 | RD-9 | — | — |

## 6. Pendências e riscos

| # | Pendência ou risco | Dono | Situação |
|---|---|---|---|
| P1 | **A2 muda o uso da previsão.** Medido: quase toda cidade grande tem homônima exata. Sem estado, a ferramenta devolve as candidatas, e o modelo precisa de mais uma chamada (ou pergunta). A instrução da ferramenta pede o estado. Alternativa: devolver a primeira e listar as outras como fato. Decisão da operadora antes do merge do A2 | Operadora | Aberta |
| P2 | Valores D5, D11, D12, D14 e o resto da D16 (ADR, seção 13). D4 dado em 13/12, menos as horas de cegueira até suspender; D18 e o teto da D16 dados em 14/12 | Operadora | Abertas; cada sprint só começa com os seus |
| P3 | Ramos locais sem push: `feat/adr-056-responsabilidades-delegadas`, `fix/a1-token-fora-da-url`, `fix/a2-cidade-homonima` | Operadora | Aguarda autorização |
| P4 | Testes de ponta a ponta com modelo real (RD-4 em diante) gastam cota de nuvem | Operadora | Pedir antes |
| P5 | Volume do "último visto" em JSON numa fonte com milhares de itens | RD-2 | **Fechada:** medido na RD-2 (5000 itens ≈ 100 ms e 1,1 MiB por rodada). Fica em JSON; volta a ser aberta se uma fonte real passar de ~5000 itens no horizonte |
| P6 | Desvio da RD-2: avaliar toda rodada em vez de "a cada k rodadas" (ADR seção 4) | Operadora | **Fechada 13/12:** desvio aceito; ADR corrigida |
| P7 | Item que some da observação deixa o episódio aberto | Operadora | **Fechada 13/12:** fica assim (sem encerramento automático) |
| P8 | Veredito indeterminado só vai para o log | Operadora | **Fechada 13/12:** fica assim |
| P9 | Aviso de volta ao normal (D15) | RD-4 | **Fechada 14/12:** feito na RD-4 |
| P10 | Horas de cegueira até suspender a responsabilidade (D4). Sem valor, não há suspensão | Operadora | Aberta |
| P11 | Mensagens do ssh ("Connection timed out/refused") ficam indeterminadas: os padrões compartilhados não as casam. Ampliar `transientErrorPatterns` afeta `GoalEvaluator` e `ProactiveRecovery` | Operadora | Aberta: decidir se amplia |
| P12 | Liberar a fonte parada por credencial só pelo repositório; o caminho pela conversa é da RD-5 | RD-5 | Aberta |
| P13 | Envio que trava sem responder segura a fila de entrega. Pela ADR-027, o certo é detectar o travamento, não um teto de duração; o envio do Telegram não tem streaming, então falta definir o que conta como travamento ali | Operadora | **Fechada 14/12:** 500 s do grammY como prazo da resposta, com nome e duração medida; desconhecido reenvia marcado; fallback do HTML corrigido (ver o histórico da RD-4) |
| P18 | A fila é sequencial (D11): um envio sem resposta segura todos os avisos, até um `CRITICO`, por até 500 s. Rever o valor quando houver `duracao_ms` do uso real | Operadora | Aberta: medir antes |
| P19 | Discord: só o canal ausente é classificado (`recusado`). Os outros erros do Discord valem como desconhecido, e o reenvio sai marcado mesmo quando a mensagem não saiu | Operadora | Aberta: classificar quando o Discord for canal de aviso em uso |
| P14 | Custo e latência do nível 2: cada aviso é um turno inteiro do `AgentLoop`. Medido na instância: roteador, classificador de domínio, classificador de perfil e a chamada principal, cerca de 3,3 mil tokens de entrada antes dos juízes; medido com o Qwen4 em 14/12: 4 chamadas, ~5,2 mil de entrada e ~2,2 mil de saída por aviso. Alternativa mais barata: uma chamada só, sem ferramenta, pelo motor de juízes. Mudaria a ADR seção 10 ("extensão do `AgentLoop.process`") | Operadora | Aberta: decidir depois da ponta a ponta com modelo |
| P15 | Ponta a ponta com modelo real da RD-4 | Operadora | **Fechada 14/12:** feita no Qwen4 local, escolhido por ela |
| P16 | O CRITICO esperava o turno do modelo antes de sair (3 min no Qwen4 local) | Operadora | **Fechada 14/12:** opção (a). O CRITICO sai na hora só com o cabeçalho, e o texto do modelo vem como complemento (ver o histórico da RD-4) |
| P17 | O texto do modelo ainda afirma coisas que o cabeçalho não traz ("única violação", "nenhum outro disco"), e o juiz de qualidade não barra | Operadora | Aberta: medir com o modelo da produção antes de mexer no juiz |
