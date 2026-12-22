# ADR-058 — Laço de tela no PC da operadora: árvore de acessibilidade primeiro, visão como reserva, conferência por fato

Data: 17/12/2026. Status: **aceita** (17/12/2026). A operadora escolheu D1 a D6 (ver "Decisões para a operadora");
D4-a, D5-a e D6-a como recomendado. A E0 foi feita em 17/12/2026 (seções "E0" e "Linha de base A", no fim); a E1
não começou.

Relacionadas: ADR-005 (gate de ação perigosa), ADR-018 e `docs/ARCHITECTURE/SOBERANIA_DA_CONFIGURACAO.md` (só o
modelo que o usuário escolheu), ADR-027 (só para por travamento), ADR-055 (motor do navegador), S501 (ferramenta
`browser`), S530 (correções do `computer_control`), `docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`,
`docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`, `docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`,
`docs/ARCHITECTURE/EVIDENCE_PROVIDER_PATTERN.md`.

## O pedido

Em 17/12/2026 a operadora pediu para fazer no NewClaw o que o projeto RayCodes_Freefall_Agent faz, para usar no PC
dela (Windows). Antes disso, outro agente (uma instância do OpenClaw) colocou a ferramenta `computer_control` direto na main
(4af798b, sem PR) e escreveu que faltava "o laço dos dois cérebros": uma decisão barata antes de cada passo e o ciclo
capturar → agir → verificar. Esta ADR desenha esse laço. O código do `computer_control` foi corrigido antes, no PR do
S530 (lock do `playwright`, texto pela entrada padrão, script conferido, códigos de saída, descrição honesta).

## Fase 1 — O que existe (medido em 17/12/2026)

### O Freefall, pelo que o repositório mostra

- Lido só o README: o repositório tem 1 commit e não mostra código-fonte. Licença declarada: MIT.
- "Two-Brain": um *Decider* pequeno faz a triagem e o gate de segurança (o README cita ~736 ms) antes de chamar um
  *Vision Planner* maior, o `qwen2.5vl:3b` local no Ollama. O modelo do Decider não é nomeado.
