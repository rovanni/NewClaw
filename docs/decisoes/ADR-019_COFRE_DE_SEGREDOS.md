# ADR-019 — Cofre de segredos: o valor de uma senha nunca circula em claro

> **Estado conferido em 05/11/2026 (Operação Zero Pendências):** **validada em uso real.** O cofre está em uso na produção Windows, e a varredura de 04/11/2026 mascarou com o cofre os valores antigos nas duas produções (conversas, logs e banco, com cópia de segurança). O status original fica abaixo, como histórico.

Status: aceita (14/10/2026) — implementada na Sprint 3 da campanha de 14/10; validação em ambiente real pendente (etapa 4).
Origem: pergunta da mantenedora — *"Teria como o NewClaw ser mais seguro em relação às senhas?"* — depois de uma senha de
app do Gmail, digitada no chat em 11/10/2026 para configurar o himalaya, aparecer espalhada pela instalação.

## Fase 1 — Compreensão

**Por onde o valor passou** (instância Windows, contagem por hash, sem ler o valor): log de auditoria; 7 arquivos de
`logs/avaliadores`; 1 transcrição em `data/sessions`; tabelas `reflection_annotations` (20), `agent_traces` (5),
`memory_classifications` (4), `messages` (1), `goals` (1); e os prompts enviados aos modelos de nuvem. No Linux, 4 linhas
de log.

**Causa estrutural.** Não havia nenhum ponto em que o sistema reconhecesse uma credencial: o texto do usuário entrava
inteiro em tudo. O primeiro vazamento acontecia antes até do MessageBus — o `TelegramAdapter` logava 50 caracteres do
texto. A única detecção existente era local à ADR-017 (`aprendizadoDeSkills.ts`, só para o texto das skills).

**Decisões que se aplicam.** Princípio da Preservação do Raciocínio (decisão determinística só por segurança —
precedente `isDestructive()`); Quando Extrair Duplicação (os padrões de credencial são o mesmo conhecimento em dois
usos → módulo-folha); Nunca Adivinhar (marcador desconhecido não vira valor plausível).

## Responsabilidade antes do mecanismo

PERGUNTA: "este trecho é um valor secreto que não pode circular?" · RESPONSABILIDADE: proteger a confidencialidade antes
de qualquer persistência · EVIDÊNCIA: formatos inconfundíveis (sk-…, ghp_…, JWT, chave privada) e o par rótulo + valor
com cara de senha; a senha de app (4×4 letras), ambígua em prosa, só perto de uma palavra de credencial · AUTORIDADE:
determinística, como exceção de SEGURANÇA — perguntar ao LLM "isto é uma senha?" já seria o vazamento · ESTADO: o cofre
(`SEGREDO_<NOME>` no .env, onde as chaves de API já vivem) · CONSUMIDOR: só a execução de ferramenta recebe o valor.

## Fase 2 — Crítica

| Risco | Tratamento |
|---|---|
| Falso positivo troca texto comum | Só formatos inconfundíveis ou rótulo + valor com 2+ classes de caractere; o usuário é avisado e desfaz com `/segredo_apagar` |
| Falso negativo (senha sem rótulo, só letras) | `/segredo <nome> <valor>` explícito; e a máscara pega o valor em qualquer lugar depois de guardado |
| O agente perde a capacidade de usar a senha | O marcador vai nos argumentos e a ferramenta recebe o valor só na execução |
| Injeção de instruções manda o marcador para fora | Já era possível com o valor em claro — o marcador não piora; o prompt proíbe enviar marcador a endereço não pedido; chaves de API do NewClaw nunca são resolvidas por marcador |
| Cofre não grava (.env somente leitura) | O valor sai da mensagem mesmo assim (`<SEGREDO:nao_guardado>`) e o usuário é avisado |
| Custo da máscara em cada log/chamada | Lista de valores em cache de 5 s, invalidada quando o cofre muda |

## Fase 3 — Alternativas

- **Só mascarar os logs.** Rejeitada: banco, transcrição e modelos de nuvem continuariam recebendo o valor.
- **Cofre do sistema operacional (Credential Manager / Keychain / libsecret).** Melhor isolamento, mas três
  implementações e dependências nativas para um sistema que já guarda chaves de API no .env; fica como evolução.
- **Escolhida:** detecção na entrada + cofre no .env + marcador; resolução e máscara num único embrulho no
  `ToolRegistry`; máscara de defesa no `AppLogger` e no `ProviderFactory.chatWithFallback`.

## Fase 4 — Síntese (o que mudou)

- `src/shared/segredos.ts` — único lugar dos padrões, do cofre, da máscara e da resolução.
- `MessageBus.processMessage` protege a entrada antes do primeiro log; `TelegramAdapter` loga só o tamanho.
- `ToolRegistry.comSegredos` (em `get`, `getEnabled` e `AgentLoop.registerTool`): resolve nos argumentos, mascara a saída.
- `AppLogger` e `ProviderFactory` mascaram valores do cofre e de chaves de API.
- Comandos `/segredo`, `/segredos`, `/segredo_apagar`; aviso ao usuário nas 3 línguas; seção do prompt do agente.
- `aprendizadoDeSkills.ts` importa os padrões em vez de manter cópia.

**Limitações.** O valor ainda aparece no histórico do próprio canal (o Telegram guarda a mensagem do usuário); dados
anteriores à mudança precisam de limpeza à parte (feita com backup, na mesma sprint).

## Fase 5 — Validação

Evidência real (o incidente), causa estrutural (nenhum ponto reconhecia credencial), uma fonte de verdade para os padrões,
reversível. Teste: `S395` (detecção nas 3 línguas e sem falso positivo em prosa, cofre, máscara, resolução, embrulho de
ferramenta, logger, envio a modelos, ordem no MessageBus).

