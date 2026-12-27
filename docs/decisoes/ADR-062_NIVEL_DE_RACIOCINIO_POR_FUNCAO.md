# ADR-062 — O nível de raciocínio de cada função é escolha de quem usa

Data: 26/12/2026. Status: **aceita** (26/12/2026), com D1(a), D2(a) e D3(a).

Relacionadas:
- ADR-014 (validador único) e ADR-016 (juiz adaptativo);
- ADR-024 (trabalho do modelo em tokens) e ADR-027 (só parar por silêncio);
- `docs/ARCHITECTURE/SOBERANIA_DA_CONFIGURACAO.md`;
- `docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`;
- `docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`.

## O problema

Modelos atuais aceitam níveis de raciocínio, e o nível muda muito quanto eles escrevem antes de responder. O NewClaw não escolhe
nível nenhum: cada chamada usa o padrão do modelo. No `glm-5.3-flash:cloud`, usado hoje em todas as funções das duas instalações, o
padrão é `max`, o mais caro. Uma saudação classificada e um plano de dez etapas pensam no mesmo nível.

Entre 80% e 98% da saída das funções mais usadas é raciocínio, não resposta (medido no log `[TOKENS-SOMBRA]`).

O código só conhece "ligado" e "desligado" (`ChatFallbackOptions.raciocinio`). A ADR-014 descartou um modo "curto" porque, na época, o
Ollama só ligava ou desligava. Isso mudou.

## O que o servidor informa hoje

O Ollama passou a declarar, por modelo, os níveis aceitos e o padrão, no campo `thinking` do `/api/show`. Medido em 26/12/2026:

| Modelo | Níveis aceitos | Padrão |
|---|---|---|
| `glm-5.3-flash:cloud`, `glm-5.3:cloud` | `low`, `high`, `max` | `max` |
| `glm-5.2:cloud` | desligado, `high`, `max` | `high` |
| `deepseek-v4.1-flash:1017-cloud` | desligado, `low`, `high`, `max` | `high` |
| `gemma4:cloud`, `gemma4:31b-cloud` | desligado, ligado | desligado |
| `kimi-k2.7-code:cloud` | desligado, ligado | ligado |

As duas instalações (Ollama 0.40.26 e 0.40.16) devolvem o mesmo para o `glm-5.3-flash`. A tabela é evidência desta data, não uma lista para
o código. A consulta levou cerca de 3 ms.

