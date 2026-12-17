# ADR-060 — Replano contra falha de ambiente e missão que recomeça do zero

Data: 17/12/2026. Status: **proposta**. Ainda não há decisão da operadora nem implementação.

Relacionadas:
- ADR-025 (comando em segundo plano, experimental e desligada);
- ADR-027 (só para por travamento);
- ADR-029 (pedido entendido pela conversa);
- ADR-050 (retomada após reinício);
- ADR-057 (falta do usuário: para e pergunta);
- ADR-059 (contexto do passo);
- `docs/analises-arquiteturais/CONSUMO_DE_TOKENS_2026-12-17.md`;
- `docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`;
- `docs/ARCHITECTURE/LOCALIDADE_DA_RECUPERACAO.md`;
- Diretriz 1.5 (medir o ambiente).

## Fase 1 — Compreensão

### O pedido

Diagnóstico de 17/12/2026: 60% dos tokens da semana foram gastos em objetivos com 3 ou mais replanos, e 53% em objetivos que falharam ou foram abandonados. A operadora escolheu atacar esse gasto.

### Medição

Fonte: VPS de produção, de 11/12 a 17/12/2026, `[REPLAN-DECISION]` e `[LLM-CALL]`. "Tokens depois" é tudo o que o objetivo gastou entre esse replano e o seguinte.

| Causa (`root_cause`) | Replanos | Tokens depois | Min |
|---|---|---|---|
| `goal_incomplete` (passos "ok", objetivo não cumprido) | 11 | 4,07 M | 73 |
| `tool_error` | 11 | 2,88 M | 69 |
| `semantic_mismatch` | 6 | 1,63 M | 40 |
| `repeated_tool_call` | 5 | 1,62 M | 42 |
| `content_stub` | 1 | 1,45 M | 13 |
| `user_supplement` (a usuária mandou mais informação) | 7 | 1,24 M | 28 |
| `grounding_blocked` | 1 | 0,04 M | 2 |

O replano não anda em círculo: todos tiveram `strategy_changed=true`. Cada estratégia nova esbarra em outra coisa. O próprio replano custa caro: mediana de 8 mil tokens de entrada e **23 mil de saída** (raciocínio).

### A. O agente adivinha o destino do SSH

**5 dos 11 `tool_error` foram destino de SSH errado:**
- `ssh://<nome-da-vm>/…` (×2, além de mais 10 tentativas dentro do laço do agente);
- `ssh://<apelido-falado>/…` (o nome falado da VM);
- `ssh://<alias-ssh>/…`;
- `ssh_exec` com `USUARIO_SSH@…`, um marcador que não foi substituído.

**Os destinos existem e estão configurados:**
- `NEWCLAW_SSH_HOSTS` no `.env` da VPS tem 5 apelidos, entre eles `<alias-ssh>`;
- o `~/.ssh/config` tem `Host <alias-ssh>`.

**Mas nenhuma ferramenta conta ao agente quais são:**
- a descrição do `exec_command` diz só "use `ssh://HOST/cmd`";
- a do `ssh_exec` diz "configure via `NEWCLAW_SSH_HOSTS`";
- `resolveHost` (`server_config.ts:38`) devolve o nome cru quando não acha o apelido, e o erro que volta é o do DNS.

O agente preenche a lacuna com o que lembra. A memória dizia "VM … \"<nome-da-vm>\", alias SSH <alias-ssh>" (ADR-059). Isso é adivinhação no lugar de fato medido (`NUNCA_ADIVINHAR`).

### B. A missão longa é quebrada em objetivos que recomeçam

**A tarefa "playlist do Spotify no Navidrome" virou 15 objetivos entre 14/12 e 17/12:**
- 71 faixas: extração, comparação, download de 35 faixas, rescan;
- mensagens curtas como "Pronto", "Deu certo?" e "Pode baixar!".

**Desfechos:**
- 6 concluídos;
- 6 com falha;
- 3 abandonados;
- gasto total: 18,7 M tokens.

A ADR-029 já faz o objetivo nascer do pedido entendido pela conversa. "Deu certo?" virou "Deu certo a correção dos nomes das músicas…?". O **assunto** chega, mas o **estado** não:
- o que já foi medido (destino SSH que funciona, caminhos, contagem 36/71);
- o que está rodando (o downloader na VM);
- o que falhou e por quê.

Cada objetivo recomeça com `memory_search` e redescobre. Os resultados do objetivo anterior estão em `goals.attempts` no banco, mas nada os passa ao seguinte.

**O trabalho longo morre dentro do objetivo:**
- `goal_incomplete` responde por 4,07 M;
- o download das 35 faixas foi lançado com `nohup` e "morreu sem concluir";
- o `ml9uj` (2,94 M) é a retomada de um pedido interrompido por reinício (ADR-050), e refez o trabalho.
- A ADR-025 (comando em segundo plano, com dono e aviso ao terminar) existe, mas está desligada por decisão de 19/11.

### C. O que já existe e não disparou

**ADR-057 (publicada em 15/12): `[FALTA-DO-USUARIO]` apareceu 0 vezes na semana.**
- Está certo: nenhum desses bloqueios era algo que só a usuária podia dar.
- O destino do SSH e o caminho do script eram coisas que o sistema podia medir.

