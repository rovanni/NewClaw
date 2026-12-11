# ADR-052 — Medir o cache de prefixo: enviado, em cache, sem cache e cobrado

Data: 11/12/2026. Status: **aceita** (11/12/2026). Decisões da operadora; a implementação é a Etapa 1 (só observação).

Relacionadas: ADR-024 (trabalho do modelo em tokens — `[TOKENS-SOMBRA]`), ADR-038 (contexto do turno), ADR-051 (histórico
pela janela medida), `docs/analises-arquiteturais/EFICIENCIA_DE_CONTEXTO_E_CACHE_DE_PREFIXO.md` (a investigação que a
originou), `docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`.

## Problema

A operadora temeu que o histórico maior da ADR-051 multiplicasse o consumo de tokens na nuvem. A investigação mostrou que o
custo real depende do **cache de prefixo** do provedor — e o NewClaw não o media:

- o Ollama devolve `prompt_eval_cached_count` em toda resposta da API nativa (`docs.ollama.com/api/chat`); o NewClaw lia
  `prompt_eval_count` e descartava o resto;
- o llama-server devolve `timings.cache_n`; o NewClaw lia só `prompt_n` (para a velocidade de leitura);
- o contrato OpenAI (`usage.prompt_tokens_details.cached_tokens`) e o DeepSeek (`usage.prompt_cache_hit_tokens`) também
  eram descartados;
- a linha `[TOKENS-SOMBRA]` tinha uma `entrada` só, ora o prompt inteiro (Ollama), ora só o lido agora (llama-server com
  cache), ora estimada (chamada cortada).

Sem esses números, nenhuma decisão sobre o teto do histórico (ADR-051) ou sobre a ordem do contexto (ADR-053, proposta) tem
linha de base.

## Medição antes da decisão (Ollama 0.40.21, servidor isolado na porta 11500, modelo local, 11/12/2026)

Três chamadas com o mesmo prompt de sistema (~2.700 tokens) e perguntas diferentes:

| Chamada | `prompt_eval_count` | `prompt_eval_cached_count` | `prompt_eval_duration` |
|---|---:|---:|---:|
| 1ª | 2.718 | 0 | 1.374 ms |
| 2ª | 2.719 | 2.711 | 148 ms |
| 3ª | 2.719 | 2.711 | 131 ms |

- O campo vem **sempre**, inclusive com 0 (nesta versão não é omitido).
- `prompt_eval_count` é o prompt **inteiro**, com o que veio do cache.
- `prompt_eval_duration` cobre só o que foi lido agora (a documentação diz "uncached prompt tokens").

## Decisões da operadora (11/12/2026)

- **D1 — só observação.** Nenhuma mudança na estrutura do prompt, na ordem dos blocos, nos tetos ou em decisão alguma. A
  linha de base vem antes de qualquer otimização (ADR-053 e ADR-054 esperam estes números).
- **D2 — quatro números separados**, quando puderem ser determinados: enviado, em cache, sem cache, cobrado.
- **D3 — provedor e modelo identificados** em cada linha; nada do Ollama Cloud (preço, comportamento) atribuído a provedor
  personalizado.
- **D4 — cache lido não é desconto presumido.** Limitações de medição documentadas.

## Implementação (Etapa 1)

Nenhum componente novo: extensão dos campos que já existiam.

- `AttemptTelemetry` (`providerTypes.ts`): `entradaEnviadaTokens` e `entradaEmCacheTokens` — o que o **provedor** informou;
  ausentes quando não informou, nunca estimados. `promptTokens` não muda (é o que a velocidade de leitura usa).
- `OllamaProvider` (streaming nativo e a refação sem streaming): lê `prompt_eval_count` → enviado e `prompt_eval_cached_count` → em cache. Campo ausente
  fica ausente (não vira 0). A linha `[STREAM] DONE` passa a mostrar `prompt_eval_cached=`.
- `OpenAIProvider` (e quem o estende: personalizados, Groq, DeepSeek, OpenRouter): llama-server → enviado = `prompt_n +
  cache_n`, em cache = `cache_n`; senão enviado = `usage.prompt_tokens` e em cache =
  `usage.prompt_tokens_details.cached_tokens` ou `usage.prompt_cache_hit_tokens` (DeepSeek).
- `medidorDeTrabalho` → fim da linha `[TOKENS-SOMBRA]` (os campos antigos não mudam de lugar nem de sentido):

