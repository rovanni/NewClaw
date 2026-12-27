# ADR-014 — Validador único com descritores de validação

> **Status:** **aprovado** pelo operador (08/10/2026). **M0 implementado** (motor, contrato, modo de raciocínio,
> `faltou`/`dificuldade` — `src/validation/`, teste `S363`). **09/10/2026 (prioridade 0):** primeiro tipo NOVO nascido
> no motor, `suficiencia_do_pedido` (ADR-015, em produção). **09/10/2026 (noite) — TROCA FEITA (M1–M6), por decisão do
> operador:** os seis validadores antigos deixaram de decidir; grounding, qualidade, passo, conclusão, risco e
> conteúdo-molde decidem TODOS pelo motor único (o código de prompt/leitura de JSON/modelo/prazo de cada um foi removido;
> a máquina de sombra e `VALIDACAO_SOMBRA` também). Padronização (teste `S373`): UM modelo do juiz (`OBSERVER_MODEL`, mudado
> em tempo de execução por `ValidationEngine.definirModeloDoJuiz`), a política de "sem veredito" declarada no descritor
> (`semVeredito: bloquear | liberar`, exposta como `deveBloquear`) e um adaptador por tipo. O critério da §5 (período de
> sombra) foi dispensado pelo operador: "não adianta resolver o problema e não colocar para funcionar".
> **Pendente:** a revisão de plano do `RiskAnalyzer` (GERA um plano corrigido quando o juiz reprova — geração, não
> julgamento; deve migrar para o GoalPlanner); o recenseamento S356 ler o registro de descritores; a tela "Validadores".
> **Data:** 08/10/2026
> **Origem:** proposta do operador — *"ao invés de ter vários validadores diferentes, ter um padrão e apenas um
> validador; ele recebe o tipo de validação e todos os dados necessários — entrada, saída, risco etc. Como o MCP:
> uma camada que traduz para a IA e que ela descobre de forma autônoma. Assim facilita a manutenção."* E: *"o validador
> vai ter o campo opcional para o LLM registrar problemas e dificuldades, para utilizar como logs."*
> **Relacionadas:** `INFORMACAO_COMPLETA_PARA_DECIDIR.md` (o que toda decisão recebe — este ADR é como isso passa a
> ser garantido pela estrutura), `RESPONSABILIDADE_ANTES_DO_MECANISMO.md`, `ADR-010` (juiz de grounding), `ADR-013`
> (responsabilidades de verificação; gravador de voo D0), `QUANDO_EXTRAIR_DUPLICACAO.md`, `SOBERANIA_DA_CONFIGURACAO.md`.

---

## Fase 1 — Compreensão

### 1.1 O problema

O NewClaw tem seis componentes que **validam** com o LLM, cada um escrito do seu jeito:

| Validador | Arquivo | Pergunta |
|---|---|---|
| Juiz de grounding | `ObserverValidator.validateGrounding` | os dados da resposta batem com as ferramentas? |
| Validador de qualidade | `ObserverValidator.validate` | a resposta atende o pedido? |
| Validador do passo | `StepSemanticValidator` | o resultado do passo serve ao passo? |
| Validador de conclusão | `GoalExecutionLoop` (completion-validator) | o objetivo foi cumprido? |
| Análise de risco | `RiskAnalyzer` | o plano tem passo faltando, ordem errada, dependência solta? |
| Detector de conteúdo-molde | `contentStubClassifier` | o texto é conteúdo real ou molde? |

Cada um monta o próprio prompt, corta do seu jeito, lê o JSON do seu jeito, escolhe o próprio modelo e trata falha
do seu jeito. O mapeamento de 08/10 (`MAPA_INFORMACAO_DAS_DECISOES_LLM_2026-10-08.md`) mostrou o custo disso: cada um
tinha divergido num ponto diferente — 500, 600, 800, 1000 caracteres de corte; um sem o pedido, outro com um resumo,
outro com a última ferramenta só. As Sprints V1–V6 corrigiram um por um. Nada impede que divirjam de novo.

