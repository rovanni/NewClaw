# COMMUNICATION-EXCELLENCE — auditoria da conversa (17/12/2026)

Só leitura. Nenhum código mudou. Caso estudado: um objetivo real no Telegram da produção Linux, em 17/12/2026 das 22:36 às 23:16 (UTC-03:00). O pedido era "copiei músicas para a pasta X; como faço para adicionar à playlist Y no servidor de música?". A instalação estava no main `ad5d38c` (D1 e D2 publicadas).

Fontes: o log do pm2 do turno (5.060 linhas, sem cores) e o banco da produção, lido em modo somente leitura. O código citado é o do `origin/main` 1432860. Endereços, nomes e caminhos reais foram trocados por marcadores: `<vm>`, `<pasta>`, `<servidor-de-música>`.

---

## 1. Linha do tempo medida

| Hora | Fato do log |
|---|---|
| 22:36:00 | mensagem recebida |
| 22:36:13 | roteador por LLM: `system_operation`, confiança 0,65 (12 s) |
| 22:36:30 | juiz de suficiência: seguir (18 s). Rota: `goal_orchestrator reason=heuristic_positive` |
| 22:37:55 | plano com 6 etapas (82 s) |
| 22:38–22:48 | etapa 2, 1ª tentativa: `GROUNDING-BLOCK state=REJECTED`, 11 de 12 afirmações confirmadas, refeita |
| 22:42 | **1ª mensagem ao usuário** (aviso de progresso aos 5 min) |
| 22:42–23:11 | `memory_write` em 5 das 6 etapas (22:42, 22:56, 23:02, 23:07, 23:11) |
| 23:14:34 | juiz de conclusão: `achieved=true` |
| 23:15 | áudio (TTS em 26 s) e o texto final, de 1.544 caracteres mais o recibo |
| 23:16 | aviso de skill aprendida |
| 23:32–23:33 | SIGINT do deploy do #113, feito pelo Claude Code. O turno já tinha acabado às 23:16. |

Duração do turno: `processing_done Duration: 2381085ms`, ou seja **39,7 min**. Foram 73 chamadas de LLM, que somam 2.264 s.

## 2. Para onde foi o tempo

| Componente (`[LLM-CALL]`) | Chamadas | Tempo | Saída (tokens) |
|---|---:|---:|---:|
| juiz `saida_contra_evidencia` | 7 | **897 s** | 212.824 |
| AgentLoop (execução dos passos) | 45 | 806 s | 152.416 |
| juiz `qualidade_da_resposta` | 5 | 239 s | 51.695 |
| juiz `resultado_do_passo` | 3 | 124 s | 27.596 |
| planejador | 1 | 82 s | 18.583 |
| SkillLearner (depois da entrega) | 1 | 63 s | 16.134 |
| juiz de conclusão + suficiência | 2 | 53 s | 13.390 |
| roteador/domínio | 8 | ~60 s | — |

- **Os juízes somam 1.313 s, 56% do turno.** O agente que fez o trabalho somou 806 s (34%). Isso repete a medição de 17/11, quando os juízes deram ≈66% do LLM.
- Cada chamada do juiz contra a evidência gerou cerca de 30 mil tokens de saída, quase tudo raciocínio, a ~260 tok/s. Em média deu 128 s por chamada.
- **Só a etapa 2 custou cerca de 10 min a mais.** A 1ª tentativa foi rejeitada com 11 de 12 afirmações confirmadas. Os 3 julgamentos dela levaram 135 + 101 + 168 s. O registro `GROUNDING-TRACE phase=decision` grava só as contagens, não **qual** afirmação falhou. Por isso não dá para dizer se a rejeição foi justa (lacuna de observabilidade).
- `qualidade_da_resposta` rodou 5 vezes **dentro das etapas do objetivo** (AgentLoop.ts:1202). O usuário não lê a saída dessas etapas, só a da última.

## 3. Achados por requisito

