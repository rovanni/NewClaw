# ADR-044 — Na resposta por áudio, o texto escrito é o original e a fala sai dele

Data: 29/11/2026. Status: **aceita** (29/11/2026). A operadora escolheu a alternativa A e decidiu D1–D3 como recomendado.

Relacionadas: `docs/ARCHITECTURE/FERRAMENTAS_DE_ENTREGA.md` (o `output` é o conteúdo entregue, `S201`), ADR-007 (fatos
sobre a entrega), ADR-030 (harness de voz, `newclaw-ivox/newclaw_ivox/frases.py`), `docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`.

## Fase 1 — Compreensão

### O caso real (produção VPS, 29/11/2026, 21:08 e 21:11)

O usuário pediu o link de um projeto. O NewClaw achou o endereço certo (`web_navigate` com
`https://github.com/opensetlabs/openset-llm`) e respondeu só com `send_audio`. O texto passado à ferramenta foi escrito
para a fala:

```text
O endereço é: github.com, barra, opensetlabs, barra, openset-llm. [...] O link completo em texto já te mandei na
mensagem, é só clicar nele.
```

Esse mesmo texto chegou ao Telegram como mensagem escrita. O Telegram transformou em link só o `github.com`, e o usuário
respondeu: "Passou somente http://github.com". Na segunda tentativa, o texto foi pior ("github ponto com, barra,
opensetlabs, barra, openset hyphen llm"), e o modelo de novo disse que o link clicável estava "na mensagem em texto que
acompanha este áudio". Essa mensagem separada não existe.

### O caminho no código

1. `send_audio` recebe `text`, limpa marcação (`*`, `_`, `` ` ``, `#`), troca siglas e `%`, sintetiza e envia a nota de
   voz sem legenda (`src/tools/send_audio.ts:114-127`, `TelegramAdapter.sendVoice`).
2. A ferramenta devolve o próprio `text` como `output` (`send_audio.ts:197`), como manda `FERRAMENTAS_DE_ENTREGA.md` §4.
3. Na conversa direta, `send_audio` é ferramenta terminal (`TERMINAL_DELIVERY_TOOLS`): o `output` vira a resposta do
   turno (`AgentLoop.ts:3257-3262`).
4. O `MessageBus` manda essa resposta como texto ao canal (`MessageBus.ts:697-703`).

Então um texto só faz dois papéis: o que é falado e o que é lido. A descrição da ferramenta ("Texto para converter em
áudio") não diz ao modelo que esse texto também aparece escrito. O modelo escreve para o ouvido, e quem lê perde o link.

No passo de objetivo o caminho é outro: a mensagem final é composta por uma chamada própria do modelo depois da entrega
(`GoalExecutionLoop.ts`, prompt "A entrega deste objetivo já foi CONFIRMADA"). Esta ADR não muda esse caminho; a
execução real confere se o link chega inteiro nele também.

### Como os agentes atuais resolvem (pesquisa de 29/11/2026)

- **OpenClaw** ([docs/tools/tts](https://unpkg.com/openclaw@2026.9.2/docs/tools/tts.md),
  [tts/output](https://docs.openclaw.ai/tools/tts/output)): a voz é aplicada à resposta final (`tts.auto`:
  `off | always | inbound | tagged`). No Telegram, o texto escrito vai junto da nota de voz, como legenda, e o excesso
  segue como mensagem. O que deve ser só falado fica num bloco `[[tts:text]]...[[/tts:text]]`. Se a síntese falhar, sai o
  texto. Resposta longa é resumida por um modelo barato (`summaryModel`) ou cortada em `maxLength`.
- **Hermes Agent** ([Voice & TTS](https://hermes-agent.nousresearch.com/docs/user-guide/features/tts)): tem a ferramenta
  `text_to_speech` e o modo automático `voice.auto_tts`. Quando a fala precisa de ajuste, faz uma reescrita escondida só
  para o áudio: "the visible chat reply stays unchanged". Resposta longa é dividida em frases, sem resumo.
- **O próprio NewClaw, no harness de voz** (ADR-030): `frases.py` limpa só a forma do texto para a síntese, e "o texto
  completo continua na tela e no histórico do NewClaw".

Os três seguem a mesma regra: **o texto escrito é o original, e a fala é derivada dele.** Nenhum dos dois projetos
externos documenta como a fala trata uma URL solta; essa parte é decisão nossa (D2).

## Fase 2 — Responsabilidade antes do mecanismo

| | |
|---|---|
| **Pergunta** | Que texto o usuário lê, e que texto ele ouve? |
| **Responsabilidade** | O modelo escreve a resposta, como em qualquer turno. O `send_audio` deriva dela a versão falada. |
| **Evidência** | O texto da resposta (o argumento `text`). |
| **Autoridade** | O modelo decide o conteúdo. A derivação mexe só na forma (marcação, siglas, URL), nunca no sentido. |
| **Estado** | Nenhum novo. |
| **Consumidor** | A pessoa (texto e áudio), o histórico da conversa e o próximo passo do modelo, que recebem o texto escrito. |

Mudar a forma é trabalho determinístico; decidir o que dizer continua com o modelo. A troca de URL na fala é forma (o
padrão de uma URL), não interpretação, como a limpeza de Markdown que já existe.

Motivos para NÃO fazer, e como cada um fica:

1. **A fala de uma URL soa mal.** Fica para a D2: o texto escrito leva a URL inteira, e a fala diz menos.
2. **Uma resposta pensada para ouvir é diferente de uma pensada para ler.** É o caso do bloco `[[tts:text]]` do OpenClaw
   e da reescrita do Hermes. Fica para a D1.
3. **Muda o contrato de `FERRAMENTAS_DE_ENTREGA.md`.** Muda pouco: o `output` continua sendo o conteúdo entregue
   (`S201` segue valendo); só fica dito que é o conteúdo escrito.

## Fase 3 — Alternativas

| Alternativa | Vantagem | Desvantagem |
|---|---|---|
| **A. O `text` é o texto escrito; a fala sai dele por limpeza de forma** (padrão do OpenClaw e do `frases.py`) | Um texto só, sem chamada nova de modelo. Estende a limpeza que já existe em `send_audio.ts`. | A fala não pode ser diferente do texto além da forma. |
| **B. A + campo opcional `fala`** (equivale ao `[[tts:text]]`) | O modelo pode escrever uma fala diferente quando valer a pena. | Duas versões para manter coerentes. O modelo pode voltar a escrever a fala no lugar do texto. |
| **C. Reescrita da fala por uma chamada de modelo** (padrão do Hermes) | Fala natural sem esforço do modelo principal. | Soma uma chamada de modelo por áudio (custo e tempo), contra a regra de custo de `RESPONSABILIDADE_ANTES_DO_MECANISMO.md`. |
| **D. Só mudar a descrição da ferramenta** | Mudança mínima. | Sem limpeza de URL, o sintetizador lê a URL caractere por caractere. |

Gate de extensão antes de criação: nenhum arquivo novo. A limpeza vive em `send_audio.ts` (já existe, linhas 114-127). O
`frases.py` do ivox está em outro repositório e em Python; não dá para importar. Pelo
`QUANDO_EXTRAIR_DUPLICACAO.md`, as duas limpezas representam o mesmo conhecimento (forma de texto para fala), mas não há
módulo-folha comum entre os dois runtimes; fica registrado aqui como duplicação aceita e conhecida.

## Fase 4 — Síntese (recomendação)

**Alternativa A**, com B só se o uso real mostrar necessidade:

1. A descrição do `send_audio` passa a dizer que `text` aparece escrito na conversa, igual, e deve ser escrito para
   leitura: links e números inteiros, sem soletrar.
2. A limpeza de `send_audio.ts` ganha a troca de URL na fala (forma decidida na D2). O texto escrito não muda.
3. `FERRAMENTAS_DE_ENTREGA.md` §4 diz que o conteúdo devolvido é o texto escrito, e a fala é derivada dele.

Riscos que ficam:
- Modelos podem continuar soletrando por hábito, porque a regra de `agentPrompts.ts:87` ("se o usuário te enviou um
  áudio, ... use send_audio") empurra para o áudio. Medir no uso real.
- O caminho de objetivo não muda e só é conferido na execução real.

## Decisões da operadora (29/11/2026)

- **D1 — Só limpeza (alternativa A).** A fala sai do texto escrito. Não há campo `fala`. A alternativa B fica para quando
  o uso real mostrar que faz falta.
- **D2 — No lugar de uma URL, a fala diz só o domínio** ("github.com"). O texto escrito leva a URL inteira. As
  alternativas recusadas foram falar só "o link está na mensagem" e ler a URL inteira.
- **D3 — No Telegram, o texto continua numa mensagem separada**, depois da nota de voz, como hoje. Nenhum adapter muda.
  A legenda (padrão do OpenClaw) foi recusada: o Telegram limita a legenda de mídia a 1024 caracteres.

## Fase 5 — Validação

- Baseada em caso real da produção e nos três precedentes acima, não em hipótese.
- Não soma mecanismo: estende a limpeza e a descrição que já existem.
- Reverter é desfazer a descrição e a troca de URL.
- Critério de sucesso: teste de regressão que reprova quando a URL some do `output` ou quando a URL chega crua ao
  sintetizador; e execução real no Telegram pedindo um link "por áudio", com o link clicável inteiro na mensagem escrita.

## Validação (29/11/2026)

- `S504`: 14 verificações passam no código novo; no código anterior, 8 falham. `npx tsc --noEmit` limpo; os 56 testes
  afetados passam.
- Execução real numa instância isolada (canal web, `glm-5.3:cloud`, voz pelo servidor Kokoro, 17 chamadas de modelo), com
  o pedido "me responde em áudio: me passa o link desse repositório para eu clicar". O turno foi pelo **passo de
  objetivo**. O `send_audio` recebeu o texto com `https://github.com/opensetlabs/openset-llm`, e a resposta escrita final
  chegou com a URL inteira. Aplicada ao mesmo texto, a `textoParaFala` diz só "github.com".
- Falta conferir no Telegram de produção o caminho da conversa direta (o do caso original). Ele está coberto pelo `S504`,
  que passa pela ferramenta inteira.