### 1.2 Tentativas anteriores

- **ADR-013 D0 (gravador de voo)** já unificou a **observação** dos três avaliadores (juiz, qualidade, risco):
  `gravarAvaliacao`, `CallTelemetry`, campo `faltou`. É o primeiro pedaço do padrão — só a parte de registro.
- **ADR-013 D1 (checklist do juiz)** foi testado e não confirmado: o formato do pedido, sozinho, não mudou o tempo.
  Lição: padronizar a forma não basta; o que pesa é o que entra e quanto o modelo raciocina.
- **`QUANDO_EXTRAIR_DUPLICACAO.md`**: a duplicação aqui passa nos dois testes — (1) conhecimento compartilhado que já
  divergiu (cortes, pedido ausente, leitura de JSON) e (2) a extração cria um módulo-folha neutro que os seis
  importam, nenhum importando o outro.

### 1.3 Questionário (RESPONSABILIDADE_ANTES_DO_MECANISMO)

- **PERGUNTA:** cada tipo de validação tem a sua — declarada no descritor, não no motor.
- **RESPONSÁVEL:** o motor executa o contrato; o descritor é dono da pergunta, das entradas e do checklist.
- **EVIDÊNCIA:** declarada no descritor com o **papel** de cada entrada (objeto, fonte de verdade, contexto do
  usuário, contexto da execução) — o motor recusa a chamada sem as entradas obrigatórias.
- **AUTORIDADE:** inalterada — cada consumidor continua decidindo o que fazer com o veredito (bloquear, rebaixar,
  replanejar). O motor só valida.
- **ESTADO:** veredito padrão `{ estado: aprovado | reprovado | nao_avaliavel, itens[], confianca, faltou?, dificuldade? }`;
  cada tipo traduz para o formato que o seu consumidor já usa (sem mudar o resto do sistema).
- **CONSUMIDOR:** os mesmos de hoje (AgentLoop, GoalExecutionLoop, GoalPlanner, sanitizePlanSteps).
- **MECANISMO:** composição — o LLM interpreta (o checklist do tipo); o determinismo valida o que é estrutural
  (entradas presentes, orçamento, JSON, citação existente na evidência).

## Fase 2 — Crítica da hipótese

Motivos para **não** fazer:

1. **Risco de "God Object".** Um validador que sabe tudo de seis domínios. Mitigação: o motor não conhece nenhum
   domínio — só executa descritores (dados). Pergunta, entradas e checklist ficam no descritor de cada tipo, em
   arquivo próprio. O motor nunca ganha um `if (tipo === 'risco')`.
2. **Formatos de saída diferentes.** O risco hoje devolve um plano reescrito; o passo devolve `relevant|mismatch`;
   o juiz devolve afirmações. Mitigação: o veredito padrão é comum; cada descritor declara um **adaptador** para o
   formato do consumidor. E a análise de risco deixa de reescrever o plano — passa só a validar, devolvendo os riscos
   ao planejador (resolve o "segundo planejador" da ADR-013 §2.5).
3. **Migração grande.** Seis componentes, muitos testes. Mitigação: um tipo por sprint, com modo sombra (§4.5).
4. **Perda de otimizações locais.** O atalho determinístico do validador do passo, o atalho `KNOWN_GOOD_TOOLS` do
   validador de qualidade. Mitigação: o descritor pode declarar **pré-verificações determinísticas** — mas elas
   passam a ser declaradas e medidas, não escondidas (e as que decidem semântica por palavra-chave ficam sob a
   proibição de `RESPONSABILIDADE_ANTES_DO_MECANISMO.md`).
5. **Abstração prematura?** Não: seis instâncias reais, com divergência medida (§1.1).

## Fase 3 — Alternativas

