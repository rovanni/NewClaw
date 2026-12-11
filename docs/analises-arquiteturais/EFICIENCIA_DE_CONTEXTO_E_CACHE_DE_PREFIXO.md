# Eficiência de contexto e cache de prefixo no AgentLoop

Data: 11/12/2026. Tipo: investigação (Fases 1–3 da Diretriz, recomendação da Fase 4). **Nenhum código alterado.**
Relacionadas: ADR-021 (catálogo de ferramentas sob demanda), ADR-024 (trabalho do modelo em tokens), ADR-027 (só para por
travamento — intocada aqui), ADR-038 (contexto do turno por necessidade), ADR-051 (histórico pela janela medida).

Pedido da operadora: reduzir o consumo recorrente de tokens do AgentLoop sem perder qualidade, continuidade ou histórico —
e não resolver "aumentando o limite do histórico". Prioridade: recursos nativos dos provedores antes de mecanismo próprio.

---

## 1. Diagnóstico da arquitetura atual

### 1.1 Onde vai o token (medições já feitas)

- ADR-038, VPS, 01/10–03/11/2026, 96 turnos: 4,15 milhões de tokens de entrada; `AgentLoop:loop` = 64,2% da entrada,
  média de 11.938 tokens por chamada. **"O custo do agente é uma base fixa reenviada a cada volta do laço."** Um turno de
  53 voltas reenviou a base 53 vezes (≈600 mil tokens).
- Medição de 07/12/2026 (Code Mode): 43,5% da entrada do AgentLoop cresce **dentro** do turno (cadeias de `exec_command`
  nas rotinas agendadas).
- Produção Windows, log `[TOKENS-SOMBRA]` (`deepseek-v4.1-flash`, nuvem), um turno de 03/12/2026 18:15–18:19:
  a entrada sobe 14.310 → 15.462 → 19.531 → 20.173 → 21.819 → 22.701 → 24.763 → 29.417 → 29.898 tokens em 9 voltas, e
  **o tempo até o 1º token fica entre 344 e 1.032 ms** (mediana ~430 ms). Ler 29 mil tokens sem cache, à velocidade de
  leitura registrada no mesmo log (~7.400 tok/s), levaria ~4 s. É indício forte — **não prova** — de que o Ollama Cloud já
  reaproveita o prefixo dentro do turno. A prova é o campo `prompt_eval_cached_count`, que o NewClaw não lê (1.3).

### 1.2 Como o contexto é montado (código)

Ordem dos blocos em `ContextBudget.buildMessages` (`src/loop/ContextBuilder.ts`), montada **do zero a cada turno** por
`SessionContext.buildLLMMessages`:

| # | Bloco | Muda quando | Efeito no prefixo |
|---|---|---|---|
| — | esquema das ferramentas (`buildToolDefs`) | a cada turno (por categoria da intenção) e quando o agente carrega uma (`carregarFerramentas` reescreve a entrada do catálogo) | fica no topo do prompt renderizado: mudou → tudo depois é relido |
| 1 | prompt-mestre (`buildMasterPrompt(category)`) | quando muda a categoria | idem |
| 2 | `[ESTADO]` — `Data: <dia, hora:minuto>`, mensagem citada, arquivos ativos, artefatos entregues | **todo turno** (o minuto) | **quebra o prefixo aqui, todo turno** |
| 3 | memória (`ContextBuilder.buildContext(currentMessage)`) | todo turno (busca pela mensagem) | depois do 2, já perdido |
| 4 | skills (por gatilho na mensagem) | todo turno | idem |
| 5 | resumo da conversa (checkpoint) | só ao compactar | estável, mas vem depois de 2–4 |
| 6 | histórico (user/assistant) | só cresce no fim | **o que mais cresce entre turnos, e nunca é reaproveitado** |
| 7 | mensagem atual | — | — |

Conclusões:

- **Dentro do turno o contexto já é só acréscimo.** Todas as mudanças de `loopMessages` no `AgentLoop` são `push`
  (nenhum `splice`, `unshift` ou reescrita encontrada). É o formato ideal para cache de prefixo — e explica a medição de
  1.1. A exceção é `carregar_ferramenta`: troca a definição do catálogo **no meio** da lista de ferramentas, o que invalida o
  prefixo uma vez a cada carga.