```text
provedor=<nome do provedor configurado> entrada_enviada=<n|?> entrada_em_cache=<n|?> entrada_sem_cache=<n|?>
cache_informado=<sim|nao|inconsistente> cobrado=nao_informado_por_chamada
```

  - `provedor` é o nome do provedor que atendeu (`ollama`, `openai`, `qwen4local`…), ao lado do `modelo=` que a linha já
    tinha. O mesmo `ollama` atende modelos locais e de nuvem: o nome do modelo os distingue; o NewClaw não infere "nuvem"
    pelo nome.
  - `entrada_sem_cache = enviada − em cache`, só quando os dois vieram e são coerentes. `cache_informado=sim` também exige
    os dois números: sem o prompt inteiro, o cache sozinho não dá taxa. Cache maior que o enviado →
    `cache_informado=inconsistente`, sem conta.
  - `cobrado` nunca vem por chamada (ver Limitações).

Cobertura: S515 (novo) — reprova o código anterior em 19 de 23 verificações.

## Validação real (11/12/2026)

Instância isolada do NewClaw (porta e dados próprios) contra um segundo `ollama serve` (porta 11500, mesmo Ollama 0.40.21,
modelo local `gemma4-e4b-observador`) — o Ollama de produção não foi tocado. Três mensagens pelo chat do painel, 27 chamadas
ao modelo:

| Recorte | Chamadas | Enviado | Em cache | Parte em cache |
|---|---:|---:|---:|---:|
| Todas | 26 com números (+1 sem) | 64.396 | 14.161 | 22,0% |
| `AgentLoop:loop` | 5 | 23.741 | 12.800 | 53,9% |

- Dentro do turno, a 2ª volta do agente leu 4.556 de 4.870 tokens do cache (94%).
- A 1ª volta de um turno leu 0 ou 3.536 de ~4.700: o reaproveitamento entre turnos para cedo (o que a análise previu).
- Duas chamadas quase iguais do juiz de suficiência (4.206 e 4.199 tokens) vieram com cache 0: o roteador rodou entre elas e o
  servidor local (um prompt em cache por vez) perdeu o anterior. Na nuvem, o comportamento é o que a medição passiva vai dizer.
- A chamada sem números foi uma em que o servidor encerrou o streaming sem o pedaço `done`: ficou `cache_informado=nao`, com
  `entrada` estimada — o comportamento esperado, sem número inventado.

## Limitações de medição (D4)

1. **Cobrado não é determinável por chamada.** Nenhum provedor suportado devolve o valor cobrado na resposta. No Ollama Cloud,
   a cobrança de verdade está na API de uso da conta (`docs.ollama.com/api/cloud-usage`: `input_tokens` inclui
   `cached_input_tokens`; `usage_usd`), agregada, não por chamada. Conferir o cobrado é ler essa API pela conta — fora do
   NewClaw nesta etapa.
2. **Cache lido ≠ desconto.** A tabela de preços do Ollama Cloud tem coluna "Cached input" mais barata, mas o preço depende do
   modelo e do plano (os planos antigos tinham outra regra), e o modelo local não cobra nada. Um provedor personalizado pode
   não cobrar, cobrar igual ou não informar. Nenhum preço entra no código.
3. **Ausente ≠ zero.** Campo não informado aparece como `?`. A taxa de acerto do cache só pode ser calculada sobre as
   chamadas com `cache_informado=sim`.
4. **Modelos de nuvem pelo Ollama:** a documentação não diz se o servidor da nuvem preenche `prompt_eval_cached_count`, nem o
   tempo de vida do cache, nem se o roteamento mantém o mesmo nó entre chamadas. É exatamente o que a medição passiva vai
   mostrar no uso real.
5. **Chamada sem streaming do Ollama** (`fallbackNonStreaming`, último recurso): passa a registrar enviado e em cache, lidos
   da resposta nativa. Os tempos e a velocidade desse caminho continuam como antes (estimados) — mudá-los não é observação.
6. **Chamada cortada:** o servidor não informa nada; `entrada` segue estimada pelos caracteres e os campos novos ficam `?`.
7. **Anthropic e Gemini:** os campos de cache deles (`cache_read_input_tokens`; `cachedContentTokenCount`) não são lidos
   nesta etapa. Nesses provedores, `cache_informado=nao` quer dizer "não lido", não "sem cache".
8. **Velocidade de leitura com cache (achado; corrigido em PR separado, ver a correção de 11/12/2026 na ADR-024):** no Ollama local, `prompt_eval_duration` cobre só os tokens
   não cacheados, mas a velocidade de leitura (ADR-024) divide o prompt **inteiro** por ela — com cache, a leitura medida sai
   inflada (na 2ª chamada acima: 2.719 / 0,148 s ≈ 18 mil tok/s). O llama-server já é tratado (`prompt_n`). Corrigir muda o
   prazo calculado pela ADR-024 — decisão própria, fora desta etapa observacional. No Ollama Cloud os tempos são do cliente
   (`tempos=cliente`), sem esse efeito.

## Próximos passos (dependem destes números)

- Uma semana de medição nas duas produções: taxa de cache dentro do turno e entre turnos, por modelo.
- Com os números: ADR-053 (ordem estável do contexto), ADR-054 (saídas grandes por referência) e a revisão do teto da ADR-051.