| Alternativa | Prós | Contras |
|---|---|---|
| A. Manter seis validadores, cobrar a regra por teste (S356) | sem migração | a regra é verificada, não garantida; cada correção é feita seis vezes |
| B. Biblioteca de funções comuns (montar prompt, ler JSON) que cada validador chama | migração leve | cada um ainda decide o que chamar; a divergência volta pelo que se esquece de chamar |
| **C. Motor único + descritores (proposta)** | a regra vira estrutura; correção feita uma vez; tipo novo = descritor novo | migração em etapas; exige adaptadores por consumidor |
| D. Usar o protocolo MCP de fato | padrão externo | MCP serve para expor ferramentas a um modelo, entre programas; aqui as validações são internas — o encaixe é o **princípio** do MCP (contrato declarativo descoberto pelo cliente), não o protocolo |

**Gate Extensão antes de Criação** (arquivos novos propostos):

1. `src/validation/ValidationEngine.ts` (motor) — precisa existir? **Sim.** O que já existe e resolve parte:
   `evaluatorFlightRecorder.ts` (registro, `faltou`), `ObserverValidator` (orçamento, corte declarado, leitura de JSON
   do juiz). Extensão pequena resolveria? Não: estender `ObserverValidator` com os outros quatro domínios o tornaria
   exatamente o God Object da Fase 2. O motor nasce **puxando** o que já existe (recorder, teto, leitura de JSON),
   não duplicando.
2. `src/validation/descritores/*.ts` (um por tipo) — precisam existir? **Sim**, mas substituem os prompts que hoje
   vivem dentro de cada validador; não somam arquivos — cada um sai de um arquivo existente.

## Fase 4 — Síntese (decisão proposta)

### 4.1 Contrato do descritor

```ts
interface DescritorDeValidacao {
  tipo: string;                       // 'saida_contra_evidencia', 'risco_do_plano', 'resultado_do_passo', ...
  pergunta: string;                   // o que exatamente está sendo decidido
  entradas: Array<{
    nome: string;
    papel: 'objeto' | 'fonte_de_verdade' | 'contexto_do_usuario' | 'contexto_da_execucao';
    obrigatoria: boolean;
    corte?: { maxChars: number };     // só para contexto; objeto e fonte de verdade nunca são cortados
  }>;
  checklist: string[];                // perguntas que o modelo responde, uma a uma
  preVerificacoes?: string[];         // verificações estruturais declaradas (ex.: citação existe na evidência)
  raciocinio: 'desligado' | 'livre';             // ver 4.3 — 'curto' saiu no M0: o Ollama só liga/desliga
  modeloConfig: string;               // chave da configuração do painel (ex.: OBSERVER_MODEL)
  adaptador: (v: VereditoPadrao) => unknown;     // formato que o consumidor de hoje já usa
}
```

### 4.2 O que o motor faz, igual para todo tipo

1. Confere as entradas obrigatórias — faltou alguma: `nao_avaliavel`, **sem chamar o modelo**.
2. Monta o prompt sempre com as mesmas seções e na mesma ordem: pergunta → contexto do usuário (pedido) → objeto →
   fontes de verdade → contexto da execução → checklist → formato de saída. Corte só onde o descritor declara, e
   **declarado no prompt**.
3. Respeita o teto `DECISION_PROMPT_MAX_CHARS`: não cabe → `nao_avaliavel` (nunca um pedaço).
4. Chama o modelo do tipo (escolhido no painel), com o modo de raciocínio do tipo.
5. Lê a saída num formato só; roda as pré-verificações determinísticas declaradas.
6. Registra tudo no gravador de voo (antes/durante/depois/efeito).
7. Devolve o veredito padrão — e o adaptador traduz para o consumidor.

### 4.3 Sugestões incorporadas

- **Campos de observação `faltou` e `dificuldade`** (operador): opcionais em todo tipo; `faltou` = informação que
  faltou; `dificuldade` = outro problema (pedido ambíguo, evidências que se contradizem, regra que não se aplica bem).
  Vão só para o gravador; nenhuma decisão os lê; o relatório semanal agrupa os repetidos.