### A1 — pergunta de "como fazer" virou execução (UX-C01/C02, P0)
**Corrigido em 18/12.** A 1ª versão deste achado culpava a regex do `GoalExtractor.quickClassify`. Isso estava errado: o `reason=heuristic_positive` do log é só o rótulo do extrator. Quem decide a rota é o roteador por LLM (GoalOrchestrator.ts:448–453, `routerRequiresGoal = requiresPlanning`); a regex só decide quando o roteador falha.
- O roteador (LLM) classificou a pergunta como `system_operation`, com confiança 0,65. O mapa determinístico das categorias manda `system_operation` sempre para o planejamento (UnifiedIntentRouter.ts:698–706).
- A lista de categorias do prompt não diz onde cai uma pergunta de "como fazer" sobre um serviço. "information" fala de perguntas, e "system_operation" fala de "checking/managing local services". O modelo escolheu a segunda, com pouca certeza.
- Se tivesse caído em `information`, o agente (AgentLoop) responderia direto, com as ferramentas à mão para conferir, sem plano de 6 etapas nem juízes por etapa.

### A2 — nada foi dito por 6 minutos (UX-C01, P0)
- A 1ª mensagem é o relato de progresso, que só sai depois de `intervaloDoRelatoMs()`, 5 min por padrão (relatoDeProgresso.ts:12). Não existe aviso de início do objetivo.
- **Observação contra o pedido:** a resposta "o .m3u importa sozinho" só foi descoberta na etapa 4. Dada logo no início, seria palpite. Mas uma frase dizendo o que o agente vai fazer daria para escrever no começo.

### A3 — recibo da memória com detalhes internos (UX-C03, P0)
- `AgentLoop.comAlteracoes` (AgentLoop.ts:1133) lista cada alteração com o **conteúdo** do nó. Neste caso foram 7 linhas, sendo 4 atualizações do **mesmo** nó. O texto trazia alias SSH, "python3 sqlite3 read-only" e horário em UTC.
- A causa de fundo é que o agente gravou um nó de "status" em 5 das 6 etapas, apesar de o plano já ter uma etapa só para registrar na memória (a etapa 6, de 262 s).

### A4 — a resposta final é a saída da última etapa, não a resposta à pergunta (UX-C05, P0)
- O texto final sai de `pickBestAvailableContent` (GoalExecutionLoop.ts ~5715). Na prática é a saída da etapa 6, "Registrar o resultado na memória e preparar a resposta final". Nenhuma etapa tem o papel de responder ao pedido original.
- Por isso a resposta à pergunta ficou no **3º bloco**, depois de números de conferência ("807 faixas", "0 referências quebradas", "direto no banco da VM").
- Parte do estilo vem de **preferências gravadas na memória da produção**:
  - "respostas bem formatadas… com emojis, tabelas ou listas"
  - "TODAS as respostas por áudio" (é por isso que todas as etapas chamaram `send_audio`)

### A5 — progresso repetitivo (UX-C04/C07, P1)
- A D2 funcionou: os 5 avisos mostram só o resumo da etapa, sem ferramenta, host nem caminho. A supressão sem avanço agiu 2 vezes.
- O que sobra:
  - Cada aviso repete, em "✔ Concluído", o "▶ Agora" do aviso anterior.
  - "Para interromper, envie /cancelar." aparece nas 5 mensagens.
  - O ritmo fixo de 5/10 min faz a sequência parecer um checklist.

### A6 — avisos de desligar e voltar (UX-C06, P1, funcionalidade a preservar)
- Os avisos estavam corretos neste caso: nenhum pedido ficou no meio.
- Erro de português em ReinicioDoProcesso.ts:234: "por o sinal SIGINT" deveria ser "pelo sinal".
- O "Voltei" não diz quanto tempo ficou fora. Também não diz "nenhum pedido ficou no meio" quando é o caso: o silêncio deixa a dúvida.
- O texto é fixo em pt-BR (débito já documentado no próprio arquivo).

### A7 — aviso de skill aprendida com jargão (P1)
- O texto vem de `p.aviso`, escrito pelo SkillLearner (aprendizadoDeSkills.ts:337): "sincronização via .m3u, disparo de scan pela API Subsonic e verificação cruzada no banco read-only".
- O aviso e o `/skill_desativar` são a transparência da ADR-036 e ficam. O que muda é a instrução de como escrever o aviso.