- **Entre turnos, o reaproveitamento termina no bloco 2.** O relógio em minutos está no segundo bloco — exatamente o
  exemplo do artigo do Ollama: "The easiest way to wreck the cache is to put something in the system prompt that changes
  from turn to turn, like a current timestamp". Memória e skills, que mudam a cada mensagem, também vêm antes do
  histórico. Resultado: o histórico (o bloco que a ADR-051 aumenta) é relido inteiro na primeira volta de **todo** turno.
- **Mensagens `system` no meio do laço** (avisos do guarda de contexto, `[BLOQUEADO]`, `[CRÍTICO]`…) são acrescentadas
  no fim — corretas para cache **se** o modelo de chat as renderiza no lugar. Templates que juntam todas as mensagens
  `system` no topo transformariam cada aviso numa releitura total. Os templates dos modelos de nuvem não são públicos
  (`/api/show` devolve `template` vazio para `deepseek-v4.1-flash:1017-cloud`, `glm-5.3:cloud`, `gemma4:cloud`) — **não
  verificável sem medir**.
- **Resultados de ferramenta** entram inteiros (`toolResultForModel`); só o texto de erro tem teto declarado (1.500
  caracteres). Não atravessam turnos (a transcrição repetida só tem user/assistant — ADR-038). Saída completa guardada só
  em memória e só nos goals (`GoalExecutionState.saidasCompletas`).

### 1.3 O que a medição de hoje vê e não vê

- Ollama (`OllamaProvider`, `/api/chat` nativo): lê `prompt_eval_count`, `eval_count` e as durações. **Não lê
  `prompt_eval_cached_count`.** Pela série de 1.1 (a entrada cresce até 29 mil), `prompt_eval_count` é o prompt inteiro,
  com cache incluído — coerente com a API de uso da conta, onde `input_tokens` inclui `cached_input_tokens`.
- Compatível com OpenAI (`OpenAIProvider`): lê `usage` e, do llama-server, `timings` (`prompt_n`, `cache_n`). Com cache,
  `promptTokens` vira `prompt_n` (só os não cacheados) — certo para medir velocidade de leitura, mas a `entrada` do
  `[TOKENS-SOMBRA]` passa a **subcontar** o que foi enviado. `usage.prompt_tokens_details.cached_tokens` (contrato OpenAI)
  não é lido.
- Nenhuma linha separa **enviado** (o prompt inteiro), **processado** (o que não veio do cache) e **cobrado** (preço de
  entrada × não cacheados + preço de cache × cacheados).

---

## 2. Recursos efetivamente suportados pelos provedores

Fontes lidas em 11/12/2026: artigo "Making open models work for long-horizon agentic workloads" (Ollama + Together AI,
16/11/2026), `docs.ollama.com/api/chat`, `/api/openai-compatibility`, `/cloud`, `/cloud/usage`, `/api/cloud-usage`,
`ollama.com/pricing`.

| Recurso | Ollama Cloud | Ollama local | llama-server (custom) | Fonte / estado |
|---|---|---|---|---|
| Cache de prefixo | **implícito** (indício medido em 1.1; o preço tem coluna "Cached input") | sim, enquanto o modelo fica carregado e o slot não é reusado por outro prompt | sim (`cache_prompt`, por slot) | docs não dizem se é automático, TTL nem tamanho mínimo |
| Campo por resposta com tokens do cache | `prompt_eval_cached_count` (nativo) | idem | `timings.cache_n`; `usage.prompt_tokens_details.cached_tokens` em versões recentes | compatível-OpenAI do Ollama **não documenta** `usage` com cache |
| `prompt_cache_key` / sessão / roteamento fixo | **não existe** na API documentada; `user` não é suportado | n/a | `id_slot` (fixa slot) | o artigo cita `prompt_cache_key` só como ideia de motor |
| Efeito na cobrança | preço por modelo: entrada, **entrada em cache** e saída (ex.: `gpt-oss:120b` 0,15 / 0,014 / 0,60 US$ por milhão; `gemma4` 0,14 / 0,05 / 0,40) | — | — | a FAQ diz "Usage is measured in tokens at each model's rates"; limites de sessão/semana dos planos antigos "no longer apply" |
| Uso da conta (cobrado) | `GET` de uso da nuvem: `input_tokens`, `cached_input_tokens`, `output_tokens`, `usage_usd` | — | — | agregado da conta, não por chamada |