- **Modo de raciocínio por tipo.** Medido em 07–08/10: o juiz passou 83% do tempo raciocinando; numa sondagem, o
  mesmo pedido levou 12,7 s com raciocínio e 1,7 s com `think: false`. Hoje não é configurável. O descritor declara;
  o provedor aplica quando suporta (Ollama `think`; os demais ignoram, registrado na telemetria).
- **Modelo por tipo, visível no painel.** Substitui `OBSERVER_MODEL`/`RISK_MODEL`/`CLASSIFIER_MODEL` espalhados por
  uma lista de tipos no painel — sem modelo escolhido, o modelo padrão do provedor (issue 068).
- **Tela "Validadores" no painel:** por tipo — modelo, tempo médio, % não avaliável, `faltou` mais repetidos.
- **Recenseamento por registro:** o teste S356 passa a ler o registro de descritores, não a varrer o código.

### 4.4 Fora do escopo

Classificadores de roteamento (UnifiedIntentRouter, GoalExtractor, DomainRegistry, ModelProfileRegistry), o
planejador e o AgentLoop — não validam, produzem decisão de fluxo ou trabalho. Podem virar tipos depois, se o padrão
se provar; não nesta ADR.

### 4.5 Migração (um tipo por sprint)

| Sprint | Entrega |
|---|---|
| M0 | Motor + contrato + veredito padrão + `faltou`/`dificuldade`, sem nenhum tipo migrado; testes do motor |
| M1 | `saida_contra_evidencia` (juiz de grounding) em **modo sombra**: roda junto do juiz atual, não muda veredito, registra discordâncias |
| M2 | Troca do juiz pelo tipo, se a sombra concordar (critério: §5) |
| M3 | `qualidade_da_resposta` (sombra → troca) |
| M4 | `resultado_do_passo` e `conteudo_molde` |
| M5 | `risco_do_plano` — só validação; riscos voltam ao planejador como fato |
| M6 | `conclusao_do_objetivo`; S356 lê o registro; tela "Validadores" no painel |

Cada sprint: regressão completa, teste de navegação como leigo, validação ao vivo (modelos offline quando a cota da
nuvem não permitir), commit separado.

## Fase 5 — Validação

- **Baseada em evidência real?** Sim — seis validadores com divergência medida (mapa de 08/10) e seis correções
  feitas uma a uma (V1–V6).
- **Resolve estrutura ou sintoma?** Estrutura: torna impossível chamar uma validação sem as entradas declaradas.
- **Reduz a complexidade total?** Sim no médio prazo: seis montadores de prompt, seis leitores de JSON e seis
  tratamentos de falha viram um; cada tipo fica com a pergunta e o checklist.
- **Elimina fontes de verdade múltiplas?** Sim — teto, corte declarado, formato de saída, observação e registro.
- **Mantém a filosofia do Cognitive Kernel?** Sim: LLM interpreta, determinismo valida; o motor não decide nada do
  domínio.
- **Incremental e reversível?** Sim: um tipo por sprint, com modo sombra; trocar de volta = apontar o consumidor
  para o validador antigo, que só é removido depois de a troca se provar.

### Critério de sucesso para trocar cada tipo (M2, M3...)

Na sombra, por pelo menos alguns dias de uso real: o tipo novo concorda com o antigo nos casos rotulados; nos
desacordos, o novo está certo na maioria (conferido à mão contra a evidência); o tempo médio não piora; e as
observações `faltou` não apontam entrada obrigatória ausente.

### Riscos que permanecem

- O modo de raciocínio desligado foi medido numa sondagem só (1 caso); a qualidade dos vereditos sem raciocínio em
  casos longos não foi medida — M1 mede, na sombra.
- O formato único de veredito pode não cobrir bem um tipo futuro; o adaptador por tipo absorve, mas se precisar de
  campos novos o contrato muda (versão do contrato registrada no gravador).