**`REPLAN_FACTS` (`GoalPlanner.ts:1023`) não está definido no `.env` da VPS, e o código trata isso como desligado.**
- Ele passa ao replanejador os fatos das tentativas (`buildAttemptFactsBlock`).
- Foi feito para medir efeito e nunca foi medido na VPS: `[REPLAN-FACTS]` não aparece nenhuma vez no log da semana.

## Fase 2 — Questionário e riscos

| | A (destino SSH) | B (missão) |
|---|---|---|
| Pergunta | Para quais máquinas este NewClaw consegue abrir SSH? | O que o objetivo anterior, sobre o mesmo assunto, já descobriu e deixou rodando? |
| Responsabilidade | Quem conhece o ambiente: a configuração (`NEWCLAW_SSH_HOSTS`, `~/.ssh/config`), medida, nunca suposta | O planejador do objetivo novo, que decide o que refazer |
| Evidência | Os apelidos configurados | `goals.attempts`, `blockers` e o último relato do objetivo anterior da mesma conversa |
| Autoridade | Determinismo: é forma e configuração, não semântica | LLM: decidir se o objetivo novo continua o anterior é interpretação |
| Estado | Já existe (`SERVER_MAP`) | Já existe (tabela `goals`) |
| Consumidor | O agente, ao escrever `ssh://` e `ssh_exec` | `GoalPlanner.plan` |

**Riscos (motivos para não fazer):**
- **A:**
  - listar apelidos no prompt custa tokens em toda volta;
  - a lista deve ir na descrição das ferramentas de SSH, que já é enviada, com só os apelidos, sem endereço;
  - o custo esperado é algumas dezenas de tokens.
- **B:**
  - levar o estado de um objetivo velho para um novo pode trazer conclusão errada, como "o alias não funciona";
  - o estado tem de chegar como fato com data, para o planejador ponderar (Evidence Provider), nunca como decisão;
  - também pode aumentar o prompt do planejador; o custo tem de ser medido.
- **Teto de replanos:**
  - menor corta também o 5º replano que acertaria;
  - não é relógio (ADR-027 não proíbe), mas é corte por contagem.
  - Não é recomendado sem antes medir A e B.

## Fase 3 — Alternativas

| | O quê | A favor | Contra |
|---|---|---|---|
| A1 | Descrição de `exec_command`/`ssh_exec` traz os apelidos medidos (`SERVER_MAP` + `Host` do `~/.ssh/config`); destino fora da lista devolve "destinos conhecidos: …" em vez do erro de DNS | Fato no lugar de palpite; estende `server_config.ts`, sem arquivo novo | Algumas dezenas de tokens por volta |
| A2 | Corrigir só o nó de memória ambíguo (ADR-059 D4) | Trivial | Resolve um caso, não a classe |
| B1 | Ligar `REPLAN_FACTS=on` na VPS (já implementado) | Zero código; o replanejador vê o que cada tentativa mediu | Ainda não medido; aumenta o prompt do replano |
| B2 | Objetivo novo da mesma conversa recebe, no planejamento, o relato e os fatos do objetivo anterior (se for o mesmo assunto, decidido pelo LLM que já classifica) | Corta a redescoberta medida em B | Mudança no `GoalOrchestrator`/`GoalPlanner`; precisa de teste real |
| B3 | Ligar a ADR-025 (segundo plano) para trabalhos longos como downloads | O download não morre com o objetivo | Decisão de 19/11 de manter desligada; processo órfão |
| C1 | Teto de replanos menor | Simples | Ver riscos |

## Fase 4 — Recomendação

Em etapas, medindo entre elas:

1. **A1.** Barata, fecha a classe "destino adivinhado". Os 5 de 11 `tool_error` da semana teriam recebido o fato.
2. **B1.** Liga o que já existe e mede uma semana: replanos por objetivo e tokens por replano.
3. **B2.** Só depois de B1 medido, como incremento próprio. É a mudança maior.

**B3 e C1 ficam fora desta ADR.**
- B3 depende de rever a decisão de 19/11.
- C1 só volta se A1, B1 e B2 não baixarem o custo.

**Hipótese não comprovada:** que os replanos por `goal_incomplete` caiam com B2. Parte deles vem do trabalho longo (B3), que esta ADR não resolve.

## Fase 5 — Validação planejada

- **A1:**
  - teste de regressão: o destino fora da lista devolve os apelidos conhecidos, e a descrição traz os apelidos sem endereço;
  - etapa 4 com OK da operadora;
  - na produção: contar `Could not resolve hostname` por semana.
- **B1:**
  - ligar com OK da operadora;
  - comparar uma semana antes e depois: `[REPLAN-FACTS]`, replanos por objetivo, saída por replano.
- **B2:** ADR de implementação própria depois de B1.

## Decisões para a operadora

- **D1.** A1: as ferramentas de SSH passam a informar os apelidos configurados?
  - (a) sim; (b) não.
- **D2.** B1: ligar `REPLAN_FACTS=on` na VPS por uma semana e medir?
  - (a) sim; (b) primeiro `shadow` (só log); (c) não.
- **D3.** B2: desenhar a continuação entre objetivos da mesma conversa depois da medição de B1?
  - (a) sim; (b) não.
- **D4.** Rever a ADR-025 (segundo plano) para downloads e trabalhos longos?
  - (a) reabrir a decisão com nova medição; (b) manter desligada.