**O que isso muda:** no modelo de cobrança atual do Ollama Cloud, um token lido do cache custa de ~1/3 (`gemma4`) a
~1/10 (`gpt-oss:120b`) de um token novo. O que pesa não é "quantos tokens vão", é **quantos tokens novos vão**. O preço do
modelo da produção (`deepseek-v4.1-flash`) precisa ser conferido na tabela; não está citado aqui para não adivinhar.

**O que fica sem resposta nas fontes:** TTL do cache, se o roteamento da nuvem mantém o mesmo nó entre chamadas de
turnos diferentes, e se a conta da operadora está no plano por créditos ou num plano antigo.

---

## 3. Oportunidades de redução de consumo

Em ordem de custo de implementação e de risco.

| # | Oportunidade | Mecanismo | Quem já faz | Ganho esperado | Risco |
|---|---|---|---|---|---|
| O1 | **Medir o cache** | ler `prompt_eval_cached_count` (Ollama) e `cached_tokens`/`cache_n` (OpenAI/llama-server) para o `[TOKENS-SOMBRA]` | — | nenhum direto; decide todo o resto | nenhum |
| O2 | **Prefixo estável entre turnos** | o que muda por turno (`[ESTADO]`, memória, skills) sai de antes do histórico e vai para depois dele — junto da mensagem atual, como o artigo recomenda ("put that information in the task message") | OpenClaw fixa o prompt de sistema e manda mudanças como mensagens; Hermes congela a memória no início da sessão (ADR-038, 04/11) | o histórico e o resumo passam a ser cache a partir do 2º turno | posição da informação muda a atenção do modelo; validar qualidade |
| O3 | Esquema de ferramentas estável no turno | carregar ferramenta **acrescenta** no fim; o catálogo não é reescrito no meio | artigo do Ollama: "append new definitions at the end" | elimina 1 releitura total por carga | o modelo precisa aceitar ferramenta nova no meio da conversa |
| O4 | Saídas grandes por referência | saída acima de um teto vira arquivo no workspace + linha declarada ("linhas 1–100 de 640; leia o resto com …"); o original continua recuperável | artigo do Ollama (o corte silencioso fez o modelo perder um bug na linha 420) | corta o crescimento dentro do turno (43,5% medido) | uma volta a mais quando o modelo precisa do resto |
| O5 | Mascaramento de resultados antigos **em lote** | só quando o guarda de contexto dispara: resultados antigos viram referência (o original no arquivo de O4) | JetBrains, "The Complexity Trap" (NeurIPS 2025): mascarar ≈ resumir com LLM, ~50% menos custo | reduz o pico, não a média | **conflita com cache**: reescrever o meio invalida o prefixo — por isso só em lote, nunca a cada volta |
| O6 | Teto do histórico (ADR-051) decidido por medida | com O1+O2, o histórico entre turnos passa a ser cache; o teto de 16.000 vira decisão de qualidade, não de custo | — | — | sem O1, a decisão fica no escuro |

Descartadas:

- **Sessão persistente / KV compartilhado no provedor:** a API do Ollama não oferece (sem `prompt_cache_key`, sem sessão).
  Não presumir.
- **Aumentar o limite do histórico** como solução (pedido da operadora).
- **Resumir com LLM a cada volta:** soma chamadas (regra de custo: substituir, nunca somar) e quebra o prefixo.

---

## 4. Arquitetura proposta

Nenhum componente novo. Tudo é extensão do que já existe:

```text
[topo — estável na sessão]   esquema das ferramentas (ordem fixa; cargas no FIM)  ← buildToolDefs / carregarFerramentas
                             prompt-mestre                                         ← buildMasterPrompt
[estável até compactar]      [RESUMO DA CONVERSA]                                  ← ADR-051 (SessionManager)
[só cresce]                  histórico user/assistant                              ← SessionTranscript (append-only)
[muda por turno — no fim]    [ESTADO] (data, citação, arquivos) + memória + skills ← SessionContext, ContextBuilder
                             mensagem atual
[só cresce dentro do turno]  chamadas e resultados de ferramenta (grandes → referência, O4)
```

