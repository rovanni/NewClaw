# ADR-048 — Na voz, a fala não lê símbolos e a resposta é curta

Data: 01/12/2026. Status: **aceita** (01/12/2026). A operadora escolheu a alternativa A e decidiu D1–D4 como recomendado
(ver "Decisões da operadora"); a D4 foi revista por ela na implementação. Implementada em 01/12/2026 (ver "Implementação"),
sem commit; falta a execução real.

Relacionadas: ADR-030 (harness de voz, `newclaw-ivox/newclaw_ivox/frases.py`), ADR-031 (o núcleo não conhece o harness;
o harness não tem memória, persona nem decisão), ADR-033 (contrato do turno v2, campo `client` só informativo), ADR-044
(o texto escrito é o original e a fala sai dele), `docs/CONTRATO_DO_TURNO.md`,
`docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`, `docs/ARCHITECTURE/EVIDENCE_PROVIDER_PATTERN.md`.

## Fase 1 — Compreensão

### A queixa (operadora, 01/12/2026)

Na interface de voz, o NewClaw lê tudo em voz alta: emojis, marcação e a resposta inteira. Exemplo dela: pergunta a
previsão do tempo e espera um tempão até saber se vai chover. Os assistentes de voz que ela usa não fazem isso.

São **dois problemas diferentes**, com donos diferentes:

| | Problema | Natureza | Dono |
|---|---|---|---|
| (a) | A fala lê o que não se fala: emojis, símbolos, marcação. | Forma do texto. Determinístico. | A limpeza da fala (`frases.py` no harness; `textoParaFala` no núcleo). |
| (b) | A resposta é longa demais para ser ouvida. | Conteúdo. Semântico: o que dizer e o que deixar de fora. | O modelo, que escreve a resposta. Nunca um corte por regex no harness. |

### (a) O que a limpeza faz hoje — medido

`frases.py:34` (`limpar_marcacao`) tira Markdown (negrito, títulos, listas, tabelas, links, código). Não trata emoji. A
divisão em frases descarta só pedaço sem nenhuma letra ou número (`_tem_conteudo`, linha 75).

Medição em 01/12/2026, `preparar_para_fala` sobre uma resposta de previsão no formato que o modelo costuma escrever:

```text
entrada: "☀️ **Previsão para amanhã em Cornélio Procópio**\n\n- 🌡️ Máxima: 31°C | Mínima: 19°C\n- 🌧️ Chuva: 10% de chance\n- 💨 Vento: 12 km/h\n\nDia ensolarado, sem chuva! 😊"
saída:   '☀️ Previsão para amanhã em Cornélio Procópio'
         '🌡️ Máxima: 31°C, Mínima: 19°C'
         '🌧️ Chuva: 10% de chance'
         '💨 Vento: 12 km/h'
         'Dia ensolarado, sem chuva!'
```

Quatro emojis chegam ao sintetizador. O 😊 final só some por acaso: ficou sozinho depois do "!" e o pedaço não tinha
letra. Emoji colado a uma palavra passa sempre.

De onde vêm: a própria ferramenta `weather` devolve emojis nas descrições (`src/tools/weather.ts:36-55`, "Céu limpo ☀️",
"Chuva leve ☔"...), e o modelo os copia. No canal escrito eles ajudam; na fala, não.

O núcleo tem a mesma lacuna no outro caminho de fala: `textoParaFala` (`src/tools/send_audio.ts:67`, ADR-044) troca
links, URLs e siglas, mas não remove emoji. A nota de voz do Telegram também os recebe.

### (b) Por que a resposta é longa — o modelo não sabe que vai ser ouvido

O caminho do turno de voz:

1. A janela do ivox manda `POST /api/chat` com `{ sessionId: "voz-…", message }` (`janela/src/conversa.ts:361`). Não
   manda `client` nem nada que diga que o pedido foi falado.
2. O núcleo trata como um turno de texto do canal web. Nenhuma instrução diz ao modelo que a resposta vai ser ouvida.
3. A janela recebe a resposta escrita inteira e manda falar (`controle.py:117`), frase por frase.

Então o modelo escreve para a tela: título, lista, emojis, todos os campos da previsão. A fala lê fielmente um texto que
nunca foi escrito para o ouvido.