### Não visto neste caso
- Fila de mensagens durante o objetivo (UX-C07, decisão D3 pendente).
- Objetivos de 85 min.
- Reinício com tarefa no meio.
- Honestidade em falha (UX-C09): o objetivo deu certo.

## 4. Pontos do pedido que não se sustentam

1. **"Preservar a feat/ux-excellence"**: ela já foi mesclada no main (c378f92) e publicada em 16/12. Os números "507/510" são antigos. Não há ramo a preservar.
2. **UX-C03, "a persistência na memória deve ser silenciosa"**: contradiz a ADR-028, que é um pedido seu de 23/10 ("sempre me contar o que foi mudado"). A alternativa é um recibo curto (decisão D4).
3. **UX-C08, coerência texto/áudio**: já é a D1, publicada e confirmada no uso real em 17/12 às 14:27. Não há o que auditar.
4. **"Poderia ter respondido na hora que o .m3u importa sozinho"**: o agente só soube disso na etapa 4. Dito no início, seria palpite. A alternativa é avisar no início o que vai fazer e dar a resposta definitiva no fim.
5. **"Resposta curta"**: parte do formato longo e cheio de emoji segue preferências gravadas na sua memória. É preciso confirmar se elas ainda valem.
6. **"Não começar pelo AgentLoop"**: concordo, e os números confirmam. A maior parte da demora são os juízes (56%), não o agente.

## 5. Textos propostos (revisados com a skill ux-copy)

**Aviso de início** (novo, sai na hora em que vira objetivo):
> Vou conferir as músicas novas e a playlist Michael Jackson no servidor. Pode levar alguns minutos; te aviso do andamento.

**Aviso de progresso** (sem repetir o anterior; /cancelar só no 1º):
> ⏳ Ainda nisso (15 min). Agora: conectando ao servidor de música.

**Resposta final** (a pergunta primeiro, a conferência depois, o opcional por último):
> Pronto! A playlist Michael Jackson já tem as 305 músicas da pasta.
> Você não precisa adicionar nada à mão: o arquivo Michael Jackson.m3u da pasta fez o servidor criar a playlist sozinho. Da próxima vez, é só copiar as músicas para a pasta e esperar a atualização da biblioteca, ou me pedir para atualizar na hora.
> Achei também 9 músicas dele em outras pastas, fora da playlist. Quer que eu junte?

**Recibo da memória** (ADR-028 mantida: nomes, sem conteúdo, sem repetição):
> 📝 Memória: guardei "playlist Michael Jackson" e atualizei "servidor de música".

**Skill aprendida** (ADR-036 mantida):
> 💡 Aprendi a adicionar músicas a playlists no seu servidor de música. Para eu esquecer: /skill_desativar adicionar-musicas-playlist-navidrome

**Desligar e voltar** (ADR-050 mantida, com o estado do trabalho):
> ⏸️ Vou reiniciar agora (23:32), por pedido do sistema (SIGINT). Nenhum pedido seu está em andamento.
>
> ▶️ Voltei às 23:33, depois de 1 min fora. Nada ficou pela metade.

## 6. Decisões para a usuária

| Id | Pergunta | Opções | Recomendação |
|---|---|---|---|
| E1 | Pergunta de "como fazer" sobre um serviço | (a) a descrição das categorias do roteador diz que é `information`, a menos que a pessoa peça para fazer / (b) não mexer | **Decidido 18/12: (a).** A 1ª versão (tirar a regex) partia do achado errado |
| E2 | Aviso de início do objetivo | (a) frase escrita pelo planejador (campo no plano, como o `resumoParaOUsuario` da D2) / (b) texto fixo | (a): sem chamada nova; quem planeja sabe o que vai fazer |
| E3 | Quem escreve a resposta final | (a) a última etapa recebe a instrução "responda primeiro ao pedido original" / (b) etapa final própria | (a): reusa a etapa que já existe |
| D4 | Recibo da memória | (a) curto: nome do nó, sem conteúdo, repetições juntadas / (b) só a contagem / (c) como hoje | (a) |
| E4 | Juízes nas etapas | (a) tirar `qualidade_da_resposta` das etapas internas (−239 s neste caso) / (b) manter | (a), com medição antes e depois; o registro de qual afirmação reprovou entra em qualquer caso |
| E5 | Preferências de estilo gravadas ("emojis, tabelas", "TODAS por áudio") | (a) valem / (b) ajustar / (c) apagar | só você sabe |
| D3 | Pergunta durante o objetivo | (pendente desde 16/12) | fila durável + resposta honesta na hora |