- **Contexto incremental sem depender do provedor:** a transcrição já é append-only (`SessionTranscript`, JSONL) e o laço
  já é append-only. Com a ordem acima, o contexto de cada turno é o do turno anterior + o fim — o cache do provedor
  reaproveita o que puder; provedor sem cache só não ganha nada (nenhuma dependência nova). Local, Ollama Cloud e
  provedores personalizados continuam iguais.
- **Medição** (`ProviderFactory` → `[TOKENS-SOMBRA]`, mesmo lugar de hoje):
  `enviado` (prompt inteiro), `cacheado` (do provedor; `?` quando o provedor não informa — nunca estimado),
  `novo = enviado − cacheado`, `taxa_cache`, e por tipo de chamada `AgentLoop:loop` o número da volta.
  No `AgentLoop`, por turno: tokens de resultados de ferramenta, tokens do bloco de memória, soma de `novo` e de `cacheado`.
  Custo: preços **por configuração** (nunca fixos no código, regra 1.5), e o **cobrado de verdade** conferido pela API de uso
  da conta (`cached_input_tokens`, `usage_usd`), que é a fonte de verdade da cobrança.
- **Memória (Memory Graph, `SessionLearner`):** não muda. A recuperação continua por mensagem; só muda o lugar do bloco.

---

## 5. Comparação de custos antes/depois (modelo, a confirmar com O1)

Notação: base fixa `B` (ferramentas + prompt-mestre), histórico + resumo `H`, bloco variável `V` (estado, memória, skills),
crescimento por volta `g`, `N` voltas no turno, razão de preço do cache `r` (0,1–0,36 nos exemplos da tabela).

| | Tokens novos por turno (aprox.) | Comentário |
|---|---|---|
| Sem cache nenhum | `N·(B+V+H) + g·N(N−1)/2` | o que a ADR-038 supôs |
| **Hoje**, se o cache dentro do turno funciona (indício 1.1) | `B? + V + H + g·N` na 1ª volta e só o fim nas demais | entre turnos, só `B` pode ser reaproveitado |
| Com O2 (prefixo estável) | `V + ΔH + g·N` | o histórico vira cache a partir do 2º turno |
| Com O2 + O4 | `V + ΔH + g'·N`, `g' < g` | O4 corta o crescimento dentro do turno |

Exemplo ilustrativo (não é medição): `B=5.000`, `V=2.000`, `H=16.000` (teto ADR-051), `N=10`, `g=1.000`, `r=0,1`.
- Hoje com cache só dentro do turno: novos ≈ 5.000+2.000+16.000+10.000 = 33 mil; cacheados ≈ 10 × ~25 mil = ~250 mil →
  custo ≈ 33 mil + 0,1×250 mil = **~58 mil tokens-equivalentes**.
- Com O2: novos ≈ 2.000 + ΔH (~600) + 10.000 ≈ 12,6 mil; custo ≈ 12,6 mil + 0,1×~270 mil = **~40 mil**.
- Com O2+O4 (`g'=400`): ≈ 6,6 mil + 0,1×~250 mil = **~32 mil**.

O medo da ADR-051 ("16 mil de histórico = 8× mais tokens") só vale **sem cache**. Com cache de prefixo e ordem estável, o
histórico grande é pago a preço cheio uma vez e a preço de cache depois. Por isso O1 vem antes de qualquer decisão sobre o teto.

---

## 6. Impactos sobre confiabilidade e qualidade

- **O2 muda a posição da informação.** Estado, memória e skills passam para perto da mensagem atual. A literatura e o próprio
  projeto (S468: as mensagens mais recentes dão sentido a "isso") sugerem que perto do pedido é melhor, mas é hipótese: medir
  com o mesmo conjunto de pedidos antes/depois (juízes, campo `faltou`).
- **Mensagens `system` no meio da conversa:** se o modelo de chat as move para o topo, O2 feito com mensagens `system` não
  ajuda. Saída segura: o bloco variável entra **no conteúdo da mensagem do usuário**, marcado (`[ESTADO]…[/ESTADO]`), como o
  artigo recomenda.
- **O4/O5 não podem perder informação:** o original fica em arquivo e o modelo recebe a linha declarada com o caminho e como
  ler o resto (Informação Completa para Decidir: corte declarado, nunca silencioso).
- **ADR-027 intacta:** nada aqui limita geração, tokens de saída ou tempo.
- **Nenhuma perda de histórico:** a ADR-051 continua sendo a única que decide o que vira resumo.