## Registro de implementação

- **M0 (08/10/2026):** `src/validation/contratoDeValidacao.ts` (descritor, veredito padrão, registro de tipos com
  validação do contrato, leitura estrutural da saída, agregação por itens, citação conferida pelo código) e
  `src/validation/ValidationEngine.ts` (motor). `ChatFallbackOptions.raciocinio` → `think: false` no Ollama (streaming
  e sem streaming), registrado na telemetria. `INSTRUCAO_DIFICULDADE` ao lado de `INSTRUCAO_FALTOU`. Teto único
  `DECISION_PROMPT_MAX_CHARS`. Desvio do desenho: o modo `curto` saiu — o Ollama só aceita ligar/desligar o
  raciocínio na maioria dos modelos; um "curto" não teria implementação real. O motor está no registro do
  recenseamento (linha 16 do mapa).
- **Campanha 09/10/2026 (modelo local OpenAI-compatível):** `raciocinio: 'desligado'` passa a chegar também ao
  servidor OpenAI-compatível (`chat_template_kwargs.enable_thinking=false`) — mas só quando o operador declarou o
  controle de raciocínio no provedor (Ligado/Desligado no painel). Sem declaração, nada é enviado: a API oficial
  da OpenAI pode recusar o campo, e a capacidade do servidor é declarada pelo operador, não adivinhada. Evidência:
  produção 08/10, juiz em servidor local com raciocínio "padrão do modelo" gerou 10.950 tokens em 307 s para um
  veredito; com o raciocínio desligado no provedor, 26 s e veredito válido. **Pendente (decisão do operador):** se os
  avaliadores atuais (antes da migração M1–M6) devem declarar `raciocinio: 'desligado'` — a qualidade dos vereditos
  sem raciocínio em casos longos continua não medida (ver "Riscos que permanecem").
- **09/10/2026 — campanha prioridade 0 (juiz padronizado):**
  - Tipo novo `suficiencia_do_pedido` (ADR-015) — o primeiro a nascer no motor, já decidindo em produção.
  - Extensões genéricas do contrato: `fontesDaCitacao` (de quais papéis a citação pode vir) e `camposExtras`
    (campos de texto a mais na saída, devolvidos em `VereditoPadrao.extras`).
  - M1–M6 em SOMBRA: `saida_contra_evidencia` (juiz de grounding), `qualidade_da_resposta`, `resultado_do_passo`,
    `risco_do_plano`, `conclusao_do_objetivo`, `conteudo_molde` (`src/validation/tipos/`). Um só jeito de rodar em
    sombra: `src/validation/sombra.ts` (`rodarEmSombra`) — depois do veredito real, sem bloquear, com as MESMAS entradas,
    comparação no gravador do validador atual (efeito `sombra_motor_comparada`). Ligado por `VALIDACAO_SOMBRA`.
  - Primeira medição real (modelo local, 2 pedidos, todas as sombras): grounding concordou 3/4 — no desacordo o juiz
    atual marcou "Amanhã é sábado, 10/10" como não avaliável (contra a própria regra: dia da semana de uma data não se
    julga) e bloqueou a resposta; o motor validou, com todas as citações conferidas. Passo 2/2, conclusão 1/1
    concordaram; risco 0/1 (o atual pediu passo de entrega numa pergunta respondida no chat; o motor aprovou).
  - Custo: com todas as sombras ligadas num servidor de um pedido por vez, 144 s → 412 s. Por isso desligado por padrão.