Sem decisão necessária (correção direta): "por o" → "pelo"; "Voltei" com o tempo fora e com "nada ficou pela metade"; o trace guardar qual afirmação o juiz reprovou.

**Ordem sugerida:** etapa 1 com os textos, o recibo e a gramática (baixo risco); etapa 2 com E1, E2 e E3 (roteamento e resposta); etapa 3 com os juízes (E4), medida antes e depois.

## 7. Etapa 1 implementada (18/12/2026)

Ela decidiu fazer numa etapa só: E1, D4, E4, E2 (a), E3 (a), E5 = as duas preferências valem, e as três correções diretas. Ramo `feat/comunicacao-etapa-1`. Teste: `S533_ComunicacaoEtapa1` (cada parte reprova com o código errado, conferido por mutação).

| Id | O que mudou | Onde |
|---|---|---|
| E1 | A descrição das categorias do roteador diz que "como faço para…?" é `information` (pt, en, es), mesmo sobre serviços da própria pessoa, salvo pedido para fazer; `system_operation` é quando pedem para agir | `UnifiedIntentRouter.buildClassificationMessages` |
| E2 | O plano tem o campo `avisoDeInicio`; o loop o envia como progresso antes da 1ª ferramenta. Sem o campo, nada sai (nada é inventado). Segredo do cofre mascarado antes do corte | `relatoDeProgresso`, `GoalPlanner`, `GoalExecutionLoop` |
| E3 | A etapa do agente depois da qual o plano só tem entregas (`send_audio`/`send_document`) recebe "comece respondendo diretamente ao pedido; detalhes de como conferiu não entram". O estilo das preferências fica | `GoalExecutionLoop.etapaEscreveARespostaFinal` |
| D4 | O recibo leva só o nome do nó; linhas iguais viram uma com "(N vezes)" (nada some: nós de mesmo nome contam). A confirmação antes de apagar continua com o conteúdo | `MemoryFacade.nomeDoNo`, `memory_write`, `AgentLoop.comAlteracoes` |
| E4 | `qualidade_da_resposta` não roda no passo interno de objetivo. Roda no passo da resposta final (`goalTrace.respostaFinal`) e quando a resposta parece só prometer a ação (a guarda de promessa pendente precisa do veredito). Sem veredito, nada vai à ReflectionMemory. Checagens determinísticas e juiz de evidência iguais | `AgentLoop.pulaJuizDeQualidade`, `ObserverValidator.validateResponseCommit` |
| Reinício | "Desliguei às …: recebi o sinal SIGINT (pedido para desligar)", tempo fora, "Nenhum pedido ficou pela metade" / "Nenhum pedido está em andamento" contando os pedidos de todas as conversas (o do painel tem outro destino) | `ReinicioDoProcesso` |
| Trace | A linha `[GROUNDING-TRACE]` da decisão (bloqueio e entrega com aviso) leva `naoSustentadas`: até 5 afirmações, 200 caracteres, segredos mascarados | `AgentLoop.afirmacoesNaoSustentadasParaOLog` |

Falta: o teste com a instância real e o modelo de verdade (etapa 4 da validação progressiva), e a medição antes e depois do E4.

Achado à parte, não corrigido (muda a validação dos objetivos, decisão dela): `GoalPlanner.plan()` não repassa `successCriteria` nem `adjustedRoadmap` que o `parsePlanResponse` lê; no trace real o objetivo tinha `"criteria":[]`.

## 8. Validação real e medição antes × depois (18/12/2026)