Segundo a [documentação do Ollama](https://docs.ollama.com/capabilities/thinking):
- os nomes são de cada modelo e devem ser usados como o servidor informa;
- um nome que o modelo não conhece vira o padrão, sem erro;
- `think: false` num modelo que não desliga usa o menor nível dele.

### Defeito encontrado no levantamento

Quando um juiz não dá veredito, o motor tenta de novo com o raciocínio "desligado" (`PerfilDoJuiz`). O `glm-5.3-flash` não desliga. O
efeito atual documentado é rodar no menor nível, mas o gravador e o log registram `desligado`.

O comportamento do servidor também mudou com o tempo. Nas 11 chamadas desse tipo registradas de 16 a 30/10, o modelo não usou o canal de
raciocínio e escreveu tudo na resposta (1.130 a 21.908 tokens). Na única desde então, em 12/12, voltou a raciocinar em separado.

Há uma consequência maior: depois de falhas seguidas, o perfil põe esse modo em primeiro lugar. Com o histórico real da instalação Windows
(654 vereditos em 677 chamadas no modo normal, 11 em 16 no outro), bastam três falhas seguidas; conferido executando o `PerfilDoJuiz`. A partir daí,
os juízes daquele modelo rodam primeiro no menor nível sem que ninguém tenha escolhido. A correção faz parte desta ADR.

## O que foi medido

**Teste de 24/12/2026**, `glm-5.3-flash:cloud`, código do NewClaw, 96 itens por nível somando todos os blocos. Acertos:

| Função | `low` | `high` | `max` |
|---|---|---|---|
| Juiz: resposta contra a evidência (17 casos) | 25 de 29 | 27 de 29 | 29 de 29 |
| Juiz: a mesma conferência, 5 casos escolhidos por serem difíceis, 5 vezes cada | 16 de 25 | 19 de 25 | 23 de 25 |
| Juiz: conclusão, qualidade, resultado do passo e suficiência | 28 de 28 | 28 de 28 | 28 de 28 |
| Agente, depois de corrigido o arquivo-alvo (S565, ainda fora do `main`) | 15 de 15 | 15 de 15 | 15 de 15 |
| Planejador, nota às cegas (9 planos por nível) | 5,9 (pior: 2) | 7,6 (pior: 5) | 8,6 (pior: 7,5) |
| Textos escritos, nota às cegas (15 por nível) | 7,9 (pior: 4) | 8,3 (pior: 7) | 8,9 (pior: 7,5) |

Nos 5 casos difíceis, os 17 erros foram o juiz não aceitar uma resposta certa: 15 "não avaliável" e 2
"reprovado". O custo é um aviso indevido ou uma etapa refeita. A maior parte vinha de citação mal copiada, que o PR #143 passou a devolver
ao juiz. A diferença entre os níveis pode ser menor hoje e precisa ser medida de novo.

Tokens de saída por chamada, em média:

| Função | `low` | `high` | `max` |
|---|---|---|---|
| Agente | 75 | 129 | 613 |
| Planejador | 853 | 1.310 | 5.052 |
| Resposta contra a evidência | 1.373 | 3.390 | 9.637 |
| Conclusão do objetivo | 299 | 449 | 2.741 |
| Qualidade da resposta | 348 | 533 | 2.869 |
| Resultado do passo | 156 | 223 | 735 |
| Suficiência do pedido | 190 | 406 | 2.440 |

**Uso real**, instalação Linux, chamadas do `glm-5.3-flash` em dezembro: 4 dias com uso, 2,12 milhões de tokens de saída.

| Função | Parte da saída |
|---|---|
| Planejador (plano e replano) | 31,9% |
| Agente | 26,6% |
| Resposta contra a evidência | 18,9% |
| Conclusão, qualidade, resultado do passo e suficiência | 13,2% |
| Outras, não medidas por nível | 9,4% |

**Projeção**, aplicando as proporções do teste ao uso real:

| Escolha | Saída a menos |
|---|---|
| `high` só nos quatro juízes simples | 10% |
| `high` nos quatro juízes e no agente | 31% |
| `high` em tudo que foi medido, inclusive planejador e evidência | 67%, com perda medida de qualidade |

Saída não é o custo todo. Pelos preços usados no teste e sem descontar o cache, 31% a menos de saída dá cerca de 16% a menos no total,
porque a entrada do agente pesa muito.

### O que a medição não diz

- As amostras são pequenas: 4 a 10 por nível em cada um dos quatro juízes simples. "Acertou igual" não prova que são iguais.
- As notas às cegas foram dadas por um modelo (Claude), não por uma pessoa.
- Vale para um modelo só. Outro modelo com os mesmos nomes de nível pode se comportar de outra forma.
- Classificador, revisor de risco, síntese, conteúdo-molde e aprendizado de habilidades não foram medidos por nível.
- No Qwen4 local, em 25 e 26/12, afirmações falsas mal citadas passaram 7 vezes em 126 no nível baixo e 1 em 54 no alto. É um caso só, e a
  diferença pode ser acaso (p = 0,44).
- São 4 dias de uso em dezembro. A distribuição entre funções muda com o tipo de pedido.

## Questionário (Responsabilidade antes do Mecanismo)

| | |
|---|---|
| Pergunta | Quanto esta função deve raciocinar neste modelo? |
| Responsabilidade | Quem opera a instalação, no mesmo lugar em que escolhe o modelo da função |
| Evidência | Os níveis que o servidor declara para o modelo; as medições, como informação |
| Autoridade | A escolha explícita. Sem escolha, o padrão do modelo |
| Estado | Função → modelo e nível, na configuração |
| Consumidor | A chamada ao provedor, o medidor de tokens e o perfil do juiz |

Conferir se o nível existe para o modelo é estrutural, e o código faz. Dizer que nível basta para uma função é julgamento de custo contra
qualidade, e o código não faz.

## Como outros sistemas fazem

- **[Codex](https://developers.openai.com/codex/subagents.md):** cada agente pode ter o próprio modelo e o próprio nível
  (`model_reasoning_effort`). Um modelo escolhido sem nível usa o padrão dele.
- **[OpenClaw](https://docs.openclaw.ai/tools/thinking.md):** mostra só os níveis que o modelo aceita e recusa, com a lista de
  opções, um nível digitado que não existe. Os níveis vêm de perfis por provedor e modelo mantidos no próprio projeto.
- **[Ares](https://arxiv.org/abs/2603.07915) (2026):** um modelo pequeno, treinado para isso, escolhe o nível a cada passo. Relata até 52,7% menos tokens de raciocínio com pouca
  perda, e que usar o nível baixo em tudo piora bastante.
- **[Reasoning Is Not Free](https://arxiv.org/abs/2605.10805) (2026):** em juízes, raciocinar ajuda muito na verificação estruturada e pouco, ou até atrapalha, em avaliações
  simples. Combina com o que foi medido aqui: a conferência contra a evidência é a que mais perde com menos raciocínio.

Dos dois últimos foi lido só o resumo.

## Alternativas

| Alternativa | Por que não |
|---|---|
| Não fazer nada | Mantém o nível mais caro em funções que acertaram igual com menos |
| Um nível para tudo | O planejador e a conferência contra a evidência perderam qualidade |
| Trocar o modelo das funções simples | Já é possível no painel e continua sendo. Obriga a manter dois modelos para variar uma característica de um só |
| Nível fixo no código, por função | É escolher pelo usuário, com base em um modelo. Os nomes mudam de um modelo para outro |
| Escala própria ("econômico", "equilibrado", "máximo") | Exige inventar a equivalência com os níveis de cada modelo |
| Tabela por modelo no código, como a do OpenClaw | O servidor já informa. Uma tabela envelhece a cada modelo novo |
| O código aprender o nível mais barato que funciona | Ele só observa se houve veredito, não se o veredito estava certo. A sombra da ADR-024 (`JUIZ_MODO_PELO_CUSTO`) tem esse limite |
| Escolher a cada passo, como o Ares | Precisa de um modelo treinado e soma uma chamada por passo |
| **Escolha por função, com os níveis que o servidor declara** | **Recomendada** |

## Proposta

1. **Descobrir.** O catálogo de modelos passa a guardar os níveis aceitos e o padrão, lidos do `/api/show`. Servidor que não informa: o
   painel diz isso e não oferece escolha.
2. **Escolher.** Ao lado do modelo de cada função, o painel mostra "Padrão do modelo (max)" e os níveis daquele modelo. A instalação
   atualizada não muda de comportamento até alguém escolher.
3. **Guardar junto do modelo.** O nível vale para o par função e modelo, no mesmo registro que já guarda o modelo (configuração ativa no
   banco e `.env`). Ao trocar o modelo da função, o nível volta ao padrão, e o painel avisa: a escolha foi feita para outro modelo.
4. **Aplicar.** O nível só é enviado ao modelo para o qual foi escolhido. Se a chamada cair num modelo reserva, este usa o próprio padrão.
5. **Conferir antes de enviar.** Um nível que o servidor não declara não é enviado, porque o Ollama o trocaria pelo padrão sem avisar. A chamada segue
   no padrão, e a diferença aparece no log e no painel.
6. **Registrar o que aconteceu.** O nível pedido vai para o gravador de voo e para o `[TOKENS-SOMBRA]`. O medidor separa tokens e
   velocidade por nível, porque o gasto médio por chamada variou de 5 a 13 vezes entre os níveis.
7. **Segunda tentativa do juiz.** O nível escolhido é sempre o primeiro, seja qual for o histórico. A outra tentativa só roda quando não
   houve veredito e nunca repete a primeira: vai "desligada" se o modelo desliga; se não desliga, vai no padrão dele, ou no "menor nível"
   quando o padrão foi o escolhido. O registro diz qual foi. Sem nível escolhido, a ordem aprendida pela ADR-016 continua, com o nome
   certo no registro. O que se aprende com um nível escolhido fica à parte: não muda a ordem do outro tipo de conferência.

Não há teto de saída, prazo novo nem limite de gasto (ADR-027). Nível é pedido ao modelo, não corte.

### Extensão antes de Criação

Nenhuma Tool, Skill ou Script novo, e nenhum arquivo novo em `src/` fora dos testes. O que muda:

| Arquivo | Mudança |
|---|---|
| `core/OllamaProvider.ts` | Ler os níveis no `/api/show` (guardados por 5 min) e enviá-los, com e sem streaming |
| `core/providerTypes.ts` | Níveis no `ModelInfo`; as funções com nível e o formato guardado, `<nível>@<modelo>` |
| `core/ProviderFactory.ts` | `raciocinioDaFuncao`: a única regra que decide se um nível é enviado. A chamada, o juiz e o medidor perguntam a ela |
| `core/medidorDeTrabalho.ts`, `core/streamVigiado.ts` | Medir por nível |
| `AgentLoop.ts`, `GoalPlanner.ts`, `RiskAnalyzer.ts`, `GoalExtractor.ts`, `GoalExecutionLoop.ts`, `DomainRegistry.ts`, `agentMediaHandlers.ts` | Dizer a função que a chamada atende |
| `validation/perfilDoJuiz.ts` | Aprendizado separado por nível; a tela do juiz soma todos os níveis do modelo |
| `validation/ValidationEngine.ts`, `contratoDeValidacao.ts`, `tipos/saidaContraEvidencia.ts` | Nível escolhido primeiro; registro correto da segunda tentativa; o tipo declara qual dos dois níveis usa |
| `index.ts`, `dashboard/routes/config.ts`, painel de Modelos | Guardar e mostrar, em pt-BR, en-US e es-ES |

O `SkillLearner` usa o modelo do planejador e, por isso, segue o nível dele. O `ModelProfileRegistry` não mudou: o nível é
resolvido no `ProviderFactory`, que conhece o modelo de cada tentativa.

As chamadas que hoje não seguem uma função do painel (por exemplo, o `UnifiedIntentRouter`, que usa o modelo padrão do provedor) continuam
no padrão do modelo. O painel não pode prometer um controle que não chega a elas.

## Decisões

**D1. Quem escolhe o nível?**
- **(a) O usuário, no painel; sem escolha, o padrão do modelo. Recomendada.** Nada muda sozinho.
- (b) O NewClaw já vem com um nível por função. Economiza sem ninguém mexer, mas generaliza a medição de um modelo.

**D2. O juiz tem um nível só ou dois?** O modelo do juiz continua único nas duas opções.
- **(a) Dois: "resposta contra a evidência" e "demais conferências". Recomendada.** São os dois comportamentos medidos.
- (b) Um só. Mais simples, mas obriga a escolher entre economizar 10% da saída e manter o acerto da conferência contra a evidência.

**D3. Que níveis usar primeiro nas duas instalações, depois de publicado?**
- **(a) `high` só nas demais conferências; agente, planejador e evidência ficam em `max`. Recomendada.** Cerca de 10% menos saída, sem perda
  medida.
- (b) O mesmo e `high` também no agente. Cerca de 31% menos saída. O agente acertou igual, mas também escreve as respostas, e a nota dos
  textos caiu de 8,9 para 8,3.
- (c) Tudo em `max` até uma medição maior.

Com (a), o agente vira a próxima medição: mais casos de resposta escrita em `high` e em `max`, comparados às cegas. O uso do modelo de
nuvem será pedido antes, com estimativa.

## Incrementos

1. Descoberta dos níveis e registro correto da segunda tentativa do juiz. Não muda nenhuma escolha.
2. Nível por função, do painel até a chamada, com o medidor separado por nível.
3. Uso real com a D3 e comparação com dezembro.

**Fora desta ADR, com motivo:** servidores compatíveis com OpenAI, Gemini e Anthropic. O caminho atual deles não informa ao NewClaw os níveis
aceitos, e nenhuma das duas instalações os usa nas funções, então não haveria como validar com uso real. Eles continuam como hoje, inclusive com o
ligado/desligado do provedor local, e o painel diz que o nível não está disponível. Retomar quando um deles for escolhido para alguma função;
a decisão é da operadora.

## Critérios de sucesso

| Situação | Esperado |
|---|---|
| Instalação atualizada, nada escolhido | O corpo da chamada é idêntico ao de antes |
| Nível escolhido para o planejador | Só as chamadas do planejador levam o nível |
| Modelo da função trocado | O nível volta ao padrão, com aviso |
| Nível que o modelo não declara, vindo do `.env` | Não é enviado; o log e o painel dizem |
| Queda para um modelo reserva | O reserva usa o próprio padrão |
| Juiz com nível escolhido e falhas seguidas | O nível escolhido continua sendo o primeiro |
| Segunda tentativa num modelo que não desliga | Diferente da primeira, e nunca registrada como "desligado" |
| Servidor sem o campo `thinking` | Sem escolha no painel e sem erro |
| Reinício pelo PM2 | O nível salvo no painel continua valendo (S561) |
| Uso real com a D3 | Menos saída nas conferências trocadas, sem aumento de "não avaliável" nem de etapas refeitas |

Validação nas quatro etapas da diretriz, com instância isolada e modelo real, no Windows e no Linux.

## Riscos

- **Qualidade que o teste não viu.** O gravador permite comparar vereditos antes e depois; um erro de juiz em `high` leva a refazer a
  comparação daquele tipo.
- **Mais uma opção no painel.** O padrão dispensa mexer. O texto diz o que muda: pensa menos, responde mais rápido e pode errar mais em
  tarefa difícil.
- **O medidor recomeça para o nível novo.** Até juntar amostras, vale o prazo de um modelo sem medição. Isso não corta quem ainda gera
  (ADR-027).
- **O servidor pode mudar os níveis.** Por isso eles são lidos, e não gravados no código.

## Reversão

Voltar a função para "Padrão do modelo" restaura o comportamento de hoje, sem publicar nada. Desfazer o código deixa um campo sem uso na
configuração.

## Validação

- **Regressão:** `S572`, com um servidor Ollama simulado por HTTP, e 22 mutações, todas reprovadas pelo teste.
- **Windows, instância isolada, modelo local real (26/12/2026):** com "desligado" escolhido para conversa e demais conferências, um repassador
  entre o NewClaw e o Ollama gravou `think: false` só nessas chamadas. Planejador, classificador e tarefa seguiram sem o campo. A escolha
  sobreviveu ao reinício, e o aviso de modelo trocado apareceu no painel.
- **Conversa completa na mesma instância, com o código final (26/12/2026):** a conversa e a primeira tentativa do juiz foram com
  `think: false`; a segunda tentativa do juiz foi com o padrão do modelo; a resposta foi entregue.
- **Aprendizado de skill, Windows, modelo local real (26/12/2026):** com "desligado" escolhido para o planejador, o planejador e o
  aprendizado foram com `think: false`, e a skill foi criada. Conversa, classificador e a primeira tentativa dos juízes seguiram no padrão.
- **Painel, navegador real (26/12/2026):** "Apagar essa escolha" nos dois avisos (outro modelo e nível não declarado): o aviso some, o `.env`
  fica sem a escolha apagada, e as escolhas das outras funções permanecem.
- **Testes afetados (26/12/2026, 488 de 559; não é a suíte completa):** 483 passaram, 3 falharam e 2 foram ignorados (`S167` e `S168`, pacote
  opcional ausente nesta máquina). As falhas (`S416`, `S443`, `S483`) eram testes presos à forma antiga do código. Foram atualizados, passam
  isolados e reprovam quatro mutações.
- **Nível nomeado em modelo de nuvem (26/12/2026, depois do merge):** `glm-5.3-flash:cloud`, com `high` escolhido para as demais conferências, a
  mesma escolha que o painel grava. As 28 conferências de 24/12 foram refeitas: 28 certas em 28 chamadas, todas com `think: "high"`, sem
  segunda tentativa. Saída média de 427 tokens, contra 2.457 em `max` no teste de 24/12. Num ensaio sem modelo, as conferências contra a
  evidência saíram sem o campo. A amostra continua pequena, com os mesmos casos.
- **Linux (26/12/2026):** a instalação publicada subiu com esta versão, sem nível escolhido.
- **Falta:** o uso real com a D3, no Windows e no Linux.
