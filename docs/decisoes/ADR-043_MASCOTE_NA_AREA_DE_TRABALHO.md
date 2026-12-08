# ADR-043 — Mascote na área de trabalho, como um visual da janela de voz

Data: 29/11/2026. Status: **aceita**; decisões D1–D6 tomadas pela operadora em 29/11/2026 (seção "Decisões da
operadora"). Andamento (08/12/2026): Etapa 0 concluída em 01/12; Etapa 1 no newclaw-ivox (PR #3, 02/12; polvo 3D nos
PRs #4 e #5); Etapa 2, a casca desktop em Tauri, no repositório newclaw-mascote. Falta a Etapa 3.

Relacionadas: ADR-030 (interface de voz, newclaw-ivox), ADR-031 (experiências opcionais não impõem dependências ao
núcleo), ADR-033 (contrato do turno v2), ADR-037 (ciclo de vida do modelo de voz), `docs/CONTRATO_DO_TURNO.md`,
`docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`.

## Fase 1 — Compreensão

### O pedido

A operadora quer uma versão desktop do NewClaw com um mascote: um personagem que fica na tela, mostra o que o agente
está fazendo, conversa por voz e pede aprovação quando precisa. Ela citou como referência produtos que já fazem isso
(Kimi Work, Desktop AI Companion, Skales com o "Desktop Buddy").

### O que já existe e responde à maior parte do pedido

| Evidência | Onde | O que ensina |
|---|---|---|
| A tela da voz já tem os estados de que um mascote precisa: `pronto`, `ouvindo`, `fila`, `pensando`, `falando`, `aprovacao`, `erro` | `newclaw-ivox/janela/src/estado.ts` (`estadoDaTela`) | Os estados existem e são derivados de fatos: o VAD e o áudio do motor de voz, mais a fase do turno do contrato público (`accepted`, `running`, `awaiting_approval`, `finished`). Nada vem do texto das mensagens |
| O centro da tela já tem visuais trocáveis, animados por estado e pelo nível do microfone, com modo econômico | `newclaw-ivox/janela/src/Centro.tsx` (`EstiloDoCentro = 'circulo' \| 'particulas'`) | Um mascote é um terceiro estilo desse componente, não uma interface nova |
| Resposta, fala da pessoa, histórico, aprovação e botão Parar já estão na janela, com testes | `janela/src/App.tsx`, `Resposta.tsx`, `historico.ts`, `conversa.ts` | O balão do mascote reaproveita esses componentes |
| O servidor do harness serve a janela em `http://127.0.0.1:7860`, só nessa origem, e repassa ao NewClaw pelo contrato do turno | `newclaw-ivox/newclaw_ivox/servidor.py`, `configuracao.py` (`PORTA_PADRAO`, `HARNESS_PORTA`) | O mascote não precisa de nova ligação com o núcleo |
| A instalação já é feita pelo painel, com manifesto e verificação de saúde (`/saude`) | `newclaw-ivox/newclaw-integracao.json`; ADR-031, nota de 30/10 | O mascote pode vir na mesma instalação |
| O painel publica um fluxo SSE de passos (`trace_start`, `trace_step`, `trace_complete`) | `src/dashboard/routes/traces.ts` | Existe, mas o mascote não precisa dele: o contrato do turno já dá as fases |
| A voz não vai para a produção Linux (decisão de 19/11/2026) | ADR-030, topo | O mascote é para a máquina Windows com GPU, onde a voz roda |

### O que falta de verdade

1. Uma janela de sistema operacional transparente, sem borda e sempre por cima. Fora do desenho, essa janela precisa
   deixar o clique passar para o que está atrás. O navegador não faz isso.
2. O desenho e as animações do mascote.
3. Instalador, início junto com o Windows e um ícone ao lado do relógio.

### Referências externas

- **Skales** ([repositório](https://github.com/skalesapp/skales)) é software proprietário, com licença de uso própria
  (EULA 1.3). O README diz que o código não é e não será aberto. Serve só como referência de ideia; nenhum código nem
  personagem dele pode ser usado. É feito em Electron com Next.js. Lá, o mascote é o próprio agente, com a mesma memória
  e as mesmas ferramentas da conversa principal, que é o mesmo princípio desta ADR: o mascote é uma superfície, não um
  segundo cérebro.
- **Tauri 2:**
  - a configuração de janela tem `transparent`, `decorations`, `alwaysOnTop` e `skipTaskbar`;
  - deixar o clique passar é `setIgnoreCursorEvents`, que vale para a janela inteira, não por pixel;
  - para um personagem de forma irregular, a técnica comum é ligar e desligar isso conforme o cursor entra no desenho,
    ou usar um plugin de área sensível por polígono (`tauri-plugin-polygon`);
  - há relato de que `setIgnoreCursorEvents(true)` não funcionou numa janela secundária no Windows 10
    ([tauri#11461](https://github.com/tauri-apps/tauri/issues/11461)).
- **Microfone no WebView2:**
  - há relato de que a permissão do microfone nunca aparecia dentro da janela Tauri, mas aparecia no Edge
    ([tauri#8851](https://github.com/tauri-apps/tauri/issues/8851));
  - versões recentes expõem um tratador de permissões com `PermissionKind::Microphone`.

  Não está provado para a nossa situação: página vinda de `http://127.0.0.1:7860` dentro da janela.
- **pywebview:** a documentação da versão 6.0 diz que transparência "não é suportada no Windows", mas o changelog da
  6.x registra correções de transparência no EdgeChromium. A informação é conflitante e só teste resolve.

## Fase 2 — Crítica da hipótese

- **Virar um segundo cérebro.** O mascote não pode ter memória, persona, histórico próprio nem decidir nada (ADR-031,
  regra 3). Ele mostra o estado que a janela já calcula e envia o que a pessoa fala ou clica.
- **O núcleo passar a conhecer o mascote.** Proibido pela regra 1 da ADR-031. Nada no `src/` do NewClaw muda por causa
  do mascote. Se faltar algo, entra no contrato do turno como interface genérica (regra 7).
- **Duas interfaces que divergem.** Uma "janela do mascote" escrita do zero duplicaria estado, resposta, aprovação e
  histórico. Essa duplicação já aconteceu com o acompanhamento do turno (ADR-031, Fase 1). O mascote precisa ser um modo
  da mesma janela.
- **Deixar o clique passar no Windows não é garantido.** Há relato de falha (tauri#11461). Se não funcionar, o mascote
  vira um retângulo que bloqueia a tela, e isso derruba a proposta. Precisa de prova antes de qualquer código de produto.
- **Microfone dentro da janela do sistema.** Há relato de a permissão não aparecer (tauri#8851). Sem microfone, o
  mascote é só visual. Precisa de prova.
- **Custo de máquina.** Uma janela transparente animada o tempo todo gasta GPU e CPU na mesma máquina que roda o modelo de
  voz. O modo econômico já existe no `Centro.tsx`, mas o consumo precisa ser medido.
- **Incômodo.** O mascote pode cobrir aplicativos em tela cheia ou distrair. Esconder e mostrar com um clique, ou com um
  atalho, é obrigatório.
- **Licença da arte.** O personagem precisa ser próprio ou de licença que permita uso e distribuição (memória da
  operadora: nada pirateado; nenhuma voz ou imagem de pessoa real).
- **Instalador sem assinatura.** O Windows mostra o aviso do SmartScreen. Para uso próprio isso é aceitável; para
  distribuir, exige certificado pago.

## Fase 3 — Alternativas

### Onde o mascote vive

| # | Alternativa | Vantagens | Desvantagens |
|---|---|---|---|
| **1** | **No newclaw-ivox: um estilo novo no `Centro.tsx`, um modo compacto da janela e uma casca desktop numa pasta própria** | Reaproveita estado, resposta, aprovação, servidor, instalação e testes; uma interface só | O repositório do harness ganha uma terceira pilha (a da casca) |
| 2 | Repositório novo (`newclaw-mascote`) com interface própria | Separa a pilha da casca | Duplica a janela inteira, que é a divergência da Fase 2 |
| 3 | Dentro do núcleo | Um processo a menos | Proibido pela ADR-031 |

### A casca desktop (só a janela do sistema)

| # | Alternativa | Vantagens | Desvantagens |
|---|---|---|---|
| **A** | **Tauri 2** (MIT/Apache-2.0) | Usa o WebView2 que já vem no Windows 11; instalador pequeno; janela transparente, sempre por cima e passagem de clique na API; a parte nativa é Rust | Exige o toolchain Rust para compilar; há relatos de problema com passagem de clique e com microfone no Windows (a provar) |
| B | pywebview (BSD) | O harness já é Python; sem toolchain novo | Transparência no Windows com informação conflitante; não tem passagem de clique na API (exigiria Win32 direto) |
| C | Electron (MIT) | API madura para janela transparente e `setIgnoreMouseEvents` com encaminhamento do mouse; microfone igual ao Chrome | Cada instalação carrega um Chromium inteiro; mais memória na máquina que já roda o modelo de voz |
| D | Sem casca: só a janela no navegador em modo compacto | Zero código novo de sistema | Não fica transparente nem por cima dos outros programas; não atende o pedido |

### Gate de extensão antes de criação

| Arquivo novo cogitado | Precisa existir? | O que já existe | Resultado |
|---|---|---|---|
| Interface nova do mascote | Não | `App.tsx`, `Centro.tsx` e os componentes da janela | Vira um estilo `mascote` no `Centro.tsx` e um modo compacto em `App.tsx` |
| Cliente próprio do contrato do turno | Não | `janela/src/turnos.ts`, que usa o cliente público do NewClaw | Reaproveitado sem mudança |
| Servidor próprio do mascote | Não | `servidor.py`, em `127.0.0.1:7860` | A casca só abre essa origem |
| Casca desktop | **Sim** | Nada no projeto abre uma janela de sistema transparente | Inevitável: é a única parte que o navegador não oferece. Ela é fina, sem lógica de negócio |
| Desenho do mascote | **Sim** | Nenhum | Inevitável |

## Fase 4 — Decisão proposta (1 + A, condicionada à Etapa 0)

> A D2 da operadora mudou um ponto da alternativa 1: a casca fica num repositório próprio. O estilo e o modo compacto
> continuam na janela do newclaw-ivox (ver "Consequências da D2").

```text
 Casca desktop (Tauri 2)                 newclaw-ivox (já existe)                       NewClaw (núcleo, sem mudança)
 ┌──────────────────────────┐            ┌──────────────────────────────────────┐       ┌───────────────────────────┐
 │ janela transparente,     │  abre      │ servidor.py  127.0.0.1:7860          │ contrato│ /api/chat, /active,       │
 │ sem borda, sempre por    │──────────▶ │  └ janela (React)  ?modo=mascote     │ do turno│ auth-decision, histórico  │
 │ cima; ícone na bandeja;  │            │      estadoDaTela → Centro 'mascote' │──────▶ │                           │
 │ passa o clique fora do   │            │      balão: Resposta + aprovação     │       │                           │
 │ desenho; lê /saude       │            │  └ motor de voz (Pipecat) WebRTC     │       │                           │
 └──────────────────────────┘            └──────────────────────────────────────┘       └───────────────────────────┘
```

### Regras

1. **O mascote é um modo da janela de voz.** É um estilo `mascote` no `Centro.tsx` e um modo compacto (`?modo=mascote`):
   só o personagem e um balão que abre quando há resposta, pergunta ou aprovação. Estado, resposta, aprovação, Parar e
   histórico são os da janela.
2. **A casca não tem lógica.** Ela abre `http://127.0.0.1:<porta do harness>/?modo=mascote`. Também cuida da janela, da
   passagem de clique, do ícone na bandeja, do atalho de mostrar e esconder e do início com o Windows. A casca não fala
   com o NewClaw.
3. **Nada é adivinhado.** Se `/saude` não responde, a casca mostra o mascote em `erro` com o fato ("o servidor de voz não
   respondeu em 127.0.0.1:7860") e não tenta adivinhar porta nem processo.
4. **O núcleo não muda.** Valem todas as regras da ADR-031. O critério de verificação continua sendo o `grep` do nome do
   harness em `src/`, que deve retornar zero.
5. **Esconder é sempre possível.** O mascote some com um clique no ícone da bandeja ou com um atalho. Em economia, ele só
   anima quando o estado muda.

### Estados e animações

| `EstadoDaTela` | O mascote |
|---|---|
| `pronto` | Parado, respirando devagar; pisca de vez em quando |
| `ouvindo` | Atento, reage ao nível do microfone (`niveis`, como os estilos atuais) |
| `fila` | Esperando a vez |
| `pensando` | Trabalhando, com a fase do turno no balão |
| `falando` | Fala sincronizada com o nível do áudio do motor |
| `aprovacao` | Chama atenção; o balão abre com os botões Aprovar e Rejeitar |
| `erro` | Expressão de problema; o balão mostra o motivo como veio |

## Etapa 0 — provas, sem produto

Cada prova roda na máquina Windows, contra o harness já instalado, numa casca de teste descartável.

| # | Prova | Passa quando |
|---|---|---|
| P1 | Janela transparente, sem borda, sempre por cima, arrastável | O desenho aparece sem fundo, fica por cima de outros programas e pode ser arrastado |
| P2 | Passagem de clique fora do desenho | O clique na área transparente chega ao programa de trás; sobre o desenho, chega ao mascote |
| P3 | Microfone dentro da janela, vindo de `http://127.0.0.1:7860` | A janela capta voz e a transcrição chega, como no navegador |
| P4 | Eco | Com o cancelamento de eco pedido, nada é captado enquanto o motor fala (como na prova de 30/10) |
| P5 | Consumo | CPU e GPU parados e animando, medidos com e sem o modo econômico |
| P6 | Instalador | Tamanho medido e instalação sem passo manual não documentado |

### Resultados da Etapa 0 (29/11 a 01/12/2026, concluída)

**Resumo:** P1 a P6 passaram com o Tauri 2. A forma recomendada de deixar o clique passar é a região da janela. Os
Ajustes ficam numa janela comum da casca. A casca só roda dentro de uma pasta excluída do antivírus enquanto não tiver
assinatura (D5).

- **Compilação:** a casca de prova (Tauri 2.12.5, cerca de 100 linhas de Rust e uma página de teste) compilou com o
  toolchain `stable-x86_64-pc-windows-gnu`, sem o MSVC instalado: 6 min 12 s, executável de 5,2 MB.
- **Antivírus:** o Kaspersky Premium da máquina removeu o executável recém-compilado antes da P1.
  - Relatório do "Antivírus de Arquivos", 29/11/2026 20:33:21: objeto `target\release\deps\prova_mascote-<hash>.exe`,
    detecção `VHO:Trojan.Win64.Convagent.gen`, tipo "Cavalo de Troia".
  - Às 20:34:38 o Kaspersky criou uma cópia de backup e excluiu o arquivo; o aplicativo que o gravou foi o
    `cargo.exe`.
  - O sufixo `.gen` indica detecção genérica, não a assinatura de um programa malicioso conhecido. O código é o da
    casca de prova e as dependências vêm do crates.io.
  - **Consequência para a D5:** sem assinatura, o antivírus de quem instalar o mascote pode removê-lo do mesmo jeito.
    O risco está medido nesta máquina, não em outras.
  - Compilado dentro de uma pasta que já estava nas exclusões da operadora (`D:\IA\`), o executável roda. Fora dela,
    o Kaspersky também alertou pela "Prevenção de intrusões" (Kaspersky Security Network), com a mesma detecção, e
    ofereceu reiniciar o computador para desinfectar. A cópia fora da exclusão foi apagada.

| # | Resultado (29/11/2026) | Evidência |
|---|---|---|
| P1 | **Passou**: transparente, sem borda e sempre por cima. **Arrastar: não provado** | Janela de 400×400 px (escala de 125%), `WS_EX_TOPMOST`; os 4 cantos iguais com e sem a janela; o centro com o laranja do desenho. O pedido de arrastar (`start_dragging`) responde OK, mas a janela não se move com mouse simulado (`mouse_event`). Falta o teste com a mão da operadora |
| P2 | **Passou** de dois jeitos | Janela-alvo comum atrás do mascote. Clique no canto transparente → chegou ao alvo; clique no desenho → chegou à página (`#CLIQUE-1`). (a) `set_ignore_cursor_events` do Tauri ligado e desligado por um teste de posição a cada 30 ms, que reage em menos de 20 ms; (b) **região da janela** recortada no formato do desenho (`SetWindowRgn`), sem trocar estilo e sem vigiar o cursor |
| P3 | **Parcial**: a página da voz abre e o microfone pede permissão | `http://127.0.0.1:7860/` carrega na janela. O `getUserMedia` abre o aviso do próprio WebView2 ("quer usar seus microfones · Bloquear · Permitir"), em vez de falhar calado como em tauri#8851. A página avisa que é preciso clicar para liberar o som (regra de reprodução automática do navegador). Falta: a operadora permitir, conferir se a permissão fica guardada, e falar |
| P4 | **Não testado** | Precisa da voz da operadora |
| P5 | **Medido** | Animado (respiração em CSS): 27,5% de um núcleo (0,98% da máquina, 28 núcleos lógicos), GPU média 3,2% (pico 7,0%). Parado: 3,1% de um núcleo, GPU 0%. Memória de 328 a 334 MB (casca + 6 processos do WebView2). A GPU estava ocupada com outro trabalho da operadora; os contadores são por processo |
| P6 | **Passou** (gerar); instalação não feita | Instalador NSIS de 1,63 MiB (`tauri build --bundles nsis`, CLI 2.12.4), gerado em 4 min 21 s com o toolchain GNU, sem MSVC. Não foi instalado: o programa instalado ficaria fora da exclusão do antivírus |

**Sessão com a operadora (01/12/2026):**

- **Arrastar (P1): passou.** Com a mão da operadora, a janela mudou de posição 32 vezes, de (250,250) a (2795,890),
  inclusive para outro monitor. O arraste por `data-tauri-drag-region` funciona; o mouse simulado não servia de prova.
- **Permissão do microfone (P3): passou e fica guardada.** A operadora clicou em "Permitir" no aviso do WebView2. O
  `getUserMedia` voltou com a trilha "Padrão - Microfone (FHD Camera Microphone)" e `echoCancellation=true`. Na
  abertura seguinte, sem clique, o microfone veio liberado (9,3 s depois de a casca abrir).
- **Falar (P3) e eco (P4): não testados.** A tela da voz informou "O reconhecimento de voz está desligado: escreva
  abaixo, ou carregue o modelo de voz para falar". O modelo de reconhecimento não estava carregado (ADR-037). A GPU
  estava livre (2,7 de 16 GB em uso, 1% de utilização, medido em 01/12/2026); os 15,3 GB de 29/11 eram de outro
  trabalho da operadora, já encerrado. O aviso "Clique em qualquer lugar da janela para liberar o som" ficou na tela
  nas 43 capturas (90 s).
- **Segunda rodada (01/12/2026, 120 s):** o áudio do microfone chega ao motor de voz pela casca. A detecção de voz pôs a
  tela em "Ouvindo você · Você está falando" sete vezes, nos quadros 13, 15, 17, 19, 20, 48 e 50. O aviso de liberar o
  som sumiu depois do clique da operadora. A transcrição não aconteceu porque o modelo seguia descarregado: o log do
  harness não registra nenhum pedido de carga no dia. A operadora não conseguiu carregar o modelo pela janela sem
  borda e sem abas da casca de prova. **Achado para a casca:** a janela compacta do mascote precisa de um caminho
  visível para os Ajustes, ou para abrir a janela completa no navegador.
- **Terceira rodada (01/12/2026, com o Whisper carregado: 90,2 s, CUDA float16):** **a transcrição passou pela
  casca.** "Ouvindo você" no quadro 20; o texto "você: Vai chover hoje?" no 21; o pedido no NewClaw ("Na fila", quadros
  22 a 27; "Pensando", 28 a 33). A resposta voltou como erro da produção: "Todos os providers estão temporariamente
  indisponíveis". A causa não é a casca. O Ollama local (`localhost:11434`), por onde a produção chega ao modelo de
  nuvem, não estava rodando. As chamadas falharam em 5 a 12 ms com `fetch failed`, até `ALL_PROVIDERS_CIRCUIT_OPEN`.
  O eco (P4) segue sem teste: não houve resposta falada.
- **Quarta e quinta rodadas (01/12/2026, Ollama religado, versão 0.40.19):** sem resultado. Na quarta, a janela abriu
  num ponto do monitor principal para onde a operadora não estava olhando. Na quinta, aberta em volta do cursor, a
  operadora relatou que não conseguia escolher a voz pela janela da casca. Depois ela passou a acessar a máquina
  remotamente, sem como ouvir ou falar. **O eco (P4) fica para uma sessão presencial.** Para ela: escolher a voz antes
  (o log do harness registra "Nenhuma voz escolhida") e abrir a janela onde a operadora estiver olhando.
- **Sessão final (01/12/2026, presencial, Ollama no ar):**
  - **A produção respondeu.** O pedido de voz `voz-3acedf3f` rodou inteiro em 11,9 s, com todas as chamadas ao
    modelo em `status=success`.
  - **Ajustes numa janela comum da casca: passou.** A janela tinha borda e não era transparente. A operadora escolheu
    a voz ali, depois de sair do modo foco. **A lista de vozes fechava sozinha. A causa não era o modo foco**: em
    `janela/src/Configuracoes.tsx`, o efeito que põe o foco na caixa dos Ajustes dependia de `[p]`, um objeto novo a
    cada renderização. O relógio da janela renderiza a cada 500 ms, e a caixa tomava o foco de volta, com ou sem o
    modo foco. A correção está no ramo `fix/lista-de-vozes-perde-foco` do newclaw-ivox: o foco vai à caixa só ao
    abrir. Medido no navegador: com o código antigo, o controle perdeu o foco e houve 7 chamadas de `focus()` em 3 s;
    com o corrigido, o foco ficou e não houve nenhuma.
  - **Eco (P4): passou**, segundo a operadora, no mascote transparente. Ela ouviu a resposta falada até o fim, sem a
    tela voltar para "Ouvindo você" e sem a fala se interromper. O motor registrou "interrupções pela voz nesta
    sessão: 0".
  - **Limitação:** as capturas de tela deram preto no monitor da direita, que tem outra escala. É uma limitação do
    script de captura, não da casca. A P4 se apoia no relato da operadora e no contador do motor.
- **Antivírus no microfone e no som:** a operadora relatou que quem pede a confirmação é o Kaspersky. Ela clica no
  aviso dele, e ele passa a lembrar. Isso vale para qualquer programa, inclusive o app do Claude. Então há duas
  camadas de permissão: a do Kaspersky e a do WebView2. As duas ficaram guardadas depois do primeiro "Permitir".

**Achados para o desenho da casca:**

1. **Região da janela em vez de vigiar o cursor.** As duas formas passaram, mas a região não depende de um laço a
   cada 30 ms e acompanha o formato do desenho. Quando o balão abre, a região passa a ser o desenho mais o balão.
2. **O mesmo `set_ignore_cursor_events` funciona.** Uma falha intermediária (o clique no desenho também passava) era
   do próprio teste: a janela-alvo estava marcada como "sempre por cima" e, ativada pelo primeiro clique, subia acima do
   mascote. Com uma janela comum, como qualquer programa da operadora, o resultado é o da tabela.
3. **Permissão do microfone:** decidir entre a operadora permitir uma vez no aviso do WebView2 (se ficar guardado) e a
   casca conceder sozinha, só para a origem do harness e só o microfone. A segunda é decisão de segurança da
   operadora.
4. **Ajustes numa janela comum da própria casca.**
   - **O problema:** a operadora não conseguiu escolher a voz na janela sem borda e transparente. A lista de seleção
     não funcionou ali. A causa exata (o `<select>` nativo numa janela transparente) não foi isolada.
   - **Por que o navegador não resolve:** a voz escolhida fica no `localStorage` da página (chave `ivox-voz`,
     `janela/src/App.tsx`). Cada navegador e cada perfil do WebView2 tem o seu, então escolher no Chrome não vale para
     a casca.
   - **Decisão:** o mascote abre os Ajustes numa segunda janela da própria casca, com borda e sem transparência. Ela
     usa o mesmo perfil do WebView2, e o que for escolhido ali vale para o mascote.
5. **Som sem clique:** a regra de reprodução automática do WebView2 pode ser desligada na casca, só para a origem do
   harness. Não foi testado.

Se o Tauri reprovar em P2 ou P3, a mesma bateria roda com o Electron (C). O pywebview (B) só entra se a operadora
preferir evitar o Rust.

## Etapas seguintes (cada uma só com autorização)

| Etapa | Onde | O que entrega |
|---|---|---|
| 1 | `newclaw-ivox/janela` | Estilo `mascote` com um desenho provisório e modo compacto, com testes no Vitest; funciona já no navegador |
| 2 | repositório da casca (D2) | Casca desktop com as regras 2, 3 e 5; validação pelo protocolo do AGENTS.md (processo vivo, página carregada, sem tela branca) |
| 3 | repositório da casca (D2) | Instalador e início com o Windows, sem assinatura (D5) |
| 4 | `newclaw-ivox/janela` | A arte definitiva (D3, gerada por IA com o FLUX.1 [schnell] local) e as animações por estado. **Fica por último** (pedido da operadora, 29/11/2026): a GPU está em uso para outros trabalhos dela, e até lá o mascote usa o desenho provisório da Etapa 1 |

**Estimativa, não medida:** Etapas 0 a 2 em cerca de 1 semana; com 3 e 4, de 2 a 3 semanas. A arte depende de D3 e
costuma ser a parte mais longa.

## Decisões da operadora (29/11/2026)

| # | Decisão | Opções apresentadas | Escolha |
|---|---|---|---|
| D1 | Casca desktop | Tauri 2 · Electron · pywebview | **Tauri 2**, se passar na Etapa 0; senão, a mesma bateria com o Electron |
| D2 | Onde a casca vive | Pasta no newclaw-ivox · repositório próprio | **Repositório próprio** (recomendação era a pasta) |
| D3 | Arte do mascote | Desenho próprio em SVG/canvas · ilustrador contratado · banco CC0 · gerado por IA | **Gerada por IA, com o FLUX.1 [schnell] rodando local** (escolha do gerador em 29/11/2026, depois do levantamento abaixo) |
| D4 | Nome e forma do personagem | Garra estilizada · decidir depois | ~~Garra estilizada~~ **Revista em 02/12/2026: um polvo azul, amigável, em 3D, com olhos que seguem o mouse** (ver "Revisão de 02/12/2026"). O nome do personagem ainda não foi dado |
| D5 | Assinatura do instalador | Comprar certificado · sem assinatura | **Sem assinatura**, enquanto for uso próprio |
| D6 | Mascote sem a voz instalada | Exigir o newclaw-ivox · permitir só texto | **Exigir o newclaw-ivox** |

### Consequências da D2 (repositório próprio)

- O repositório da casca contém só a casca: janela do sistema, bandeja, atalho, início com o Windows, instalador e o
  inventário de licenças dela (Rust e crates do Tauri).
- O estilo `mascote` e o modo compacto continuam na janela do newclaw-ivox (Etapa 1). A casca não tem cópia da interface:
  ela abre a origem do harness. Isso mantém uma interface só, que era o motivo da alternativa 1.
- A casca depende do harness por três coisas públicas, que passam a ser o contrato entre os dois repositórios: o
  endereço (`http://127.0.0.1:<porta>`), a rota `/saude` e o parâmetro `?modo=mascote`. O newclaw-ivox documenta isso no
  próprio README; o NewClaw não participa.
- **Repositório: `newclaw-mascote`, privado** (decisão da operadora, 02/12/2026), criado vazio no mesmo dia. O que fica público mesmo assim: esta ADR, se for
  versionada no NewClaw, que é público, e o estilo `mascote` com o modo compacto, que vivem na janela do newclaw-ivox,
  também público.

### Consequências da D3 (arte gerada por IA)

- Antes de qualquer imagem entrar no repositório, os termos do gerador escolhido precisam permitir uso e distribuição.
- O inventário de terceiros registra o gerador, a data e os termos vigentes, como as demais dependências.
- Nenhuma imagem pode imitar personagem, marca ou estilo identificável de terceiros (inclusive os mascotes do Skales).
- **Direito autoral:** nos EUA, imagem gerada só por prompt não tem proteção de direito autoral; a seleção e o arranjo
  criativo feitos por uma pessoa podem ter ([Copyright Office, Parte 2, 29/01/2025](https://copyright.gov/newsnet/2025/1060.html)).
  A lei brasileira não foi pesquisada. Na prática, outros poderiam reutilizar a imagem crua. Redesenhar o conceito em
  SVG, com as partes separadas para animar, aumenta a contribuição humana e é o que a animação por estado precisa de
  qualquer forma.
- **Candidatos levantados em 29/11/2026** (fontes secundárias; os termos oficiais do escolhido serão lidos antes do uso):

  | Gerador | Onde roda | Termos de saída (segundo as fontes) |
  |---|---|---|
  | FLUX.1 [schnell] | Local, na GPU da máquina Windows | Modelo em Apache-2.0, uso comercial permitido ([model card](https://huggingface.co/black-forest-labs/FLUX.1-schnell/blob/main/README.md?code=true)) |
  | Imagens do ChatGPT (OpenAI) | Nuvem | Saída atribuída ao usuário, uso comercial permitido, "na medida permitida pela lei" ([guia](https://blog.kaboompics.com/can-you-use-ai-generated-images-for-commercial-use/)) |
  | Midjourney | Nuvem, plano pago | Direitos comerciais para assinantes; empresas acima de US$ 1 mi/ano exigem plano Pro ou Mega ([guia](https://www.licenseorg.com/blog/ai-commercial-use-guide-2026)) |
  | Gemini (Google) | Nuvem, plano pago | Uso comercial nos planos pagos; imagens com marca d'água SynthID ([guia](https://fluxnote.io/guides/ai-images-commercial-use-rights)) |

- **Escolhido: FLUX.1 [schnell], local.** Termos conferidos nas fontes oficiais em 29/11/2026:
  - **Licença:** Apache-2.0 para os pesos. O autoencoder (`ae`) está na mesma licença: "The weights of the autoencoder
    are also released under apache-2.0" ([README do repositório oficial](https://github.com/black-forest-labs/flux)).
    O arquivo da licença é o texto padrão da Apache 2.0, sem adendos
    ([LICENSE-FLUX1-schnell](https://raw.githubusercontent.com/black-forest-labs/flux/main/model_licenses/LICENSE-FLUX1-schnell)).
  - **Uso:** "can be used for personal, scientific, and commercial purposes"
    ([model card](https://huggingface.co/black-forest-labs/FLUX.1-schnell/blob/main/README.md?code=true)). Nenhuma
    fonte oficial fala sobre de quem é a imagem gerada.
  - **Usos proibidos:** a lista "Out-of-Scope Use" do model card veda violar a lei, conteúdo sexual sem consentimento,
    assédio, desinformação e decisões automáticas que afetem direitos. Um mascote não toca em nenhum desses usos.
  - **Download:** o repositório no Hugging Face é fechado por um formulário. Quem baixa precisa de conta e de aceitar o
    formulário, que pede dados de contato. A conta e o aceite são da operadora.
  - **Ajustes oficiais:** `guidance_scale=0.0`, `num_inference_steps=4`, `max_sequence_length=256` (model card).
  - **Máquina (medido em 29/11/2026):**
    - GPU RTX 5060 Ti com 16 GB, dos quais 15,3 GB estavam em uso naquele momento;
    - 257 GB livres no disco D:;
    - o modelo tem 11,9 bilhões de parâmetros em BF16 (API do Hugging Face), cerca de 24 GB só de pesos, bem acima da
      GPU.

    Rodar exige liberar a GPU e descarregar partes do modelo para a memória RAM durante a geração (o diffusers faz
    isso com `enable_model_cpu_offload`), ou uma versão quantizada. Uma versão quantizada é obra de terceiros e exige
    conferir a licença dela também. O tamanho exato do download não foi medido: a API só informa o total do
    repositório, 58 GB, que tem os pesos em dois formatos.

## Fase 5 — Validação

- **Baseado em evidência:** sim. Os estados, os estilos e a ligação com o núcleo estão no código citado. O que não está
  provado (passagem de clique, microfone na janela, consumo) virou a Etapa 0.
- **Estrutural:** sim. O mascote é uma superfície da interface que já existe, não um cliente novo do núcleo.
- **Reduz complexidade:** não reduz, mas adiciona o mínimo: uma casca fina e um estilo. Nenhuma lógica nova de turno.
- **Uma fonte de verdade:** o estado continua vindo só do `estadoDaTela` e do contrato do turno.
- **Mantém a filosofia do Cognitive Kernel:** sim. O núcleo não muda e o harness não decide nada.
- **Incremental e reversível:** sim. A Etapa 1 funciona no navegador sem casca. Apagar a casca não afeta a janela.

## Revisão de 02/12/2026 — o polvo azul em 3D, um modelo GLB com olhos que seguem o mouse

### O pedido

Depois de ver a garra provisória (newclaw-ivox#3), a operadora pediu "um polvo, mais amigável e azul", mandou duas
imagens de referência (renders 3D de polvos) e pediu "em 3D, com olhos que acompanham o mouse". O primeiro polvo, feito
no Three.js com esferas e tubos, saiu "ruim demais": liso como plástico, com tentáculos de cano. Ela então pediu "um
modelo 3D de verdade, com possibilidade de exportação em GLB" e deu uma especificação (identidade azul preservada,
corpo orgânico, oito tentáculos diferentes entre si, ventosas, olhos expressivos, olhar que segue o mouse com a pupila
como movimento principal, animação de vida, estados ligados ao motor de voz real).

As imagens de referência são de terceiros e serviram só de ideia: nada delas foi copiado nem será usado como entrada de
gerador. O personagem é próprio.

### A decisão: modelar no Blender, exportar GLB, animar no Three.js

- **O modelo** é gerado por script no Blender 5.3.0, sem janela (`newclaw-mascote/modelo/polvo.py`, `partes.py`, `rig.py`):
  - cabeça e oito tentáculos **fundidos por metaballs**: uma só superfície orgânica, sem emendas, com tentáculos de
    alcance, ondulação e enrolado próprios;
  - ventosas (aro e fundo) na parte de baixo e na parte de dentro dos enrolados;
  - olhos com globo, íris âmbar de borda circular, pupila, reflexo fixo na cabeça, aro de pele e pálpebras que se
    escondem na cabeça; boca com lábios, interior e língua; bochechas;
  - cor por vértice (barriga e parte de baixo mais claras, sardas escuras no topo da cabeça), sem imagem;
  - **esqueleto de 54 ossos** (corpo, 8 tentáculos de 6 ossos, 2 olhos, 2 pálpebras) com pesos suaves calculados por
    proximidade (os pesos automáticos falham em tentáculos finos e colados);
  - **formas de rosto** na boca: `aberta`, `triste` e `sorriso`;
  - exportado em GLB: 4,6 MB, 85 mil triângulos, com mapa de normais da pele e as extensões `KHR_materials_clearcoat` e
    `KHR_materials_sheen`.
- **A janela** (`newclaw-ivox`, `janela/src/modelo3d.ts` e `Polvo3D.tsx`) carrega o GLB e o anima. O `three` e o
  carregador entram sob demanda (blocos separados), então a janela completa não paga o peso fora do estilo Mascote. O
  GLB fica em `janela/public/mascote/polvo.glb`. Sem WebGL, ou se o GLB não carregar ou o contexto se perder, cai no polvo
  em SVG.
- Dependências: `three` 0.187.0 e `@types/three` 0.187.0 (MIT). O Blender é ferramenta de quem gera o modelo e não é
  distribuído; o GLB é obra própria.

### Ajustes depois da primeira versão do GLB (02/12/2026)

A operadora apontou quatro defeitos, todos corrigidos:

1. **Olhos com cara de sono, e o branco do olho "fora da pálpebra".** A pálpebra aberta ficava como uma cúpula de pele
   sobre o olho, e o globo saía da cabeça como uma bola solta. Agora cada olho sai de um **aro de pele** (o branco nasce da
   pele), e a pálpebra, desenhada já aberta, fica **escondida dentro da cabeça** (172 graus de fechada); nenhum estado
   comum usa pálpebra parcial: pronto, ouvindo e falando têm os olhos totalmente abertos.
2. **Tentáculos "torcendo" e perdendo a proporção.** Causa: o balanço girava os ossos em torno de eixos do mundo, e parte
   desse giro cai no eixo Y do osso, que corre ao longo dele (medido no GLB: o filho está em (0, comprimento, 0)): girar em
   Y **torce** o tentáculo. Agora cada osso se dobra só em torno de um eixo do plano XZ do próprio osso (torção exatamente
   zero), a raiz fica presa ao corpo, a onda corre da raiz à ponta e a amplitude tem teto (o vigor do estado acelera a
   onda, mas não a amplitude). Um teste mede a torção de todos os 48 ossos em três estados (zero) e a dobra máxima por
   osso (menos de 0,16 rad); o balanço antigo, reintroduzido de propósito, o reprova.
3. **Pele de plástico.** Agora há **relevo de pele**: um mapa de normais (1024 por 1024) assado de um relevo procedural
   (papilas e poros), com o desdobramento UV da malha, dentro do GLB; no lugar do verniz, rugosidade 0,5 e um brilho macio
   de borda (`KHR_materials_sheen`). A luz do ambiente foi reduzida para o azul não desbotar.
4. **Boca em "U".** Agora é uma boca de verdade: lábios de espessura variável (grossos no meio, finos e arredondados nas
   pontas) que acompanham a curva da cabeça, um **interior escuro** e uma **língua rosa** que só aparecem quando a boca
   abre. Formas de rosto: aberta (fala, pelo volume real do áudio), triste e sorriso.

O GLB passou a ter 4,6 MB e 85 mil triângulos.

### Os olhos e os estados

- **Olhar:** a pupila é o movimento principal: o osso de cada olho gira para o cursor (limite de 0,55 rad, para a íris
  não ir para baixo da pálpebra), suavizado por uma exponencial que não depende da taxa de quadros. A cabeça acompanha um
  pouco e também tem limite (0,3 rad). O cursor vale na tela toda pelo contrato abaixo.
- **Vida:** respiração, balanço independente de cada tentáculo (fase e velocidade próprias, mais amplo na ponta), piscadas
  em instantes irregulares, pequenas inclinações de cabeça, atenção que aproxima o corpo do cursor.
- **Estados (os reais da janela, vindos do motor de voz e do turno do NewClaw):** pronto = relaxado (sorriso leve);
  ouvindo = atento (olhos bem abertos, mais atenção ao cursor); fila = espera (pálpebras levemente baixas); pensando =
  curioso (uma pálpebra mais baixa, cabeça inclinada, tentáculos 2,6 vezes mais ativos); falando = a boca abre pelo volume
  real do áudio do motor; aprovação = pede atenção (pula, olhos abertos); erro = dúvida (pálpebras meio fechadas, boca
  triste, cabeça inclinada, tentáculos lentos). **O azul nunca muda**: o erro é expressão, não cor. Nenhum estado é
  simulado: a função `expressaoDoEstado` só traduz o `EstadoDaTela` que a janela já calcula.

### O contrato do cursor (casca desktop ↔ janela)

Na casca desktop, o mouse quase sempre está fora da janela do mascote, e a página só recebe o mouse enquanto ele está
sobre ela. A casca lê o cursor do sistema (provado na Etapa 0, a cada ~30 ms) e o entrega à página por um evento, com
coordenadas em pixels CSS a partir do canto da janela, que podem ser negativas ou maiores que a janela:

```js
window.dispatchEvent(new CustomEvent('mascote-cursor', { detail: { x, y } }))
```

No navegador, vale o `pointermove`. Coordenada que não é número finito é ignorada; sem cursor, olha em frente. É a única
coisa que a casca precisa enviar para os olhos funcionarem.

### Conferido

- 130 testes do Vitest (eram 110) e `tsc` 0. Os testes carregam o **GLB de verdade**, não um modelo de mentira: ossos
  esperados, formas de rosto, direção do olhar (a frente do olho aponta para o lado e para cima/baixo certos), limite do
  giro da pupila e da cabeça, suavidade (o olho não salta nem quando o cursor troca de lado), pálpebras, boca só abrindo no
  estado "falando", tentáculos mais ativos no "pensando", GLB sem o esqueleto recusado com a causa. Com o comportamento
  quebrado de propósito (olhos sem giro, boca abrindo fora da fala, cabeça sem limite, pálpebra parada), 4 testes
  reprovam; restaurado, passam.
- A avaliação visual foi feita olhando renderizações do Blender e a página real no navegador, em cada estado, com o
  cursor em cantos opostos: o polvo é azul, orgânico, com ventosas e olhos expressivos, e os olhos seguem o cursor.
- **Consumo, medição na casca de prova** (página servida pelo servidor de desenvolvimento, motor de voz recusando a
  conexão): 83% de um núcleo (3% da máquina de 28 núcleos lógicos), GPU 2,5%, 557 MB. Isolando o desenho: **sem desenhar
  nada, o consumo foi de 75%**; com a resolução em 1:1, 58%; limitar a 30 quadros por segundo não mudou. Ou seja, o
  desenho 3D custa pouco (no máximo uns 10% de um núcleo) e o resto é a página (a conexão com o motor sendo recusada e
  repetida, o servidor de desenvolvimento) mais a composição da janela transparente. **A medição que vale** é a da janela
  publicada, no motor de voz real, dentro da casca da Etapa 2. A janela limita a resolução do desenho a 1,5x.

### Efeito nas decisões anteriores

- **D3 (arte gerada por IA com o FLUX, última etapa):** o modelo 3D próprio dispensa a arte gerada para o personagem. O
  FLUX fica **opcional** (por exemplo, para o ícone do programa).
- **Etapa 2 (casca Tauri):** ganha duas obrigações: enviar o evento `mascote-cursor` e medir o consumo do 3D na janela
  transparente publicada.
- **Garra e polvo procedural:** o desenho provisório da garra (newclaw-ivox#3, publicado em 02/12/2026) e o polvo de
  esferas e tubos (ramo `feat/adr-043-polvo-azul`) são substituídos pelo modelo GLB. O polvo em SVG continua como reserva
  sem WebGL.

## Fontes

- [skalesapp/skales](https://github.com/skalesapp/skales) — README: licença proprietária, arquitetura em Electron, Desktop Buddy.
- [tauri-apps/tauri#11461](https://github.com/tauri-apps/tauri/issues/11461) — `setIgnoreCursorEvents` numa janela secundária no Windows.
- [tauri-apps/tauri#8851](https://github.com/tauri-apps/tauri/issues/8851) — permissão de microfone na janela Tauri.
- [tauri-plugin-polygon](https://docs.rs/crate/tauri-plugin-polygon/0.1.2/source/README.md) — área sensível por polígono no Tauri 2.
- [tauri-plugin-penetrable](https://lib.rs/crates/tauri-plugin-penetrable) — passagem de clique pela API Win32.
- [Configuração de janela no Tauri 2](https://dev.to/rain9/tauri-part-3-get-the-window-configuration-right-first-3gf7) — `alwaysOnTop`, `transparent`, `skipTaskbar`.
- [pywebview, exemplo transparente 6.1](https://sources.debian.org/src/python-pywebview/6.1%2Bdfsg-1/examples/transparent.py) e [changelog](https://sources.debian.org/src/python-pywebview/6.1%2Bdfsg-1/docs/CHANGELOG.md) — transparência no EdgeChromium.
- [Electron, estilos de janela](https://electronjs.org/docs/latest/tutorial/custom-window-styles) — janela transparente e passagem de clique.

## Iteração 2 do modelo (02/12/2026)

Refinamento visual sem recomeçar o modelo: a v1 ficou preservada (`modelo/versoes/v1`, tag `polvo-v1`) e a v2 só entrou depois de comparada, vista por vista, com ela (`modelo/versoes/v2/renders`, tag `polvo-v2`). O esqueleto (54 ossos), as formas de rosto e o contrato do cursor não mudaram.

- Cabeça mais redonda, com uma saia de bases que a funde aos tentáculos; olhos maiores, íris em duas camadas, dois reflexos; pele mais suave com brilho leve (sheen e verniz fraco); oito tentáculos com alcance, ondulação e ponta próprios (sem ganchos), os da frente um pouco mais finos.
- Ventosas individuais em duas fileiras, aro dourado e fundo escuro, maiores perto da raiz. Causa raiz de elas saírem brancas na v1: a camada de cor criada pelo bmesh não vinha marcada como ativa e o exportador gerava um `COLOR_0` branco, empurrando a nossa para `COLOR_1`, que o Three.js ignora. Corrigido marcando a camada como ativa.
- Limite do olhar: a medição no GLB mostrou que a pele deixava aberta uma janela de 51 graus, menor que a íris (40) mais o giro (31): o branco passava para baixo da pele. O aro foi alargado (janela de 68 graus) e `GIRO_MAXIMO_DO_OLHO` caiu de 0,55 para 0,45 rad. Um teste da janela de voz mede íris, pupila e janela no próprio GLB (reprova com 0,55).
- O modelo passou de 85 mil para 41 mil triângulos. A boca foi reposicionada pela superfície medida por raio na malha, não por palpite.

## Correção da regressão da iteração 2 (02/12/2026)

A v2 saiu pior que a v1 no que importa para um mascote: parecia caída (tentáculos amontoados embaixo, apontando para baixo) e triste (aro de pele pesado sobre os olhos, boca em risco fino, olhar levemente para baixo). A v2 ficou preservada (`modelo/versoes/v2`, tag `polvo-v2`); a v3 foi feita por etapas avaliadas uma a uma, sempre com a mesma câmera e luz (A = v1, B = v2, C = nova; `modelo/versoes/v3/renders`).

- Expressão (só rosto): aro de pele fino, íris de 44 graus, pupila maior, sorriso discreto com a boca ligeiramente aberta. A pálpebra do erro caiu de 0,30 para 0,14 (dúvida, nunca sono; teste com teto de 0,2).
- Pose (só tentáculos): oito em leque radial a 30, 75, 120 e 160 graus, com um redemoinho leve para o mesmo lado (sem cruzamentos), desce em curva, ponta redonda que sobe (sem gancho nem espiral) e as ventosas continuam em duas fileiras. A base nasce abaixo da boca (altura 1,12), porque numa tentativa os tentáculos da frente cobriram a boca.
- Postura (só janela): o giro da cabeça acompanhando o cursor caiu de 0,30 para 0,16 rad, a câmera ficou mais baixa (10% em vez de 22%) e o corpo flutua com uma subida e descida lenta de 0,05.
- Limite do olhar: íris de 44 graus mais o giro tem de caber na janela da pele (66 graus), então `GIRO_MAXIMO_DO_OLHO` passou a 0,30 rad; o teste que mede isso no GLB reprova com 0,55.
- Achado de método: as formas de rosto saíam do Blender com peso inicial 1 e as renderizações de estúdio mostravam a boca com "aberta" e "triste" ligadas ao mesmo tempo, o que enganou a comparação da v1 e da v2. O exportador agora grava peso 0 e `render_glb.py` zera as formas antes de aplicar só o sorriso pedido.