Etapa 4 da validação progressiva. Base = `main` 1432860; depois = este ramo (8f0b12c). Instâncias isoladas (porta, banco, workspace e skills próprios, `ts-node` sem PM2), uma de cada vez. Banco e skills zerados a cada rodada. Modelo escolhido pela usuária: Qwen4-35B-A3B UD-Q4_K_XL local (llama.cpp, 1 pedido por vez), o mesmo em todos os papéis. Duas rodadas em ordem alternada (base→depois, depois→base). Serviço fictício "Sonora": um LEIA-ME diz que as playlists são arquivos `.m3u` relidos a cada 5 min; 6 faixas novas, playlist com 2. Restaurado antes de cada caso.

Casos: **C1** "Copiei músicas para a pasta …/novas. Como faço para adicionar as músicas à playlist Favoritas do Sonora?"; **C2** "Adiciona pra mim …"; **C3** contar, adicionar, criar relatório e mandar resumo por áudio; **C4** guardar e depois atualizar uma anotação na memória (para ver o recibo).

### Números (r1 / r2)

| Caso | Métrica | Base | Depois |
|---|---|---|---|
| C1 | turno (`processing_done`) | 83,7 / 49,1 s | 53,3 / 47,2 s |
| C1 | rota do roteador | `information` / `information` | `information` / `information` |
| C1 | `qualidade_da_resposta` | 1 (40,8 s) / 1 (17,4 s) | 1 (22,9 s) / 1 (12,1 s) |
| C2 | turno | 995,5 / 568,0 s | 162,2 / 408,3 s |
| C2 | 1ª mensagem ao usuário | 396 / 372 s (relato dos 5 min) | **68 / 57 s** (aviso de início) |
| C3 | turno | 436,7 / 353,3 s | 222,8 / 215,2 s |
| C3 | 1ª mensagem ao usuário | 371 / 353 s | **58 / 68 s** |
| C3 | `qualidade_da_resposta` | **3 (61,9 s) / 2 (43,5 s)** | **0 / 0** (E4 pulou 1 / 2) |
| C3 | soma das chamadas de LLM no turno | 32 (407,5 s) / 22 (322,0 s) | 27 (213,2 s) / 24 (221,0 s) |
| C3 | tamanho da resposta final | 1.068 / 1.129 caracteres | 360 / 518 caracteres |
| C4 | turno | 36,7 s | 37,4 s |

1ª mensagem: o momento em que o cliente a recebeu, em segundos desde o envio. Na base só existe o relato de progresso (5 min depois do plano) ou a resposta final. No ramo, a linha `[AVISO-DE-INICIO]` do log saiu 1–2 s antes.

**O que os números dizem.** E2 levou a 1ª mensagem dos objetivos de ~6 min para ~1 min, em 4 de 4 objetivos. E4 tirou as 5 chamadas do juiz de qualidade dos passos internos de C3 (105,4 s nas duas rodadas, em média 52,7 s por turno). Na conversa direta (C1, C4) o juiz continua rodando nas duas versões, como previsto. A diferença de tempo total de C2 e C3 **não** é só do E4. Com n = 2 e um modelo de temperatura 1,0, o plano varia muito. Na base r1 C2, por exemplo, um `exec_command` procurou a pasta no disco inteiro e bateu no limite de 300 s duas vezes.

**E1 não pôde ser medido com este modelo.** A base também mandou C1 para `information` nas 2 rodadas (confiança 0,78–0,82). O ganho do E1 depende do modelo que errou em 17/12; com o Qwen4 as duas versões acertam a rota.

**Resposta no 1º parágrafo** (critério: o 1º parágrafo traz o que foi pedido, sem "como conferi"):
- C2: base 1 de 2 (na r1 disse "Não consegui completar" com a playlist já atualizada: uma escrita foi bloqueada pela guarda de escrita destrutiva num arquivo auxiliar); ramo 2 de 2.
- C3: base 0 de 2 ("Feito. Resumo do que foi apurado:" e "Tudo pronto e verificado. Aqui está o resumo:"); ramo 2 de 2 (na r2 o 1º bloco é "Tudo pronto!" e a resposta vem na lista logo abaixo).
- C1: 0 de 4 nas duas versões. Ver o achado A abaixo.
- D4 ao vivo (C4): base "Guardou: "…" (fact) — Sonora: a playlist Favoritas fica em …" mais "Ligou "USER" a …"; ramo uma linha, "Guardou: "Sonora: playlist Favoritas e recarga a cada 5 min"".