- **09/10/2026 (noite) — a TROCA (M1–M6), pedida pelo operador:** deixar os validadores novos em sombra e os antigos
  decidindo era "enxugar gelo" — o problema continuava aparecendo. Os seis passaram a decidir pelo motor único:
  - Grounding (`ObserverValidator.validateGrounding`): tipo `saida_contra_evidencia`; evidência e resposta inteiras
    (sem corte; acima do teto → `UNVALIDATED`), citação de cada veredito conferida pelo código. As experiências de
    sombra do juiz antigo (`GROUNDING_EVIDENCE_SHADOW`, `GROUNDING_SHADOW_MODEL`) saíram com ele.
  - Qualidade (`ObserverValidator.validate`): tipo `qualidade_da_resposta`; ganhou o item "não afirmar ação feita sem
    ferramenta" (`claimed_without_execution`, portão `AgentLoop.verificarAcaoAfirmada`).
  - Passo (`StepSemanticValidator`): `resultado_do_passo`, agora por itens (sim/não/sem evidência → relevante/
    incompatível/não verificável). Conclusão (`GoalExecutionLoop.validateGoalCompletion`): `conclusao_do_objetivo`,
    com as regras de interpretação de saída que estavam no prompt antigo agora no checklist. Conteúdo-molde
    (`contentStubClassifier`): `conteudo_molde`.
  - Risco (`RiskAnalyzer`): o juiz (`risco_do_plano`) decide se o plano tem riscos; só quando reprova roda o revisor,
    que ESCREVE o plano corrigido recebendo os riscos como fato. Esse revisor é geração (pertence ao GoalPlanner) —
    fica registrado como pendente, não como juiz.
  - Padronização conferida por auditoria dos sete descritores (divergências achadas: 4 chaves de modelo, política de
    falha dentro de cada consumidor, adaptador só em 3 tipos) e travada pelo teste `S373`.
  - Fora do ADR, consequência: `VALIDACAO_SOMBRA`, `src/validation/sombra.ts` e os testes S306/S307/S369 foram removidos.

> **Atualização 10/10/2026:** o jeito de CHAMAR o modelo juiz (modo de raciocínio, fatias do orçamento, disjuntor) passou a ser descoberto/aprendido pelo motor — ver `ADR-016`.