- Ferramentas MCP `freefall_observe` (captura de tela com `mss`/`pillow`) e `freefall_decide`.
- Começa em simulação (*dry-run*), mostrando onde clicaria. A injeção real de mouse e teclado no Windows ainda está no
  roadmap (PRs #62 e #41 do projeto de origem), e não há conferência depois da ação.

O que vale aproveitar dele é a ideia, não o código: um passo barato para decidir e só chamar o modelo caro quando
precisa, e começar mostrando o que faria antes de fazer.

### O que o NewClaw já tem

| Peça | Onde | O que faz hoje |
|---|---|---|
| `computer_control` | `src/tools/computer_control.ts` | Windows: `screenshot`, `screen_size`, `cursor_pos`, `move`, `click`, `type`, `key` por PowerShell (user32 + SendKeys). Mais `browser_*` com Playwright. Perigosa. |
| `browser` | `src/tools/browser.ts` (S501) | Navegador por `puppeteer-core` e o Chrome instalado: um contexto por conversa, downloads negados, fecha quando ocioso, mascara o que foi digitado, devolve a lista de "Elementos interativos". Perigosa. |
| Visão sob demanda | `read_document` com `prompt` → `processVision` (`agentMediaHandlers.ts`) | Manda a imagem ao perfil `vision` (`MODEL_VISION`) com uma pergunta e devolve **texto**. Já dá para fazer screenshot → `read_document(png, "onde está o botão X?")`. |
| Imagem vira texto | `ModelProfileRegistry.ts`, comentário em ~331 | Só o `processVision` manda bytes de imagem a um modelo. O modelo que raciocina recebe a descrição, nunca a imagem. |
| Gate de ação perigosa | ADR-005, `CapabilityMode.ts` | Em modo SAFE, toda chamada de ferramenta perigosa pede aprovação. DEVELOPER (`auto_approve_exec`) não pede. |
| Revisão de risco | `src/loop/RiskAnalyzer.ts` | Revisa o **plano** (modo desligado, sombra ou aplicar), não cada passo. `isDestructive()` barra padrões catastróficos de comando. |
| Modelo leve | categoria `light` (`MODEL_LIGHT`) | Existe no roteador de modelos. Usado por componentes que pedem modelo barato. |

Duas coisas pesam:

1. **Os `browser_*` do `computer_control` duplicam a ferramenta `browser`** com um segundo motor (Playwright, que
   baixa o próprio Chromium) e sem as proteções do S501 (contexto por conversa, downloads negados, fechamento por
   ociosidade, máscara do digitado). Isso fere a ARCH-REUSE-001.
2. **O custo do laço hoje.** Cada clique é uma volta do AgentLoop, com o contexto inteiro. Medições anteriores: o
   AgentLoop é 54% dos tokens, 88% deles de entrada (17/11), e 43,5% da entrada cresce dentro do próprio turno (07/12).
   Um laço de tela com 30 ações repete esse contexto 30 vezes. É isso que o "dois cérebros" ataca.

### O PC (Júpiter), medido

- 3 monitores. A tela principal tem 3440x1440 no adaptador, com escala de 125% (`AppliedDPI=120`).
- Um PowerShell sem DPI-awareness, como o que o `computer_control` abre, enxerga a tela principal como **2752x1152**
  (3440/1,25 × 1440/1,25). O screenshot e o clique da ferramenta trabalham nesse espaço lógico, e só na tela
  principal. **Não foi medido** se o screenshot sai cortado ou reduzido, nem se o clique cai no ponto certo. Isso
  fica para a etapa E0.
- A árvore de acessibilidade do Windows (UI Automation) respondeu: 15 janelas de topo e 1602 elementos em 1,9 s. Para
  o Explorer, 270 e 476 elementos com nome. Para janelas Chrome/Electron, só 15 a 85. Para uma janela CEF, 0.
- Ollama local: `gemma4-e4b-observador` (só texto, recusa imagem) e modelos de nuvem (`gemma4:cloud`,
  `glm-5.3-flash:cloud`, entre outros). O `qwen2.5vl:3b` **não está instalado**: há um download parcial de 3052 MB
  parado desde 08:00. Quem o escolheu foi o outro agente, não a operadora. A licença dele é a *Qwen Research License*
  (pesquisa, sem uso comercial). O `Qwen2.5-VL-7B` é Apache 2.0.

### O que se faz hoje fora daqui (pesquisa de 17/12/2026)

- O desenho comum na pesquisa separa um **planejador**, que decide a próxima ação, de um **localizador**
  (*grounding*), que acha o alvo na tela. Exemplos: Agent S2 (arXiv 2504.00906), GTA1, CODA.
- Prever coordenadas direto da imagem é um ponto fraco conhecido dos modelos de visão (GUI-Actor, arXiv 2506.03143).
- No Windows, a referência da Microsoft (UFO², arXiv 2504.14603) usa a árvore de UI Automation primeiro e o screenshot
  como reserva para os apps que expõem pouco (Electron, jogos, janelas elevadas).

## Fase 2 — Questionário (Responsabilidade antes do Mecanismo)

```text
PERGUNTA:     Qual é a próxima ação na tela, e ela teve o efeito esperado?
RESPONSÁVEL:  A próxima ação é do modelo que planeja (o AgentLoop, como em qualquer ferramenta). O efeito é um fato do
              sistema: o que mudou na janela em foco, na árvore de controles, no título, no valor do campo.
EVIDÊNCIA:    A lista de controles da janela (nome, tipo, retângulo, se é campo de senha), lida pela UI Automation.
              Quando a lista não serve, o texto que o modelo de visão devolve sobre um screenshot.
AUTORIDADE:   O planejador decide o que fazer. A ferramenta não decide estratégia: ela age e relata o que observou
              (Evidence Provider). A única decisão que ela toma sozinha é de segurança (ver D3).
ESTADO:       A ação feita e o "antes → depois" observado (janela em foco, controle alvo, valor), devolvidos no output.
CONSUMIDOR:   O AgentLoop, que lê o relato e decide o passo seguinte. O GoalExecutionLoop o vê como resultado de
              ferramenta, como qualquer outro.
MECANISMO:    Determinismo valida (o controle existe? o foco mudou? o campo tem o valor?). O LLM interpreta (o que
              fazer a seguir, e "isto era o esperado?"). Nenhum regex lê a tela.
```

### Riscos (motivos para não fazer)

- **Um "decide()" barato antes de cada passo pode virar um segundo planejador.** Se ele decide se segue, para ou muda
  de rumo, decide pelo Planner, e isso fere a Preservação do Raciocínio. Ele só é aceitável como gate de segurança, ou
  como o próprio planejador num sub-laço (alternativa B). Somar um avaliador ao planejador fere a regra de custo
  (substituir, nunca somar).
- **Coordenadas são frágeis.** Escala de 125%, 3 monitores, janelas que se movem. Um clique em coordenada errada é o
  tipo de erro que apaga arquivo.
- **Conteúdo da tela é dado não confiável.** Uma página ou e-mail na tela pode trazer instruções. O relato da
  ferramenta precisa marcar isso, como o `browser` já faz.
- **Privacidade.** Com o `MODEL_VISION` de nuvem, cada screenshot da tela inteira sai do PC: e-mails, banco, senhas
  abertas.
- **Aprovação por clique é inviável.** Em SAFE, um laço de 30 ações pede 30 aprovações. Aprovar o objetivo inteiro
  enfraquece o SAFE.
- **SendKeys e o Windows.** Uma janela elevada (rodando como Administrador) não recebe input de um processo comum
  (UIPI). O layout de teclado e o foco mudam o que sai digitado.
- **ADR-027.** O `computer_control` tem prazos fixos (20 s no PowerShell, 15 s no Playwright). A ADR-027 manda parar
  por silêncio, não por relógio. Para ações de milissegundos isso pesa pouco, mas o desenho novo não deve somar
  prazos.

## Fase 3 — Alternativas

- **A — Nada novo.** O AgentLoop chama `computer_control` e `read_document` passo a passo. Funciona hoje, mas paga o
  contexto inteiro a cada clique e depende de coordenadas. Serve de **linha de base** para medir as outras.
- **B — Sub-laço dentro da ferramenta (o "Freefall").** Uma ação de alto nível, por exemplo
  `computer_control action=tarefa objetivo="..."`, roda capturar → localizar → agir → conferir com um modelo barato e
  devolve ao AgentLoop só o resultado. Corta o custo, mas cria um agente dentro de uma ferramenta: um segundo
  planejador, com o próprio gate e a própria memória do que fez. É um conceito novo, que só se justifica por custo
  **medido**.
- **C — Árvore de acessibilidade primeiro, estendendo o `computer_control`.** Ações novas: `ui_tree`, que lista os
  controles da janela em foco (nome, tipo, retângulo, `IsPassword`) como o `browser` já lista os "Elementos
  interativos", e `click_control`/`set_value`, que agem por controle e não por coordenada. Toda ação devolve o "antes →
  depois" observado. O screenshot com o modelo de visão fica como reserva para janelas sem árvore. Elimina a classe de
  erros de coordenada e escala onde há árvore, reaproveita o padrão do `browser` e o `read_document`, e não cria
  arquivo novo.
- **D — Usar um agente externo (UFO², Freefall) como servidor MCP.** O Freefall não tem input real. O UFO² é Python,
  grande e com framework próprio. Os dois ficariam fora do gate da ADR-005 e da memória do NewClaw.

## Fase 4 — Proposta: C, medida contra A; B só se a medida pedir

Etapas, cada uma com critério de saída medido:

- **E0 — Medir antes de construir.**
  - Escala: o screenshot do `computer_control` sai cortado ou reduzido? O clique cai no ponto pedido? Testar com o
    processo DPI-aware (`SetProcessDpiAwarenessContext`) e sem.
  - Árvore: nos apps das tarefas de D1, quantos controles a UIA expõe com nome?
  - Linha de base A: numa tarefa de D1, quantos tokens custa cada ação e quantas dão certo.
- **E1 — Árvore e conferência.** `ui_tree`, `click_control` e `set_value` no `computer_control`. O relato
  "antes → depois" em toda ação. `type` recusa campo com `IsPassword` (a senha vai pelo cofre da ADR-019, não pelo
  modelo). Saem os `browser_*` e o `playwright` (D4).
- **E2 — Visão como reserva.** Janela sem árvore: screenshot → `read_document` com a pergunta de localização, pelo
  modelo que a operadora escolher (D2). Prévia antes do clique real, como no Freefall (D3).
- **E3 — Sub-laço (B), só se E1/E2 medirem custo alto.** Nesse caso, ADR própria.

Critérios de sucesso: nas tarefas de D1, a taxa de tarefas concluídas, os tokens por ação contra a linha de base A e
**zero ações fora das janelas permitidas**.

Riscos que ficam: apps sem árvore dependem da visão. Janelas elevadas não recebem input. A qualidade da localização
pelo modelo de visão não foi medida.

## Fase 5 — Validação planejada

- A proposta se baseia em fatos medidos aqui (escala, árvore, modelos), mas o efeito da escala no clique e o custo
  por ação ainda são hipótese: E0 mede os dois antes de qualquer código.
- Resolve a causa (agir por coordenada adivinhada) onde há árvore, não só o sintoma.
- Reduz a complexidade: tira um segundo motor de navegador e não cria ferramenta nova.
- É incremental (E0 a E3) e reversível: cada etapa é uma ação nova da mesma ferramenta.
- Testes: um S-número por etapa, com a UIA real no job Windows do CI e o relato "antes → depois" conferido contra uma
  janela de teste. Etapa 4: instância isolada no Júpiter, numa tarefa real de D1.

## Decisões para a operadora

- **D1 — Quais tarefas no PC. Escolhida em 17/12/2026.** Escopo inicial: ler a interface (janelas, aplicativos,
  campos, botões), navegar entre aplicativos e menus, interagir com controles, digitar, pesquisar no navegador e
  manipular arquivos de forma básica. Ficam para depois: documentos (P1), configurações do Windows e automações
  compostas (P2). O objetivo declarado pela operadora: o NewClaw entende o estado da interface, age e confere se o
  resultado aconteceu, não só reproduz movimentos de mouse. E nenhuma ação sensível sem autorização, mesmo quando o
  agente acha que sabe o que está fazendo.

  Três ressalvas registradas junto com a escolha:
  - **Navegador e arquivos já têm ferramenta.** Pesquisar e preencher formulário na web é da ferramenta `browser`
    (S501). Copiar, mover e organizar arquivos é das ferramentas de arquivo (`write`, `edit`, `organize_workspace`,
    `exec_command`). Pela tela, essas tarefas entram só como **medida** da UI Automation (o Explorer expõe 270 a 476
    elementos), não como o caminho de produção.
  - **"Reversível" não é propriedade do clique.** Um Enter num chat envia a mensagem. A ferramenta não sabe sozinha
    que um botão "exclui" ou "envia": o nome do controle é texto, e ler texto para decidir risco é interpretação
    semântica (LLM), não regra. Como a operadora não quer confiar no julgamento do agente, a fronteira determinística
    é a lista de aplicativos e janelas autorizados (D3): dentro dela, ações de leitura, navegação e digitação; fora
    dela, ou em campo de senha, para e pergunta.
  - **D1 precisa de tarefas concretas para a E0 medir.** Bateria proposta, numa pasta de teste vazia:
    1. listar as janelas abertas e dizer qual está em foco;
    2. trazer para a frente uma janela pelo nome;
    3. abrir o Bloco de Notas, digitar um texto com acentos e salvar na pasta de teste;
    4. no Explorer, navegar até a pasta de teste e abrir o arquivo salvo;
    5. num aplicativo com menu, abrir Arquivo → Salvar como e cancelar;
    6. no Chrome já aberto, pesquisar um termo pela barra de endereço (mede a árvore de um app Chromium, que expõe
       pouco).

  Os três níveis de autorização propostos pela operadora (leitura; execução reversível em tarefas autorizadas;
  execução sensível só com aprovação explícita: excluir arquivos, enviar mensagens, instalar programas, alterar
  configurações, operações financeiras) entram como entrada da D3.
- **D2 — Qual modelo de visão para a reserva (E2). Escolhida em 17/12/2026:** o Qwen4-35B-A3B (UD-Q4_K_XL) servido
  pelo Strata da operadora, local. Ela o prefere por ser rápido (o painel do Strata indica ~61 tokens/s). Fatos
  conferidos sem ligar o modelo:
  - o preset `strata-qwen4-35b-a3b-ud-q4_k_xl.json` passa `--vision`, e o log do motor registra a torre de visão
    carregada a cada partida (`qwen3vl_merger`, 27 camadas, na CPU, ~2 s); há um `mmproj-F16.gguf` junto do modelo;
  - o NewClaw já manda imagem a servidores compatíveis com OpenAI (`OpenAIProvider.ts`, partes `image_url` em base64),
    o caminho que o `processVision` usaria com o perfil `vision` apontado para o Strata.

  - licença: o cabeçalho do GGUF declara `general.license = apache-2.0` (`general.name = Qwen4-35B-A3B`).

  Medido depois, na E0 (seção "E0 — medido em 17/12/2026"): se ele localiza controles numa captura de tela
  (qualidade e tempo por imagem). O mesmo servidor atende a VPS pela rede, então o laço de tela e a produção disputam o modelo (um de cada
  vez); a E0 mede isso também. Ligar o Strata para o teste depende de aviso a ela. As opções originais ficam abaixo
  como registro:
  - **D2-a:** um local Apache 2.0, como o `qwen2.5vl:7b` (~6 GB; cabe na GPU, a medir). A tela não sai do PC.
  - **D2-b:** o `qwen2.5vl:3b`, mais leve, mas com licença só para pesquisa.
  - **D2-c:** um de nuvem já instalado (`gemma4:cloud`). Gasta cota e a tela sai do PC (ver D5).
- **D3 — Como aprovar. Escolhida em 17/12/2026:** aprovação por objetivo, valendo só para o Bloco de Notas, o
  Explorer e o Chrome. Qualquer ação fora desses aplicativos, ou em campo de senha (`IsPassword` da UI Automation),
  para e pede aprovação. A fronteira é determinística (o processo e a janela em foco, lidos pela UI Automation), não
  um julgamento do agente sobre o que o botão faz. A prévia antes do primeiro clique real, que constava da D3-a, não
  foi perguntada e fica em aberto. As opções originais ficam abaixo como registro.
  - **D3-a (recomendada):** aprovação por objetivo, valendo só para as janelas ou apps que a operadora nomear. Ação
    fora delas, ou digitação em campo de senha, para e pergunta. Antes do primeiro clique real, uma prévia do que vai
    fazer.
  - **D3-b:** aprovação por ação, como hoje (seguro, mas cansativo).
  - **D3-c:** só prévia, sem execução (como o Freefall hoje).
- **D4 — Os `browser_*` e o Playwright. Escolhida: D4-a.** **D4-a (recomendada):** sair do `computer_control`. Navegador é com a
  ferramenta `browser` (S501, ADR-055). **D4-b:** manter os dois.
- **D5 — Screenshot para a nuvem. Escolhida: D5-a.** **D5-a (recomendada):** nunca. A visão de tela só por modelo local. **D5-b:**
  permitido, com aviso no resultado.
- **D6 — Onde a ferramenta aparece. Escolhida: D6-a.** **D6-a (recomendada):** só nas instalações em Windows com sessão gráfica, para
  não ocupar o contexto de todo turno na VPS. **D6-b:** em todas, como hoje.

## A ferramenta saiu do main (17/12/2026)

Em outra conversa, a operadora decidiu tirar o `computer_control` do main antes de publicar a D1 (#108): o PR #109
reverte o `4af798b` inteiro. O PR #107, que corrigia a ferramenta no lugar (lock, S530, S235), foi fechado sem merge.
O trabalho dele fica no commit `94acd50` do ramo `fix/main-lock-computer-control`, mantido para que o commit continue
alcançável. Esse commit é o ponto de partida da E1, que reintroduz a ferramenta por PR já com as decisões desta ADR:

- sem `browser_*` e sem `playwright` (D4-a): some também a dependência que quebrou o lock;
- registrada só em Windows com sessão gráfica (D6-a);
- com as correções do S530 (texto pela entrada padrão, script conferido, códigos de saída, tecla sozinha, quebra de
  linha recusada) e o rótulo do S235;
- com a fronteira da D3 (aplicativos permitidos, campo de senha) e as ações `ui_tree`, `click_control` e `set_value`.

Antes da E1, a E0 mede (escala, árvore, Qwen4 com imagem real, linha de base).

## E0 — medido em 17/12/2026 no Júpiter

Scripts de medição fora do repositório (PowerShell 5.1, o mesmo que o `computer_control` abre). Os alvos foram uma
janela de teste própria, uma pasta de teste vazia e o Bloco de Notas, o Explorer e o Chrome. Só a janela de teste
recebeu cliques.

### Escala e clique

Janela-alvo DPI-aware em posição física conhecida (400,300, 900x500) e um marcador no canto inferior direito físico da
tela principal (3440x1440, 125%).

| Processo | `PrimaryScreen.Bounds` | Screenshot (`CopyFromScreen`) | Clique (`SetCursorPos` + `mouse_event`) |
|---|---|---|---|
| Sem DPI-awareness (como o `computer_control` hoje) | 2752x1152 | 2752x1152, **cortado**: os pixels físicos do canto superior esquerdo, sem redução (o alvo aparece em 400..1299; o marcador do canto não aparece) | em coordenada **lógica**: pedido 560,320 caiu em 700,400; pedido 700,400 caiu em 875,500 |
| Per-monitor DPI-aware (`SetProcessDpiAwarenessContext(-4)`) | 3440x1440 | 3440x1440, inteiro | em pixel físico: pedido 700,400 caiu em 700,400; pedido 1100,700 caiu em 1100,700 |

Consequências medidas:
- Sem DPI-awareness, o screenshot e o clique usam espaços diferentes. Quem lê a posição na imagem e clica nela erra
  em 25%. E 20% da direita e de baixo da tela principal nunca aparecem na imagem.
- Com DPI-awareness, a imagem e o clique coincidem pixel a pixel.
- No processo sem DPI-awareness, as outras duas telas aparecem com o tamanho físico (1920x1080 em 3440,189 e em
  -1920,243), enquanto a principal aparece reduzida. As coordenadas sem DPI-awareness não formam um espaço único.

**Para a E1:** o script PowerShell do `computer_control` declara per-monitor DPI-awareness antes de qualquer
captura ou clique.

### Árvore (UI Automation) nas tarefas da D1

| Tarefa | Medido |
|---|---|
| 1. Janelas e foco | 23 janelas de topo em 166 ms; o elemento em foco e o processo dele são lidos direto. |
| 2. Trazer janela para a frente | `SetForegroundWindow` pelo `NativeWindowHandle` da UIA devolveu verdadeiro. `SetFocus` da UIA na janela do Bloco de Notas falhou ("não pode receber o foco"). |
| 3. Bloco de Notas (11.2609) | 69 elementos, 57 com nome, 96 ms. O texto do documento ("Editor de texto", `ValuePattern`) foi escrito por `SetValue` com acentos e relido igual. Arquivo → Salvar pelo `ExpandCollapse` + `Invoke` do menu gravou o arquivo igual ao texto (37 bytes, UTF-8). Nenhuma tecla foi enviada. |
| 4. Explorer na pasta de teste | 99 elementos, 75 com nome, 262 ms. O item `e0-teste.txt` foi achado pelo nome, com retângulo e `InvokePattern`. A janela foi fechada por `WindowPattern.Close`. |
| 5. Arquivo → Salvar como → cancelar | O diálogo comum expõe 182 elementos (167 com nome, campo "Nome do arquivo" presente), mas **não expõe os botões Salvar e Cancelar** na árvore. Ele foi fechado por `WindowPattern.Close`. |
| 6. Chrome (só leitura) | 883 elementos, 696 com nome, 612 ms; a barra de endereço ("Barra de endereço e de pesquisa") tem `ValuePattern`. Na medição anterior, as janelas Chrome/Electron expunham de 15 a 85 elementos. A causa da diferença não foi medida. |

Nenhum campo com `IsPassword` apareceu nessas janelas.

**Um erro da própria medição, registrado para a E1.** Para achar o Cancelar, procurei o `AutomationId` "2" (o
IDCANCEL dos diálogos clássicos). O primeiro elemento com esse id era um **item da lista de pastas** do diálogo, e
invocá-lo apenas abriu a pasta. Nada foi gravado, movido ou apagado, e a pasta ficou com as datas de antes. Para a E1:
`click_control` só age em um controle identificado por tipo **e** nome, dentro da janela permitida, e nunca só por
`AutomationId`.

### Qwen4-35B-A3B com imagem real (D2)

O servidor do Strata em 127.0.0.1:8080 anuncia `input_modalities: ["text","image"]` e ficou pronto em 112 s. A
chamada usou o mesmo formato do `OpenAIProvider` (`image_url` com PNG em base64), com o raciocínio ligado, como no
preset. A verdade foram os retângulos da UIA na mesma captura. As capturas foram da janela do Bloco de Notas
(1917x1032) e da tela onde ela estava (1920x1080). Os alvos foram três itens de menu (cerca de 55 a 70 px de largura)
e a área de texto (cerca de 1900x920 px).

| Execução | Tempo | Entrada / saída (tokens) | Menus dentro do retângulo | Área de texto |
|---|---|---|---|---|
| janela, pedindo pixels | 10,0 s | 430 / 280 | 0/3 | sim |
| janela, pedindo 0–1000 | 8,3 s | 456 / 461 | 1/3 | sim |
| janela, pedindo 0–1000 (repetição) | 6,2 s | 456 / 560 | 2/3 | sim |
| tela, pedindo pixels | 20,4 s | 430 / 1409 | 1/3 | sim |
| tela, pedindo 0–1000 | 8,1 s | 456 / 607 | 0/3 | sim |

Medido: **4 de 15** itens pequenos e **5 de 5** áreas grandes. Entre duas execuções idênticas, o resultado mudou (de
1/3 para 2/3). As coordenadas pedidas em pixels vieram em outra escala: os menus saíram entre 15 e 80 em x, numa imagem
de 1917 px. Erro típico nos menus: de 7 a 120 px. A entrada ficou em 430 a 456 tokens por imagem nos dois tamanhos.

Conclusão para a E2: o Qwen4 serve para achar regiões grandes (qual janela, qual painel), não para clicar num controle
pequeno pela coordenada. Isso reforça a C: onde há árvore, o alvo vem da UIA; a visão fica para regiões grandes e
janelas sem árvore. Não medido: imagem recortada perto do alvo (zoom em dois passos), raciocínio desligado.

**Disputa com a produção:** o teste subiu só o servidor (8080, 127.0.0.1), sem o proxy de rede 8090 que a VPS usa.
Durante a E0, nenhum processo escutava a 8090, então a VPS não tinha o modelo local de qualquer forma. A disputa entre
o laço de tela e a VPS (um pedido de cada vez) não foi medida.

### Linha de base A (medida em 17/12/2026, uma execução)

A operadora escolheu o Qwen4 do Strata como modelo de todos os perfis. Rodei uma instância isolada (porta 3197, banco,
workspace e skills próprios, modo SAFE) no commit `94acd50`, o último em que a ferramenta estava registrada. A tarefa 3
da D1 foi pedida pelo painel: abrir o Bloco de Notas pela tela, digitar um texto com acentos, salvar num arquivo da
pasta de teste e conferir. Cada ação perigosa parou para aprovação. Antes de aprovar, eu lia os argumentos no banco e
conferia a janela em primeiro plano.

**Caminho.** O pedido virou objetivo (`route=goal`). O GoalPlanner montou 6 passos fixos de uma vez: screenshot →
`exec_command` (criar o arquivo e abrir o Bloco de Notas com ele) → screenshot → `type` → `key ctrl+s` →
`exec_command` (conferir).

**Tokens.** Foram 4 chamadas ao modelo, todas antes da primeira ação:

| Chamada | Entrada | Saída (raciocínio) | Tempo |
|---|---|---|---|
| GoalExtractor | 1677 | 289 (≈89) | 8,7 s |
| UnifiedIntentRouter | 868 | 338 (≈310) | 9,1 s |
| Suficiência do pedido | 5025 | 245 (≈102) | 10,3 s |
| GoalPlanner (plano) | 7431 | 3257 (≈1872) | 69,6 s |
| **Total** | **15 001** | **4129** | **97,8 s** |

Entre os passos, **nenhuma** chamada. O custo por ação, depois do plano, foi zero. Os passos executam com argumentos
decididos antes de a tela ser vista.

**Resultado: falhou, e a falha é de laço aberto, não de custo.**
- Passos 1 e 3: o `screenshot` salvou a imagem e devolveu só o caminho. Ninguém a leu: nenhuma chamada a
  `read_document` nem ao modelo de visão.
- Passo 2: o comando foi `if not exist "<pasta>" mkdir "<pasta>" && type nul > "<arquivo>" && start "" notepad
  "<arquivo>"`. Como a pasta já existia, o `cmd` trata a cadeia `&&` inteira como corpo do `if` e não roda nada, com
  saída 0 (reproduzido à parte). O `exec_command` relatou o código certo, mas o passo foi tomado por bem-sucedido, e o
  arquivo e a guia do Bloco de Notas nunca existiram.
- Passo 4: o `type` foi pedido com a janela "Strata - Painel de Controle" (Windows Terminal) em primeiro plano. Eu
  recusei, e o objetivo foi encerrado sem digitar nada. Em modo DEVELOPER, o texto e o Ctrl+S iriam para o terminal.

**Para a E1/E2:**
- A alternativa A não paga o contexto por clique no caminho de objetivo. Ela não confere nada, e o problema que a
  medida mostra é esse, não o custo. A hipótese "30 ações × contexto inteiro" da Fase 1 vale para o AgentLoop direto, não
  para este caminho.
- Toda ação de tela precisa devolver o "antes → depois" que a própria ferramenta observa: janela em foco, processo,
  valor do campo. E precisa recusar sozinha a ação quando a janela em foco está fora da D3. Isso é a fronteira
  determinística da D3, e ela teria barrado o passo 4 sem a minha leitura.
- O screenshot sozinho não é evidência para o planejador: um caminho de imagem não diz nada a quem não a lê.

Limite: foi uma execução só, de uma tarefa. Não medi o AgentLoop direto (sem objetivo) nem o modo DEVELOPER.

### Linha de base A com o Qwen3.8-Flash-Next (17/12/2026, uma execução)

Pedido da operadora: a mesma tarefa, o mesmo commit, o mesmo estado inicial (pasta de teste existente e vazia) e o
mesmo protocolo de aprovação, agora com o `qwen3.8-flash-next-unsloth-ud-iq2_xs` do Strata em todos os perfis. O
preset dele também passa `--vision`.

A primeira tentativa não chegou ao modelo. O servidor do Strata parou entre 13:22:38 (última linha do log, já
carregado) e 13:23:51, sem erro no log. A janela dele estava aberta como aba do Windows Terminal, e o Windows Terminal
inteiro tinha fechado: a operadora fechou as abas dele, sem saber que o servidor estava numa delas. As chamadas devolveram `fetch failed` em 3 ms, e o turno terminou
em erro. Religado numa janela própria (`conhost`), o pedido foi refeito.

**Plano:** 6 passos fixos de novo. `exec_command` em PowerShell (cria a pasta se faltar, recria o arquivo vazio e
abre o Bloco de Notas com ele) → screenshot → `type` → `key ctrl+s` → `key enter` ("confirmar qualquer diálogo que
possa aparecer") → `exec_command` (lê o arquivo).

| Chamada | Qwen4: entrada / saída | Qwen3.8: entrada / saída (raciocínio) | Qwen3.8: tempo |
|---|---|---|---|
| GoalExtractor | 1677 / 289 | 1707 / 1724 (≈1524) | 79,2 s |
| UnifiedIntentRouter | 868 / 338 | 894 / 302 (≈282) | 11,1 s |
| Suficiência do pedido | 5025 / 245 | 5053 / 2270 (≈2138) | 66,1 s |
| GoalPlanner (plano) | 7431 / 3257 | 7462 / 12 433 (≈11 414) | 334,3 s |
| Conclusão do objetivo | — (encerrado antes) | 2415 / 1195 (≈876) | 36,3 s |
| **Total** | **15 001 / 4129, 97,8 s** | **17 531 / 17 924** | **527,0 s** |

**Resultado: concluído.** O arquivo ficou com os 33 bytes UTF-8 exatos do texto pedido, e o juiz de conclusão leu o
arquivo pelo passo 6. A janela em primeiro plano era o Bloco de Notas com o arquivo certo antes de cada `type` e
`key`. Eu conferia isso, e a ferramenta não.

O laço continua aberto:
- O screenshot de novo não foi lido. Não houve nenhuma chamada de visão.
- O passo 5 mandou um Enter "para qualquer diálogo" sem saber se havia um. Não havia (o título já estava sem `*`). O
  Enter só acrescentou uma linha não salva no editor.
- O que fez a diferença foi o passo 1: um comando de PowerShell correto, contra um `cmd` com `if` e `&&` que não rodava
  nada no Qwen4. O sucesso dependeu do comando que o modelo escreveu, não de conferência.

**Comparação:** o Qwen3.8 gastou 4,3 vezes mais saída (quase toda de raciocínio) e 5,4 vezes mais tempo. O plano
sozinho levou 5,6 min. Nas duas execuções, o custo ficou no planejamento e no juiz, nunca entre as ações. Com N = 1 por
modelo, isso não mede qual modelo planeja melhor. Mede só que nenhum dos dois caminhos confere a tela.

## Fontes

- RayCodes_Freefall_Agent: https://github.com/47thtechcorner/RayCodes_Freefall_Agent
- Agent S2: https://arxiv.org/html/2504.00906v1
- GUI-Actor: https://export.arxiv.org/pdf/2506.03143
- UFO²: https://arxiv.org/html/2504.14603v2 e https://microsoft.github.io/UFO/ufo2/overview
- Licença do Qwen2.5-VL-3B: https://huggingface.co/Qwen/Qwen2.5-VL-3B-Instruct/blob/main/LICENSE
- Qwen2.5-VL-7B (Apache 2.0): https://huggingface.co/Qwen/Qwen2.5-VL-7B-Instruct
