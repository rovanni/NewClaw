# ADR-028 — Apagar memória só com confirmação; o que mudou sempre chega à dona

Data: 23/10/2026. Status: **aceita** pela operadora ("apagar e mesclar nós só com minha confirmação, e sempre me contar o
que foi mudado, mesmo se a resposta for bloqueada"). Emenda a ADR-005 (o portão de ação perigosa).

## Fase 1 — Compreensão

**O incidente** (produção Windows, conversa `conv_1792797811212`, 23/10/2026 20:32–20:41). Pedido: "Consegue verificar sua
memória se possui dados, informações inúteis?". O agente leu a memória (estatísticas, órfãos, duplicatas, nós vazios, 8
inspeções) e, **sem perguntar**, mesclou 2 pares, atualizou 2 nós, criou 2 ligações e apagou `pref_workspace`. O juiz de
qualidade aprovou; o de sustentação marcou NÃO AVALIÁVEL (10 de 11 afirmações sustentadas, uma periférica — "criados 1 segundo
apartados" — não); a resposta parcial foi recusada na revalidação, e **a resposta inteira foi trocada pelo aviso de
bloqueio**. A dona nunca soube de nenhuma das mudanças. O conteúdo apagado (backup de 11/08): "Workspace principal do NewClaw
em /newclaw/workspace" — perda pequena, `core_workspace` continua; o problema é o mecanismo.

**Por que o portão não pegou:** `ToolRegistry.requiresAuthorization()` (ADR-005) é o ponto único, mas só olha a flag
`dangerous` (as ferramentas de memória não têm) e cede a `auto_approve_exec`, ligado em DEVELOPER e GOD — as duas produções
rodam em GOD. Além disso, `memory_admin cleanup` apaga nós em lote pelo mesmo caminho livre.

**Por que as mudanças sumiram:** o aviso de bloqueio (`groundingBlockedMessage`) é texto fixo sobre as afirmações; nada no
turno registrava "o que mudou" como fato separado da prosa do modelo.

## Fase 2 — Crítica

- **GOD não deveria pular tudo?** A Diretriz diz que o sistema não tira a autonomia final de quem escolheu mais risco. Aqui
  é a própria operadora quem escolhe: `auto_approve_exec` é sobre comandos; a memória é dela, e ela pediu confirmação em
  qualquer modo. Por isso a regra não passa pelo modo.
- **Uma lista fixa de ações perigosas no portão** ("memory_write + delete") seria receita espalhada: a próxima ferramenta que
  apaga algo ficaria de fora. Só a ferramenta sabe o que uma chamada remove — e o nome do que remove.
- **Perguntar demais:** criar, atualizar e ler não perguntam (ela pediu apagar e mesclar). Chamada que a execução vai recusar
  (nó inexistente ou protegido) também não — seria pedir confirmação para nada.
- **Uma confirmação por ação:** a aprovação executa só a ação aprovada e encerra (fluxo da ADR-005); uma limpeza com três
  ações pede três vezes. `merge` aceita vários nós numa chamada, e `cleanup` mostra a lista inteira numa só.
- **A lista "o que mudou" escrita pelo modelo** poderia ser bloqueada pelo mesmo juiz. Precisa ser fato do sistema, anexado
  **depois** do juiz.

## Fase 3 — Alternativas

1. **Marcar `memory_write`/`memory_admin` como `dangerous`.** Pergunta até para criar e ler, e GOD continua pulando.
   Descartada.
2. **Regra no `AgentLoop`.** Deixaria de fora o passo de objetivo e o caminho do atalho — exatamente a divergência que a
   ADR-005 eliminou. Descartada.
3. **(escolhida) A ferramenta declara; o portão único consulta.** `ToolExecutor.confirmacaoDoDono(args)` devolve o que a
   chamada apagaria (ou `null`); `ToolRegistry.requiresAuthorization()` pergunta isso antes do modo. O que mudou volta no
   próprio resultado (`ToolResult.alteracao`), escrito no instante da mudança — depois de apagar, só a ferramenta ainda sabe o
   nome do que apagou.

Gate de extensão antes de criação: nenhum arquivo novo de código. Estende `ToolExecutor`/`ToolResult` (campos opcionais, no
padrão de `requiredArgsHint` e `deliveryFacts`), o `ToolRegistry`, o `AuthorizationManager` e o `run()` do `AgentLoop`.
`descreverNo` mora em `MemoryFacade`, ao lado de `isProtectedNode`, que as duas ferramentas já usam.

## Fase 4 — Decisão

1. **Portão** (`ToolRegistry.requiresAuthorization`): se a ferramenta diz que a chamada apaga dado do usuário, pede
   confirmação **em todos os modos**. Falha ao descrever fecha o portão (pergunta com descrição genérica). A descrição é
   mascarada como a saída da execução (ADR-019).
2. **Quem declara:** `memory_write` (`delete`; `merge`, que apaga os nós absorvidos) e `memory_admin` (`cleanup`). A seleção
   do que a limpeza remove virou `MemoryGraphRepository.nosParaLimpeza()`, usada pela confirmação **e** pela execução — o que
   ela vê é o que sai.
3. **O pedido** (`AuthorizationManager.formatRequest` e o cartão do painel, `GET /api/chat/active`): nome, tipo e o começo
   do conteúdo de cada nó; no merge, o que fica e o que sai; aviso de que só volta restaurando um backup.
4. **O que mudou:** cada ação de memória preenche `ToolResult.alteracao` (pelo nome). O `AgentLoop` guarda no estado do
   turno e o `run()` anexa "📝 O que foi alterado neste turno" a **qualquer** resposta — a normal, a bloqueada pelo juiz, o
   pedido de confirmação. A resposta da aprovação (`resumeFromWorkflow`) traz o que a ação aprovada mudou. O passo de
   objetivo não leva a lista no próprio texto (é material do objetivo): ela sai na mensagem final do objetivo. A recusa de
   turno concorrente também fica sem ela.

## Fase 5 — Validação

- Evidência real: o incidente acima (log de auditoria do Windows, 23/10 20:32–20:41).
- Estrutural: troca a pergunta do portão de "esta ferramenta é perigosa neste modo?" para também "esta chamada apaga dado
  dela?", respondida por quem sabe.
- Teste: `S448` (todos os modos, texto do pedido, aprovação e recusa, recibo, lista no `run()`, cartão do painel).
- Reversível por commit.

**Achados do code-review (23/10/2026), corrigidos:**
- **Protocolo de ação em JSON** (modelos sem chamada nativa): caía na recusa do `ProactiveRecovery`, sem transação nem
  botões. Agora pergunta ao mesmo portão e pede autorização como o caminho nativo (`AgentLoop.pedirAutorizacao`, comum
  aos dois). A recusa que sobra no `ProactiveRecovery` deixou de dizer "neste modo".
- **Objetivo:** cada attempt guarda o que mudou (`GoalAttempt.alteracoes` — do trace do sub-turno, do resultado da tool
  direta ou da ação aprovada na retomada), inclusive quando o passo falhou ou teve a resposta bloqueada; a mensagem final
  do objetivo (`buildResult`) termina com "📝 O que foi alterado neste objetivo".
- **Chamada concorrente** (recusada pelo guard de turno ativo) não troca nem limpa mais o estado do turno legítimo, e a
  recusa não leva fatos dele.
- **Markdown:** no pedido de confirmação, cada detalhe vai entre crases, como o comando do `exec_command`.
- A limpeza devolve os nós que removeu (`CleanupResult.removed`), sem refazer a seleção.

**Teste real (Strata, instância isolada, modo GOD, 24/10/2026):** apagar pediu confirmação com nome e conteúdo, e o cartão
do painel mostrou o mesmo; aprovado, só o nó saiu e a resposta trouxe o recibo; uma verificação só de leitura não teve lista
(certo); "atualize a cor e junte os slides" gravou a cor sem perguntar e, na mesclagem, pediu confirmação já listando a
atualização; recusado, nada saiu. **Defeito achado e corrigido:** a resposta da recusa dizia que nada tinha sido gravado —
quem a escreve (`resumeFromWorkflow`) roda depois do turno e não sabia da atualização. Agora a transação guarda o que o turno
já tinha mudado (`ContinuationContext.alteracoesAntes`), o modelo recebe isso como fato, e a resposta da decisão (aprovada ou
recusada) termina com o recibo. Cobertura: `S448-8`.

**Code-review do PR #17, corrigidos:** o passo do objetivo só lê o trace que começou nele (`startTime >= startMs`) — o do
passo anterior não duplica a lista; o recibo "O que foi alterado" também vai entre crases (`literalNoMarkdown`, o mesmo do
pedido de confirmação); a pergunta "há turno ativo não vencido?" mora num método só (`turnoAtivoNaoVencido`), usado pelo
guard de `runWithTools` e pelo `run()`. Cobertura: `S448-9`.

**Riscos e pendências (registrados, não resolvidos aqui):**
- **`update` sobrescreve o conteúdo** sem guardar o anterior; não pede confirmação (fora do pedido). A lista mostra o texto
  novo.
- **Texto em pt-BR:** fixo do Core, mesmo débito de idioma do relato de progresso (ADR-027).
- **Inconsistência anterior:** `memory_admin cleanup` protege `pref_*`, `memory_write delete` não — foi assim que
  `pref_workspace` saiu. Com a confirmação, quem decide é a dona; a proteção não foi unificada aqui.

## Emenda de 26/12/2026: o recibo do objetivo que não conclui diz o que rodou

**Problema.** O recibo "O que foi alterado neste objetivo" só conhece o que as ferramentas de memória e de agenda declaram. Caso
real: um objetivo foi cancelado depois de um comando já ter trocado as faixas de uma playlist num serviço externo, e o recibo citou
só a memória. Quem lê entende que nada mais mudou.

**Decisão da operadora (26/12/2026):** o recibo ganha uma segunda lista, "Também foi executado, e pode ter alterado algo", só quando
o objetivo é cancelado ou falha. Quando conclui, a resposta já conta o que foi feito e o recibo fica como era. Alternativas
recusadas: listar sempre (ruído na maioria dos objetivos) e um aviso genérico sem dizer o quê.

**Regra.** O NewClaw não sabe o efeito de um comando ou de uma chamada a um serviço, então não afirma nenhum: diz o que rodou.

- `ToolResult.execucao` segue o caminho de `ToolResult.alteracao`: a própria ferramenta escreve a linha, no momento em que roda,
  porque só ela sabe se a chamada chegou a rodar. Vai ao rastro, à tentativa (`GoalAttempt.execucoes`) e ao recibo. Vale também para
  a chamada que falhou ou foi interrompida: ela pode ter mudado algo antes de parar.
- Declaram: `exec_command` e `ssh_exec` (menos os comandos só de leitura), `api_request` (menos GET), `write`, `edit`,
  `organize_workspace`, e no `browser` o clique e o envio de campo. O critério do que é só leitura é o de `podeMudarOAmbiente`, que
  já existia (ADR-005 §9 e replano).
- Não declaram: chamada recusada, conexão que não abriu e comando que não começou.
- A linha tem até 160 caracteres, com o corte à vista. Sai sem segredos, sem o que vem depois do `?` no endereço de um serviço e sem o
  valor digitado numa página. A limpeza de segredos (`ocultarCredenciais`) passou a reconhecer formatos que só aparecem num comando ou
  num endereço: token de bot do Telegram, webhook do Slack e do Discord, e a senha de `curl -u`, `mysql -p`, `sshpass -p` e
  `redis-cli -a`. Vale também para tudo o que já usava essa limpeza.
- Quando passa de dez, saem as últimas, e a que se repetiu conta no lugar da última vez.
- Objetivo parado à espera de aprovação ou de resposta ainda não terminou: sem a segunda lista.
- Cancelar um objetivo que está parado respondia sem recibo nenhum, nem o da memória: o recibo é escrito pelo laço do objetivo, e
  parado não há laço rodando. Agora ele sai na resposta do `/cancelar` e da recusa escrita. Um pedido novo que encerra o objetivo
  parado também conta o que ele já tinha rodado, em qualquer desfecho do pedido novo (o aviso só aparecia quando dava certo).
- A ação que a pessoa aprovou pelo botão roda fora do turno, e o `/cancelar` não a interrompe. Se ela está rodando naquele momento,
  a resposta diz isso; antes dizia "Operação cancelada" ou "Nada em andamento" (achado no teste real de 26/12/2026). O aviso do pedido
  novo também não diz mais que essa ação foi cancelada.
- A ação aprovada por texto roda no turno, e o `/cancelar` a interrompe. O recibo do cancelamento sai antes de ela parar; quando ela
  para, a resposta diz o que rodou (antes: "Autorização processada.").
- A etapa do agente que para com erro passa a registrar o que já tinha feito, inclusive as alterações de memória, que se perdiam.

**Limites conhecidos.** `exec_command` com `ssh://` não separa a falha de conexão do comando que falhou lá: aparece com "terminou com
código 255". Um clique que só muda de página também aparece, porque a ferramenta não sabe o que o botão faz.

Cobertura: `S575`.