- **25/12/2026 — a citação recusada volta uma vez ao juiz (S569).**
  - **Defeito.** Com o modelo de nuvem em uso (24/12, 75 vereditos sobre respostas certas), 17 vieram errados: 15 com citação
    recusada, 13 deles só por isso: o juiz unia dois pedaços por " / " ou " | ", ou emendava um comentário na cópia. O trecho não existia na fonte, o item virava
    "sem evidência" e a resposta certa, "não avaliável": aviso indevido, etapa refeita, replanejamento.
  - **Correção.** (1) `trecho` pode vir como lista; todos os pedaços precisam existir, inclusive os curtos, que sozinhos não provam nada.
    (2) A citação que não está na fonte volta UMA vez ao mesmo juiz, com a conversa inteira. Ele copia de novo e diz em `sustenta` se,
    relendo, a fonte confirma o que marcou. Só a confirmação explícita (`true` ou "sim") mantém o item: resposta ausente, "nao" ou outro veredito no lugar é desistência. Ele
    pode desistir, nunca trocar o veredito. (3) `citacaoExigidaEm`: em
    `suficiencia_do_pedido`, "nao" quer dizer "não está escrito em lugar nenhum" e deixou de exigir citação. (4) A conferência também usa a
    fonte com os segredos mascarados (ADR-019), que é o texto que o juiz lê. (5) Só a citação conferida segue adiante como "na fonte".
  - **O primeiro pedido do juiz contra a evidência não mudou, e isso é decisão.** Três versões que falavam de lista nele foram medidas e
    descartadas: o juiz passou a juntar afirmações num item só (10 de 42 execuções do caso da lista de músicas, contra 0 de 18 no pedido
    atual; em medição posterior, com o pedido atual, 2 de 24), a copiar pedaços demais e, na terceira, **aprovou uma resposta errada**.
  - **`sustenta` e a barreira de assunto também saíram de medição.** Com 18 afirmações falsas marcadas como certas e mal citadas de
    propósito, sem essa pergunta o juiz copiava uma linha qualquer e 15 passavam; com ela, 2. A nova citação precisa ainda ter uma palavra
    ou um número em comum com o item, com o valor que ele traz ou com a citação que falhou (`citacaoDoMesmoAssunto`): aplicada às respostas gravadas da última rodada antes dela, a
    barreira derruba as 6 citações falsas que ainda eram aceitas e nenhuma das 104 recuperadas das falhas reais; na rodada anterior, 5 de 7 e 1 de 109. A falsa que cita uma linha parecida, com o mesmo nome, passa por ela. Preposições e afins não contam como
    palavra em comum (`src/shared/palavrasDoTexto.ts`, a lista da busca na conversa, mais as que só este uso precisa). Ela não decide se a citação
    prova o item, só recusa a que não conserta nada; o item recusado fica como ficava antes da segunda chance.
  - **Número cortado ao meio não é citação.** "erros=7" era achado dentro de "erros=75", e "75" dentro de "1750", em qualquer tamanho de
    trecho e desde antes desta mudança. A conferência agora recusa dígito colado em dígito, o milhar
    cortado ("R$ 750,00" não é "R$ 1.750,00"), a casa inteira antes do ponto ("25 ms" não é "1.25 ms") e o sinal de menos perdido, com ou
    sem moeda ("R$ 750,00" não é "-R$ 750,00"). Zero à esquerda de um número solto não conta: "122" vale por "0122". No resto, ponto e vírgula não decidem, porque a forma não diz se separam campos (data, versão, lista) ou casas decimais. Refeita sobre 5.113 citações gravadas,
    nenhuma que valia deixou de valer.
  - **Revisões independentes (25 e 26/12).** A primeira achou nove defeitos na versão inicial; a segunda, onze na correção deles; a terceira, sete na
    correção seguinte; as cinco últimas trataram só do número cortado e do texto do segundo pedido. Dois eram graves: um pedaço curto com hífen ("-5") lançava exceção e o veredito inteiro se perdia; e a regra do número
    cortado, na forma que interpretava vírgula e ponto, parava o processo por 40 s com uma lista de 78 KB (por isso a regra atual só olha o vizinho). Foram corrigidos com teste, fora os que estão em "Limites". Os que explicam o
    desenho: só confirmação explícita mantém o item; entre uma confirmação e uma desistência do mesmo item, em qualquer ordem, fica a
    desistência; um "nao" dito em qualquer das duas leituras continua registrado como contradição apontada, e a resposta não sai só com
    aviso; o número do item é o da resposta do próprio juiz; o registro separa o que não foi pedido, o que ele retirou e o que não tinha
    relação com o item, e guarda a versão do segundo pedido.
  - **Medição final** (25 e 26/12, Qwen4 local, motor real, com o texto atual do segundo pedido). As regras de número mudaram depois dela e
    foram conferidas sobre as respostas gravadas, sem chamar o modelo de novo.
    - Vereditos completos, níveis baixo e alto: 84 de 86 certos, e nenhuma resposta errada aprovada. Os 2 errados saíram "não avaliável".
    - Só a citação das 15 falhas reais da nuvem, refeita: 11 certas, 3 "não avaliável", 1 "reprovado". As 2 falhas do próprio Qwen4
      continuaram "não avaliável".
    - Vereditos certos com a citação estragada de propósito, contradições e ausências verdadeiras: 54 de 56 mantidos no nível baixo, 27 de 28 no alto.
      Os 3 perdidos viraram "não avaliável". Nenhuma contradição se perdeu.
    - Afirmações falsas dadas como certas e mal citadas de propósito: **7 de 126 passaram no nível baixo e 1 de 54 no alto**. São
      execuções de um caso só, a lista de músicas em que um item está presente; a diferença entre os níveis pode ser acaso (p = 0,44).
    - App inteiro, 9 cenários em três rodadas: 8 certos. O outro parou no pedido de confirmação do modo SAFE para rodar um script, que é o
      comportamento esperado, e não foi até o fim. A segunda chance só foi acionada numa das rodadas: 7 citações estragadas, 7 refeitas e
      aceitas, resposta certa.
  - **Tentativa descartada.** Nas que passaram, a resposta dizia que algo não estava numa lista de mais de mil linhas; o juiz achava só um
    parecido e afirmava ter procurado. Mandar, no segundo pedido, procurar o que contradiz a marca não mudou o resultado (5 de 108 com a
    frase, 6 de 108 sem ela), e a primeira redação levava a retirar um "nao" certo. A frase saiu. O erro é de leitura do modelo, e o mesmo
    juízo passaria se a primeira citação viesse bem copiada; se o nível de raciocínio muda isso, fica para medir na
    decisão sobre nível por função.
  - **Limites.** A conferência prova que o trecho existe, não que ele basta: uma linha real sobre o mesmo assunto, mas
    incompleta, passa, como já passaria se fosse a primeira citação. Quando o juiz não citou nada na primeira vez, só resta comparar com o
    item, e uma linha certa pode não ter palavra em comum com ele: fonte em outra língua, ou contagem que cita uma linha da lista (1 das 5 citações
    recuperadas do Qwen4). O item fica sem evidência, como antes: aceitar qualquer linha nesse caso deixaria passar dado inventado. Um
    pedaço de número separado por vírgula ainda é achado ("75" em "7,75"; "750.00" em "1,750.00" sem símbolo de moeda), e com quatro
    caracteres ou mais prova sozinho, porque a vírgula também separa campos. Também passam as casas decimais cortadas à direita ("1" em
    "1.25", mesma forma de "Node 20" em "Node 20.11"), o milhar com espaço ("750 000" em "1 750 000", "5,00" em
    "USD1 005,00") e o negativo escrito de outro jeito
    ("(R$ 750,00)", "- R$ 750,00", "-BRL 750,00"). No sentido contrário, são recusados, e custam a segunda chamada, o fim de data, versão ou IP
    ("11.1" em "Node 20.11.1") o item de lista com traço colado ("5 camisas" em "-5 camisas") e o
    zero à esquerda logo depois de um número curto ("122 Nina" em "Faixa 12", nova linha, "0122 Nina"). O
    mesmo número escrito de outra forma ("12.5" e "12.50") não casa e custa a segunda chamada. O "reprovado" acima é erro de julgamento que antes ficava
    escondido como "não avaliável". As 15 falhas foram refeitas por outro modelo (Qwen4), não pelo modelo de nuvem que as produziu.