---

## 7. ADRs necessárias

1. **ADR-052 — Medir o cache de prefixo** (O1): campos dos provedores no `[TOKENS-SOMBRA]`; enviado × processado × cobrado;
   preços por configuração; conferência pela API de uso da conta. Sem mudança de comportamento.
2. **ADR-053 — Ordem estável do contexto** (O2 + O3): blocos que mudam por turno depois do histórico; ferramentas carregadas
   no fim. Depende da medição da ADR-052 para provar o ganho.
3. **ADR-054 — Saídas grandes por referência** (O4, e O5 em lote): teto declarado, original recuperável no workspace.
4. **Revisão da ADR-051**: o teto do histórico decidido com os números da ADR-052.

---

## 8. Plano incremental de implementação

| Etapa | Entrega | Mexe em | Reversível | Critério de sucesso |
|---|---|---|---|---|
| E0 | ADR-052: leitura dos campos de cache + linha de medição | `OllamaProvider`, `OpenAIProvider`, `ProviderFactory` (só telemetria) | sim (só log) | `[TOKENS-SOMBRA]` com `cacheado` numérico nas chamadas de nuvem |
| E1 | 1 semana de medição nas 2 produções | — | — | taxa de cache dentro e entre turnos, por modelo |
| E2 | ADR-053: ordem estável + ferramentas no fim | `ContextBuilder`, `SessionContext`, `AgentLoop.carregarFerramentas` | sim (ordem antiga atrás de configuração durante a sombra) | taxa de cache entre turnos sobe; qualidade igual nos juízes |
| E3 | ADR-054: saídas grandes por referência | ferramentas que produzem saída longa (`exec_command`, leitura) | sim | `g` cai nas rotinas agendadas sem aumento de falhas |
| E4 | Revisão da ADR-051 com os números | `.env` (`HISTORICO_*`) | sim | custo por turno medido antes/depois |

Cada etapa vai num PR próprio, com validação nas 4 etapas da Diretriz.

---

## 9. Testes de regressão e benchmarks

Regressão (todos devem reprovar a versão sem a mudança):

- **E0:** respostas gravadas do Ollama com e sem `prompt_eval_cached_count`, e do llama-server com `cache_n` → a linha traz
  `cacheado` certo ou `?` (nunca um número estimado).
- **E2 — invariante de prefixo entre turnos:** montar o contexto do turno k e do k+1 da mesma conversa → as mensagens até o
  fim do histórico do turno k são idênticas, byte a byte, no turno k+1 (hoje reprova no bloco `[ESTADO]`).
- **E2 — invariante dentro do turno:** a lista de mensagens e a de ferramentas de cada volta é prefixo da seguinte (hoje
  reprova na carga de ferramenta).
- **E3 — recuperável:** saída acima do teto → o modelo recebe a referência declarada e consegue ler o trecho pedido; o
  arquivo tem o original inteiro.
- **ADR-051 (S514) continua verde:** nenhuma mensagem fora do resumo e do histórico.

Benchmarks:

- **Local, sem gastar cota:** Qwen4 pelo llama-server (`timings.cache_n`/`prompt_n` por chamada), a mesma conversa de 7
  mensagens da validação da ADR-051 e um turno com cadeia de ferramentas, antes/depois de E2 e E3.
- **Nuvem:** a medição passiva da E1 (uso real, sem chamadas extras). Uma sonda ativa na nuvem (2–3 chamadas com o mesmo
  prefixo para confirmar que `prompt_eval_cached_count` vem preenchido) **gasta cota**: só com o aval da operadora.

---

## Fontes

- Ollama + Together AI, "Making open models work for long-horizon agentic workloads", 16/11/2026 —
  https://ollama.com/blog/open-models-long-horizon-agents
- Ollama, API `/api/chat` (`prompt_eval_cached_count`) — https://docs.ollama.com/api/chat
- Ollama, compatibilidade OpenAI — https://docs.ollama.com/api/openai-compatibility
- Ollama, uso da nuvem — https://docs.ollama.com/cloud/usage e https://docs.ollama.com/api/cloud-usage
- Ollama, preços — https://ollama.com/pricing
- Lindenbauer et al. (JetBrains), "The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization
  for Agent Context Management", NeurIPS 2025 — https://arxiv.org/abs/2508.21433