### Achados

- **A. "Como faço…?" é respondido fazendo (as duas versões, 4 de 4).** A rota é `information`, mas o filtro da categoria `information` dá ao agente `write` e `edit`. Ele lê o LEIA-ME e edita a playlist sem que o usuário tenha pedido. O E1 não alcança isso: o roteador já acerta. Decisão dela.
- **B. Texto que acompanha a chamada da ferramenta virou a resposta final (ramo r1 C1, código anterior a esta etapa).** No 6º e último passo o modelo escreveu "…Adicionarei as 6 novas músicas à playlist Favoritas:" junto com a chamada de `edit`. `runSynthesisAndFallbackPhase` considera "bom" qualquer texto com mais de 100 caracteres (`hasGoodContent`) e pula a síntese depois da ação. O juiz de qualidade reprovou ("a mensagem final está truncada … descreve em futuro algo já concluído"), mas a entrega não é bloqueada na conversa direta. O usuário recebeu os 208 caracteres. Correção possível: o texto que veio na mesma resposta de uma chamada de ferramenta é narração de antes da ação, nunca conclusão. É um fato de forma (havia `toolCalls`), não de semântica.
- **C. Pontuação dobrada no relato de progresso (D2, corrigido neste ramo).** "Concluído desde o último aviso: …; Conferir quais músicas existem na pasta das novidades.." O resumo do planejador termina em ponto, e o relato põe outro. `rotuloDaEtapa` tira a pontuação final do resumo e mantém as reticências. Teste S531.2b: as 3 asserções novas reprovam o código antigo.
- **D. E4 na etapa final: 0 chamadas nos objetivos do ramo.** A etapa que escreve a resposta final não usou ferramenta nos 4 objetivos. O juiz de qualidade só roda depois de uma ferramenta, então não rodou. Bate com a regra de antes, mas na prática nenhum objetivo teve juiz de qualidade.

### Revisão dos textos (skill ux-writing)

- **Aviso de início:** 4 de 4 bons. Uma ou duas frases, 130–160 caracteres, sem ferramenta, caminho nem comando. Ex.: "Vou contar as músicas novas, colocar todas na sua playlist Favoritas e gravar a lista num arquivo de relatório. Depois te mando um resumo falado do resultado."
- **Relato dos 5 min:** "⏳ Ainda estou trabalhando…" e "▶ Agora:" estão claros. Além do achado C, nenhum problema.
- **Recibo "📝 O que foi alterado":** curto e pelo nome (D4 ok). A linha sai em `código` (crases), o que no Telegram vira fonte de máquina para quem é leigo. Sugestão: tirar as crases.
- **Desligar/voltar** (texto gerado pelo código do ramo): "▶️ Voltei (18/12/2026 02:07 (UTC-03:00)), depois de 7 min fora. Desliguei em 18/12/2026 02:00 (UTC-03:00): recebi o sinal SIGINT (pedido para desligar). Nenhum pedido ficou pela metade." O conteúdo está certo. Tem parênteses dentro de parênteses e a data inteira repetida, e "sinal SIGINT" vem antes da explicação. Sugestão: "▶️ Voltei às 02:07, depois de 7 min fora. Desliguei às 02:00 porque recebi um pedido para desligar (SIGINT). Nenhum pedido ficou pela metade." A hora com fuso entre parênteses vem de `horaLocalComFuso`, anterior a esta etapa.
- **Respostas finais:** nos objetivos do ramo são mais curtas (360–653 contra 910–1.172 caracteres) e começam pelo resultado. Na conversa direta (C1) continuam longas e com seções do tipo "O que eu NÃO fiz". Uma delas tinha o título estranho "O que já executa".