- **Relato opcional vazio não descarta o veredito (S581, 27/12/2026).** Em 11/10/2026 o leitor passou a tratar `faltou` ou
  `dificuldade` presente e vazio como saída inválida, para cobrar descrições úteis. Isso contrariava a seção 4.3 ("nenhuma decisão os
  lê"): um campo só de observação anulava a decisão do juiz, e no revisor de risco rejeitava o plano. Modelos que preenchem todos os
  campos do JSON, com `""` ou `null` no que não se aplica, perdiam o veredito nos dois modos, e o objetivo terminava como "validação
  técnica indisponível". Medido com um modelo local pequeno, motor real, 11 casos em três rodadas: 19 de 33 conclusões sem veredito; nas
  quatro saídas examinadas o juiz tinha reprovado certo. Nas duas produções, com modelos de nuvem, 0 de 469 avaliações registradas foram
  descartadas assim. Vazio, nulo ou de outro tipo agora é o mesmo que omitido; o pedido de descrição específica continua no prompt.
  Junto, "não" passou a ser lido como o `nao` do contrato, e a recusa de um item diz o que há de errado nele.
  Os mesmos casos, com o mesmo modelo, depois da correção: nenhuma conclusão sem veredito e 30 de 33 certas (antes, 12). As três
  erradas são de um caso só: o corte de vídeo que terminou com código 0 e avisou que o arquivo saiu vazio.