No Telegram a lacuna é parecida. O adapter marca a mensagem de voz (`type: 'voice'`, `TelegramAdapter.ts:519`), mas no
`MessageBus` esse tipo só vai para o log (`MessageBus.ts:402`). A regra de `agentPrompts.ts:87` ("Se o usuário te enviou um
áudio, ... use send_audio") depende de um fato que, pela busca no código, não chega ao modelo: a transcrição entra no
texto sem marca (`agentMediaHandlers.ts:146-147`). Não testei o caminho inteiro do Telegram; fica registrado como achado a
conferir, não como fato.

## Como os assistentes de voz atuais fazem (pesquisa de 01/12/2026)

Os mesmos dois problemas aparecem separados em todos eles:

**(a) Símbolos: limpeza determinística no caminho para o sintetizador.**
- **Pipecat** (o framework do ivox): `text_transforms` reescrevem o texto "on its way to a TTS service". O `VoiceFormatter`
  traz `strip_markdown`, `strip_urls`, `expand_currency`, `expand_percentages` e outros; **não há transformação de
  emoji** ([text overview](https://docs.pipecat.ai/api-reference/server/utilities/text/overview),
  [voice formatter](https://docs.pipecat.ai/api-reference/server/utilities/text/voice-formatter)). O
  `MarkdownTextFilter` está obsoleto desde a 1.14.0
  ([markdown text filter](https://docs.pipecat.ai/server/utilities/text/markdown-text-filter)).
- **LiveKit Agents**: tem `filter_emoji` e `filter_markdown` prontos no caminho de transcrição e fala
  ([test_transcription_filter.py](https://cdn.jsdelivr.net/gh/livekit/agents@main/tests/test_transcription_filter.py)).

**(b) Tamanho: instrução ao modelo, porque só ele sabe o que é essencial.**
- **OpenAI, guia de prompt para voz**: resposta direta em "1-2 short sentences"; resultado de ferramenta: resumir
  primeiro e dar só a próxima ação útil; não basta dizer "seja conciso", é preciso definir o que é conciso em cada
  situação ([voice prompting](https://developers.openai.com/api/docs/guides/voice-prompting),
  [realtime prompting guide](https://developers.openai.com/cookbook/examples/realtime_prompting_guide)).
- **LiveKit**: o exemplo oficial de instrução de voz pede só texto puro, sem markdown, listas, tabelas ou emojis, e
  respostas de uma a três frases ([prompting](https://docs.livekit.io/agents/build/prompting)). Quando a mesma sessão
  recebe voz e texto, usa **instruções por modalidade**: o framework sabe a modalidade de cada turno e escolhe a variante
  `audio` ou `text` do prompt antes de chamar o modelo
  ([modality-aware instructions](https://docs.livekit.io/agents/multimodality/instructions/)).
- **Amazon Alexa**: a resposta deve caber em uma ou duas respirações; dado longo (telefone, e-mail) vai como cartão no
  app, não falado ([be brief](https://developer.amazon.com/en-US/alexa/alexa-haus/design-principles/be-brief),
  [one-breath test](https://developer.amazon.com/blogs/alexa/post/531ffdd7-acf3-43ca-9831-9c375b08afe0/things-every-alexa-skill-should-do-pass-the-one-breath-test)).
- Outros guias de voz dizem o mesmo: [Vapi](https://docs.vapi.ai/prompting-guide) (nada de formatação que só funciona
  visualmente), [Deepgram](https://developers.deepgram.com/docs/prompting-voice-agents),
  [AudioCodes](https://techdocs.audiocodes.com/livehub/Content/AI-Agents/Prompt%20engineering.htm) (uma ou duas frases,
  sem emojis).

**Tela e fala juntas.** Os assistentes de consumo falam pouco e mostram o resto:
- **ChatGPT Voice** roda dentro do chat e mostra cartões visuais de tempo, ações e esportes enquanto fala, e links das
  notícias na tela ([GPT-Live](https://openai.com/index/introducing-gpt-live),
  [TechCrunch](https://techcrunch.com/2025/11/25/chatgpts-voice-mode-is-no-longer-a-separate-interface/)).
- **Claude, modo de voz**: mostra os pontos principais na tela enquanto fala
  ([Tom's Guide](https://www.tomsguide.com/ai/claudes-free-voice-mode-has-landed-heres-how-to-access-it),
  [suporte](https://support.claude.com/en/articles/11101966-use-voice-mode)).
- **Gemini Live**: as notas públicas falam de ritmo e velocidade, não de tamanho
  ([Gemini 3.1 Flash Live](https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-3-1-flash-live/)).
  Não achei fonte sobre como o Gemini decide o tamanho da fala.
- Agentes de código aberto já citados na ADR-044: o **OpenClaw** resume a resposta longa com um modelo barato
  (`summaryModel`) ou corta em `maxLength`; o **Hermes** reescreve a fala numa chamada escondida e deixa o texto visível
  igual.

Nenhum assistente encontrado resolve (b) cortando o texto por regra fixa. Quem corta por tamanho (`maxLength` do
OpenClaw) faz isso como último recurso, não como resposta objetiva.

## Fase 2 — Responsabilidade antes do mecanismo

### (a) Símbolos

| | |
|---|---|
| **Pergunta** | Este caractere é falável? |
| **Responsabilidade** | A limpeza da fala: `frases.py` (harness) e `textoParaFala` (núcleo). |
| **Evidência** | A propriedade Unicode do caractere (`Extended_Pictographic`, seletores de variação, ZWJ, bandeiras). |
| **Autoridade** | Forma, nunca sentido: tira o símbolo, não mexe em palavra nem número. |
| **Estado** | Nenhum. |
| **Consumidor** | O sintetizador. O texto escrito, na tela e no histórico, não muda (ADR-044). |

Cabe no que já existe e na ADR-030 ("a limpeza tira só os sinais que o sintetizador leria em voz alta"). Não precisa de
decisão de arquitetura, só da forma de detectar (D4).

### (b) Tamanho

| | |
|---|---|
| **Pergunta** | O que dizer, e quanto, para quem vai ouvir? |
| **Responsabilidade** | O modelo, que já escreve a resposta. |
| **Evidência** | O fato "este pedido foi falado e a resposta vai ser ouvida", que hoje **não chega** ao modelo. |
| **Autoridade** | O modelo decide o conteúdo. Nenhum componente determinístico corta ou resume. |
| **Estado** | Um fato do turno (a modalidade). Nenhuma memória nova. |
| **Consumidor** | A pessoa (o que ouve e o que lê na janela) e o histórico. |

A causa não é o modelo nem a fala: é a falta de um fato. O modelo escreve para a tela porque ninguém diz que é voz. Isso
segue o Evidence Provider Pattern: o núcleo entrega o fato, o modelo decide.

Motivos para NÃO fazer, e como cada um fica:

1. **ADR-031: o núcleo não pode conhecer o harness.** O fato não é "é o ivox", é "o pedido foi falado". É genérico: vale
   para a nota de voz do Telegram, para o ivox e para qualquer cliente futuro. O núcleo não precisa saber quem é o
   cliente. Ver D1.
2. **ADR-033: o campo `client` não pode decidir nada.** Por isso o fato não deve sair do `client` nem do prefixo `voz-`
   do `sessionId` (D1).
3. **ADR-044: o texto escrito é o original.** Com a alternativa A abaixo, continua: o modelo escreve uma resposta curta,
   e é ela que aparece escrita e é falada. Com a B, a ADR-044 ganha o campo de fala que ela deixou "para quando o uso
   real mostrar necessidade". A queixa de hoje é esse uso real.
4. **Resposta curta perde detalhe.** Sim, por escolha. É o que os assistentes fazem: a pessoa pede mais se quiser. Na B, o
   detalhe fica na tela.
5. **ADR-031: o harness não pode virar segundo cérebro.** Por isso a alternativa D (o harness corta) está fora.

## Fase 3 — Alternativas para (b)

| Alternativa | Como | Vantagem | Desvantagem |
|---|---|---|---|
| **A. Fato de modalidade + instrução de voz** (LiveKit, OpenAI, Alexa) | O turno chega com "foi falado". O núcleo põe no prompt o fato e a regra de voz: responder primeiro, uma ou duas frases, sem lista nem emoji, oferecer detalhe se houver. | Uma resposta só, sem chamada extra. O texto escrito continua o original (ADR-044). Vale para todo canal. | A janela mostra só a resposta curta; detalhe exige perguntar de novo. |
| **B. A + campo de fala separado** (OpenClaw `[[tts:text]]`; tela + fala do ChatGPT e do Claude) | O modelo escreve a resposta completa para a tela e uma fala curta à parte. | Tela completa e fala curta, como os assistentes de consumo. | Duas versões para manter coerentes; mais formato de saída para o modelo errar; muda o contrato do turno (a entrega ganha a fala). |
| **C. Chamada extra que resume para a fala** (OpenClaw `summaryModel`, Hermes) | Depois da resposta, outro modelo escreve a versão falada. | O modelo principal não muda. | Soma uma chamada de modelo por turno de voz (custo, tempo e cota), contra a regra de custo de `RESPONSABILIDADE_ANTES_DO_MECANISMO.md`. Atrasa o começo da fala. |
| **D. O harness fala só as primeiras N frases** | Corte por contagem no `frases.py`. | Simples. | Recusada: corte semântico por regra fixa. A primeira frase pode não ser a resposta (na previsão medida, é o título). Viola a ADR-031. |

Gate de extensão antes de criação: nenhum arquivo novo é necessário.
- (a) estende `limpar_marcacao` (`frases.py`) e `textoParaFala` (`send_audio.ts`). Duas limpezas em dois runtimes, sem
  módulo comum: a mesma duplicação aceita e registrada na ADR-044.
- (b), alternativa A: um campo opcional no `POST /api/chat` (contrato v3, aditivo), o `NormalizedMessage.type: 'voice'`
  que já existe para o Telegram, e uma seção de prompt junto da `AUDIO` de `agentPrompts.ts`. Na janela, uma linha em
  `conversa.ts:361`.

## Fase 4 — Síntese (recomendação)

1. **(a) agora, sem esperar (b):** a limpeza da fala tira emojis e símbolos pictográficos, no ivox e no núcleo. Palavras,
   números e `°`, `%` ficam.
2. **(b) alternativa A.** O fato "pedido falado" entra no turno pelo contrato (D1) e pelo `type: 'voice'` dos canais de
   mensagem. O núcleo o entrega ao modelo nos dois caminhos (conversa e objetivo) com a regra de voz. A B fica para
   depois de medir a A no uso real, como a ADR-044 fez.

Riscos e hipóteses não comprovadas:
- Não medi se os modelos que a operadora usa obedecem à regra de voz. É o ponto da validação real (Fase 5), e gasta cota
  de modelo: pedir antes.
- No passo de objetivo, a mensagem final é composta por outra chamada (`GoalExecutionLoop.ts`, ADR-044). O fato precisa
  chegar lá também, senão "qual a previsão do tempo" pode virar objetivo e voltar longo.
- Como o Kokoro lê `31°C` e `12 km/h` não foi medido. Fica fora desta ADR; se soar mal, é forma e vai para a limpeza.
- A limpeza do ivox não troca URL pelo domínio (a do núcleo troca, ADR-044 D2). Achado à parte, fora do escopo.

## Decisões pendentes da operadora

- **D1 — De onde vem o fato "o pedido foi falado"?**
  - (recomendada) Campo novo e opcional no `POST /api/chat`, por exemplo `modalidade: "fala"`, no contrato do turno v3
    (aditivo). A janela do ivox manda; o núcleo trata igual ao `type: 'voice'` do Telegram.
  - Pelo `client: "newclaw-ivox"`: recusada pela ADR-033 (nenhuma decisão depende dele) e pela ADR-031 (o núcleo passaria
    a conhecer o harness).
  - Pelo prefixo `voz-` do `sessionId`: convenção escondida, mesmo problema.
- **D2 — Como a resposta fica curta?** A (recomendada), B, C ou D, da tabela acima.
- **D3 — A regra de voz vale também para a nota de voz do Telegram?** Recomendado: sim, o mesmo fato e a mesma regra. Hoje
  o modelo não recebe o fato nem lá.
- **D4 — Como detectar emoji na limpeza do ivox?** O `re` do Python não conhece a propriedade `Extended_Pictographic`.
  - (recomendada) Pacote `regex` (`\p{Extended_Pictographic}`), conferindo a licença antes de instalar.
  - Pacote `emoji`, também com licença conferida.
  - Tabela de faixas Unicode escrita à mão: sem dependência, mas fica velha a cada versão do Unicode.

  No núcleo não há decisão: o JavaScript já entende `\p{Extended_Pictographic}` com a flag `u`.

## Decisões da operadora (01/12/2026)

- **D1 — Campo novo e opcional no `POST /api/chat`** (`modalidade: "fala"`, aditivo; a versão do contrato ficou em 2, ver o detalhe abaixo). A janela do
  ivox manda; o núcleo não passa a conhecer o harness. Recusados: o `client` e o prefixo `voz-`.
- **D2 — Alternativa A.** O modelo recebe o fato e a regra de voz e escreve uma resposta curta; ela é o texto escrito e a
  fala. B, C e D recusadas; a B pode voltar depois de medir a A no uso real.
- **D3 — A regra vale também para a nota de voz do Telegram** (`type: 'voice'`).
- **D4 — Pacote `regex`** para detectar emoji no ivox, com a licença conferida antes de instalar.
- **D4, revista (01/12/2026, na implementação):** tabela gerada, sem pacote. Motivo achado ao implementar: o
  `pyproject.toml` do ivox declara que a base (frases, configuração, protocolo) usa só a biblioteca padrão
  (`dependencies = []`), e o `regex` não estava instalado em nenhum ambiente do ivox. A tabela de faixas de
  `Extended_Pictographic` é gerada pelo Node (v24.20.0, Unicode 17.0) e fica no `frases.py` com o comando que a gera.
  A operadora escolheu esta opção.
- **D1, detalhe de versão:** o campo entrou sem subir a versão do contrato. A regra do próprio contrato
  (`CONTRATO_DO_TURNO.md`, "Versão e compatibilidade", e o comentário de `TURN_CONTRACT_VERSION`) diz que campo novo não
  muda a versão; um servidor anterior ignora o campo e responde como texto, sem quebrar nada.

## Implementação (01/12/2026)

Ramos locais, sem commit: `feat/adr-048-fala-curta` (newclaw) e `feat/adr-048-fala-sem-emoji` (newclaw-ivox).

**Como a modalidade anda:**

1. Entrada. `POST /api/chat` com `modalidade: "fala"` → `NormalizedMessage.metadata.modalidade` (`dashboard/routes/chat.ts`).
   Nota de voz de canal de mensagem → `appendTranscription` marca o mesmo fato quando o anexo é `voice`
   (`core/agentMediaHandlers.ts`); arquivo `audio` é transcrito sem marca. O valor e a leitura vivem no idioma comum
   (`MODALIDADE_FALA`, `pedidoFalado` em `channels/ChannelAdapter.ts`).
2. `MessageBus` já passava `metadata` (menos `cliente`) no `ChannelContext`; nada mudou nele.
3. Conversa. `SessionContext.buildLLMMessages` acrescenta `REGRA_DA_RESPOSTA_FALADA` (`loop/agentPrompts.ts`) ao bloco
   [ESTADO], depois da classificação, como o `quotedText`. Vale para toda chamada do `AgentLoop`, incluindo as voltas
   depois de ferramentas.
4. Objetivo. O goal grava `modalidade` (coluna nova em `GoalStore`, mesmo padrão das anteriores). Os passos herdam o
   contexto do turno. A mensagem final composta (`composeDeliverySummaryAfterFriction`) e o juiz de conclusão (entrada
   opcional `modalidade`, porque `resposta_ao_usuario` pode ser a mensagem final) recebem a regra só no pedido falado.
   `resumeFromAuth` devolve a modalidade ao contexto a partir do goal.
5. Fala. `frases.py` (ivox) e `textoParaFala` (`send_audio.ts`) tiram emoji e os sinais que só o desenham; palavra,
   número, unidade, URL e pontuação ficam. Nada é cortado por tamanho.
6. Janela do ivox. Pedido falado (`porVoz`) vai com `modalidade: 'fala'`, e a correção de um pedido falado também;
   texto digitado vai sem o campo, como antes.
7. Mensagens que esperam a vez e viram um turno só (`MessageBus.textosEmEspera`): se qualquer uma foi falada, o turno
   vai com a modalidade. A retomada do Kernel Gate usa a modalidade gravada no goal, não a da mensagem de confirmação.

**Limitações conhecidas:**

- Complemento que chega com um objetivo em andamento e é reprocessado depois (`MessageBus`, complemento órfão) volta como
  texto: o complemento é guardado só como texto, sem o metadata. Caso raro na voz.
- Turno agendado (lembrete) não tem quem fale; segue como texto.
- Perguntas de esclarecimento do objetivo e textos fixos do núcleo não passam pela regra.
- Na janela, um pedido digitado (que não corrige um falado) recebe resposta de texto, que a janela fala inteira (só sem
  emoji).

## Fase 5 — Validação planejada

Testes que **reprovam o comportamento atual** (escritos antes da correção, para provar que falham hoje):

1. **ivox, `tests/test_frases.py`:** `preparar_para_fala` sobre a previsão medida acima, mais `1️⃣`, `🇧🇷` e `👩‍💻`. Reprova
   se sair algum emoji, `U+FE0F`, `U+200D`, `U+20E3` ou indicador regional; reprova também se sumir "Máxima", "31", "10%"
   ou "Vento" (limpeza que come conteúdo). Hoje falha: a saída medida tem ☀️, 🌡️, 🌧️ e 💨.
2. **Núcleo, teste de regressão novo (`S…`):** o mesmo para `textoParaFala`. Hoje falha: a função não trata emoji.
3. **Núcleo, contrato v3 (se D1 aprovada):** um turno com `modalidade: "fala"` leva o fato de voz à chamada do modelo,
   na conversa e no objetivo (provedor falso que guarda as mensagens); sem o campo, não leva. Igual para uma mensagem
   `type: 'voice'` do Telegram. Hoje falha: o campo é ignorado e o tipo só vai para o log.
4. **Execução real, instância isolada:** pela janela do ivox, "vai chover amanhã?". Medir os caracteres falados e o
   tempo até o primeiro áudio, antes e depois. Sucesso: a primeira frase responde à pergunta e nenhum emoji é falado.
   Usa modelo de nuvem: estimar a cota e pedir à operadora antes.

Reverter: tirar a seção de prompt e o campo do contrato (aditivo, clientes antigos não percebem); a limpeza de emoji não
tem efeito fora da fala.

## Validação (01/12/2026)

- `S509` (núcleo): 34 verificações passam no código novo; no código anterior falha (modalidade ignorada pela rota e pelo
  cliente público; `appendTranscription` sem a marca) e sai com código 1. `npx tsc --noEmit` limpo. Testes afetados
  (`--afetados`): 390 de 394 passaram, 3 ignorados por dependência opcional ausente; a falha restante era o `S465` (o
  núcleo citava `newclaw-ivox` num comentário), corrigida e repassada, junto com `S504` e `S509`.
- ivox: `tests/test_frases.py` reprova o código anterior (8 falhas: emojis chegando à fala); suíte do ivox 177 testes ok.
  Janela: 99 testes ok, `tsc` limpo; o teste da modalidade reprova o `conversa.ts` anterior.
- Execução real, instância isolada (canal web, `deepseek-v4.1-flash:1017-cloud` em todos os papéis, ferramenta de clima
  real, cerca de 10 chamadas de modelo), pergunta "Vai chover amanhã em Cornélio Procópio?" (a cidade foi incluída para a
  instância nova, sem memória, não precisar perguntar onde):
  - com `modalidade: "fala"`: 9 s, 193 caracteres, duas frases, a resposta na primeira ("Sim, chuva praticamente
    certa..."), sem lista, Markdown nem emoji;
  - sem a modalidade: 20 s, 812 caracteres, com negrito, tabela de cinco dias e emojis, como antes;
  - `preparar_para_fala` do ivox sobre as duas: 191 e 709 caracteres falados, nenhum emoji.
  - Os dois turnos foram pelo caminho da conversa; o caminho do objetivo está coberto só pelo `S509`.
- Não medido: como o Kokoro pronuncia "100%" e "°C", e o Telegram de produção.