## Emenda de 24/12/2026 — o que o agente digita numa página (`S564`)

**Problema.** Uma ferramenta pode declarar argumentos que talvez sejam uma senha (`argumentosSigilosos`; hoje só o `value` do
`browser`). A ADR-061 já tirava esse valor do pedido guardado, mas ele continuava em claro em outros registros: os argumentos,
os ajustes automáticos e a chave de repetição da tentativa do objetivo; o plano; o pedido de aprovação de um objetivo encerrado
sem decisão; a transcrição da sessão; o rastro do painel; o log; e a entrada dos juízes.

**Regra.** Só têm o valor quem executa a chamada, o passo ainda por fazer do plano e o pedido de aprovação à espera. Todo registro
recebe uma marca no lugar dele: `[14 caracteres não guardados · 3fa91b2c0d4e]`. O marcador do cofre (`<SEGREDO:nome>`) não é o
valor, por isso continua legível.

| Pergunta | Decisão | Por quê |
|---|---|---|
| Como distinguir dois valores do mesmo tamanho? | HMAC-SHA256 do valor, cortado em 12 dígitos | Só com o tamanho, digitar outra senha seria tratado como repetição. Um SHA comum se descobre testando senhas |
| Onde fica a chave do HMAC? | `ARGUMENTOS_SIGILOSOS_SECRET`, no `.env`, criada na primeira partida | As marcas estão no banco: chave e marcas no mesmo arquivo não protegem. Fora de `SEGREDO_*`, nenhum marcador a entrega a uma ferramenta |
| E sem `.env`? | Uma chave que vale até o processo terminar, com aviso no log | Não se cria configuração que a instalação não tem. O custo é pedir de novo uma aprovação depois de reiniciar |
| E se o modelo copiar a marca do histórico? | A chamada é recusada antes de rodar, sem pedir aprovação | Sem isso, a marca seria digitada no campo da página |
| E se o modelo digitar o nome do segredo (`senha_2`) no lugar do marcador? | A chamada é recusada do mesmo jeito, e a recusa mostra o marcador certo. Vale só para nome que o cofre gerou (`senha_N`) e que existe | Aconteceu duas vezes com modelo real: a página recebeu `senha_2` como senha. Um nome escolhido pela pessoa (`gmail`) pode ser texto de verdade |
| E o que passa a outra conversa: a skill aprendida e a memória de casos? | O que foi digitado sai do pedido e do objetivo e vira `<SEGREDO>`. O valor é achado comparando a marca com cada trecho do mesmo tamanho | Execução real: a skill citava o pedido inteiro, e noutra conversa o modelo digitou aquele valor no lugar da senha |
| E o pedido de aprovação de um objetivo que terminou? | É apagado | Ele ficava no banco por até 30 dias. Desde a ADR-005 §11 vale para o pedido de qualquer ferramenta |

Uma função só faz a troca, `semSigilosos` (`src/shared/argumentosDaChamada.ts`). Ela age onde o dado é registrado (`GoalStore`,
`computeToolInputKey`, `SessionManager.recordToolCall`, `ExecutionTrace.addStep`), e não em cada lugar que chama.

**Limites.**
- O que a pessoa escreve na conversa e o cofre não reconhece como senha continua no pedido, no histórico e, se o planejador o
  repetir, na descrição do passo. `/segredo <nome> <valor>` evita os três.
- Um pedido de aprovação feito fora de um objetivo guarda o valor até a decisão, ou até o prazo dele (ADR-005 §11).
- Quando a resposta do planejador vem malformada, o log leva o começo dela, que pode ter o valor.
- A skill e o caso perdem também o que foi digitado e não era segredo, como o termo de uma busca. Valor com menos de 4
  caracteres não é procurado: casaria com pedaços de qualquer texto.
- O planejador vê a marca, não o valor. Para digitar de novo, ele usa o pedido da pessoa, o marcador do cofre ou pergunta.
- O que já estava gravado antes desta mudança não é limpo.

## Emenda de 27/12/2026 — na dúvida, a pessoa diz se é senha (`S586`)

**Problema.** Depois de uma fala do assistente que citava uma credencial, uma resposta de uma palavra só, com maiúscula e 8 letras
ou mais, ia ao cofre como senha: "Obrigada", "Continue", "Perfeito". A conversa perdia a resposta. "Flamengo" tem o mesmo
formato e pode ser a senha pedida.

**Regra.** Uma palavra só de letras, nesse contexto, não vai ao cofre nem ao turno: o NewClaw pergunta "é uma senha?". Até a
resposta, a mensagem fica só na memória do processo, fora do log, do banco e do modelo.

| Resposta | O que acontece |
|---|---|
| sim | O valor vai ao cofre, e o turno recebe o marcador |
| não | A palavra segue como conversa |
| outra mensagem | A palavra é descartada, a pessoa é avisada, e a mensagem nova segue o caminho dela |

| Pergunta | Decisão | Por quê |
|---|---|---|
| Por que não exigir que a pessoa diga "a senha é…"? | Quem responde a "qual é a senha?" manda só a senha | Voltaria o vazamento do `S460` |
| Por que não separar "pediu a senha" de "só citou a senha"? | Pergunta nos dois casos | Uma regra de texto erraria parte das falas, e cada erro deixaria uma senha em claro. O custo é uma pergunta a mais |
| Por que não uma lista de palavras de conversa? | Não há lista completa | O que ficasse de fora continuaria virando senha |
| E com número ou símbolo? | Vai direto ao cofre, como antes | Não há dúvida |

**Limites.** Um reinício entre a pergunta e a resposta descarta a palavra. Uma senha só de letras minúsculas ("flamengo"), sem
rótulo, continua não reconhecida: é igual a qualquer palavra de conversa.
