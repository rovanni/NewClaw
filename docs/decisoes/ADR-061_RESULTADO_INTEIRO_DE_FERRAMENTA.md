# ADR-061 — O resultado inteiro de uma ferramenta sobrevive ao corte, à pausa e ao reinício

Data: 24/12/2026. Status: **aceita** (24/12/2026), com SQLite, retenção de 7 dias de uso e as exigências abaixo. Implementada em 24/12/2026 (S562); o que mudou em relação ao texto aprovado está em "O que mudou ao implementar".

Relacionadas:
- ADR-005 (aprovação de ação perigosa);
- ADR-019 (cofre e mascaramento);
- ADR-050 (reinício e retomada);
- ADR-051 (histórico pela janela medida);
- `docs/ARCHITECTURE/INFORMACAO_COMPLETA_PARA_DECIDIR.md`;
- `docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`.

## Exigências da aprovação

1. **Integridade.** Guardar antes de qualquer corte da ferramenta. Uma saída que já chegou incompleta é guardada como incompleta.
2. **Isolamento.** Toda leitura confere a conversa de origem, com ou sem objetivo.
3. **Retenção.** Sete dias de uso, contados de quando o resultado é guardado. Objetivo ativo ou à espera de aprovação não perde nada.
4. **Segurança.** Mascarar também credenciais que o cofre não conhece.
5. **Desempenho.** Medir antes de concluir; o banco não pode virar gargalo.
6. **Valor próprio.** Funciona sem o PR 5.

## O problema

O NewClaw perde o resultado de ferramentas em três pontos:

1. **No registro do objetivo.** A tentativa guarda 300 caracteres da saída de uma ferramenta, ou 8.000 quando a etapa é do agente (`attemptOutputLimit`, `GoalExecutionLoop.ts:130`). A saída inteira fica em `saidasCompletas`, um mapa em memória criado de novo a cada execução. Depois de uma aprovação ou de um reinício, só existe o trecho.
2. **Dentro da ferramenta.** `exec_command` devolve 16.000 caracteres e `ssh_exec`, 8.000. O corte é declarado, mas o resto é descartado. Para vê-lo, o agente repete o comando.
3. **Dentro da etapa do agente.** `subToolHistory` guarda o nome da ferramenta, os argumentos e o erro, sem a saída. O rastro da execução vive em memória, com os 50 últimos turnos.

### Medição (24/12/2026, todos os objetivos gravados nas duas produções)

| | Linux | Windows |
|---|---|---|
| Objetivos | 278 | 449 |
| Objetivos com algum resultado no limite do registro | 173 (62%) | 297 (66%) |
| Tentativas com saída | 2.416 | 3.640 |
| Tentativas no limite | 706 (29%) | 1.063 (29%) |
| Pesquisas na web no limite | 49 de 49 | 122 de 122 |
| Páginas abertas no limite | 31 de 31 | 85 de 87 |

**O que a medição não diz:**
- Estar no limite do registro não prova que o objetivo falhou por isso. Durante a mesma execução, `saidasCompletas` cobre a falta.
- O tamanho original não foi gravado. O volume por resultado é desconhecido.
- As ferramentas usadas dentro das etapas do agente não entram na conta.

## Questionário (Responsabilidade antes do Mecanismo)

| | |
|---|---|
| Pergunta | Onde está o resultado inteiro que esta chamada devolveu? |
| Responsabilidade | A fronteira única por onde toda ferramenta passa (`comSegredos`, `ToolRegistry.ts`) |
| Evidência | O próprio `ToolResult`, já mascarado |
| Autoridade | Determinística: guardar e apontar não é interpretar. Quem decide reler é o modelo |
| Estado | Um resultado guardado e a referência a ele na tentativa do objetivo |
| Consumidor | O agente, a etapa seguinte, os juízes e a retomada |

## O que já existe e serve

| Peça | O que já faz | Uso aqui |
|---|---|---|
| `comSegredos` | Embrulha os três despachos e mascara o que a ferramenta devolve | Ponto único para guardar, depois da máscara |
| `read_document` com `start_char` | Lê um texto longo em partes, até o fim (S560) | Reler o resultado guardado |
| Banco SQLite do NewClaw | Transações, limpeza periódica e `VACUUM` (`MemoryCurator`) | Guardar o resultado |
| Busca na conversa (ADR-045) | Entrou no `memory_search`, sem ferramenta nova | Precedente: estender a ferramenta que já lê |
| `mensagemNoLimite` | Começo e fim, com o corte declarado | A prévia |
| `agent_traces` | Pedido e resposta final de cada turno, por 3 dias | Não serve: não tem as saídas das ferramentas |

Pelo portão "Extensão antes de Criação", **não há ferramenta nova**. Uma `artifact_read` repetiria o `read_document`.

## O que será guardado: três textos diferentes

1. **O que a ferramenta recebeu.** Pode conter senha. Nunca vai ao disco.
2. **A versão guardada.** O mesmo texto, com os segredos conhecidos trocados por `<SEGREDO:nome>` e as credenciais desconhecidas ocultadas. É esta que se recupera.
3. **A prévia.** O que entra no contexto: começo, fim, tamanho original e onde está o resto.

A promessa é recuperar a versão 2 inteira, não a 1. O corte e a troca de um segredo ficam declarados.

**Credenciais que o cofre não conhece.** Antes de guardar, o texto passa também pelo que `segredos.ts` já reconhece, sem mandar nada ao cofre:
- formatos inconfundíveis (`FORMATOS_DE_CREDENCIAL`: chaves de API, JWT, chave privada);
- token privado dentro de link (`TOKEN_EM_LINK`);
- cabeçalho `Authorization` e cookies, que são novos aqui;
- valor com rótulo de senha (`password=…`, `DB_PASSWORD=…`, campo de JSON ou de XML), que pode ocultar texto comum por engano;
- senha dentro de endereço (`esquema://usuário:senha@servidor`).

O valor vira `<CREDENCIAL_OCULTADA>`, e a leitura informa quantas foram ocultadas. O engano custa um trecho do resultado, nunca calado. A taxa de engano será medida com saídas reais.

**O que isso não garante:** uma senha sem formato conhecido e sem rótulo passa. Nenhuma regra a distingue de texto comum. Por isso valem também a leitura restrita à conversa, o prazo e a ausência no sincronizador, que só leva as tabelas da lista dele. A cópia de segurança do banco leva os resultados que existirem no momento.

## D1 — Onde guardar: SQLite (decidida)

Decisão de quem criou o projeto, em 24/12/2026: **o banco existente**. Usar banco de dados, e não arquivos soltos, é um dos motivos de o NewClaw existir. Vale como princípio do projeto, não só para este ADR.

A primeira versão deste texto recomendava arquivos em `data/resultados/`, porque as ferramentas atuais já leem e filtram arquivos. O custo da escolha pelo banco é pequeno e fica aqui: `read_document` precisa aprender a ler um resultado guardado.

O que o banco dá e os arquivos não davam:
- a referência e a tentativa do objetivo são gravadas juntas, na mesma transação;
- a leitura é limitada à conversa dona do resultado, por consulta; um arquivo ficaria aberto a qualquer comando;
- a limpeza por prazo, por objetivo e por conversa é uma consulta;
- não há arquivo órfão nem gravação pela metade.

**Uma tabela:** `resultados_de_ferramenta`, com identificador, conversa, objetivo (vazio quando não há), ferramenta, pedido, texto mascarado, tamanho, se está completo, quantas credenciais foram ocultadas e data. Índices por conversa, por objetivo e por data.

**Leitura:** `read_document` aceita o identificador e ganha dois parâmetros.
- o identificador (`resultado:AAAAMMDD-…`) vai no próprio `filename`. Continua valendo o `start_char` para ler em partes, até o fim.
- `procurar`: um texto, ou vários separados por `|`. Devolve só as linhas que contêm algum deles, com a posição de cada uma. É o que evita trazer 20 mil linhas ao contexto.
- `sem`: o contrário, só as linhas que não contêm nenhum deles. Os dois podem ir juntos.

**Limite:** um script não lê o resultado guardado diretamente. Se precisar, o agente grava com `write` a parte que leu.

**Tamanho do banco:** o espaço de linhas apagadas é reaproveitado pelo próprio SQLite, e o `VACUUM` do `MemoryCurator` o devolve ao disco. O crescimento fica limitado pelo prazo da D3.

## D2 — O que guardar

**Recomendação:** toda saída que passe do limite do registro (300 caracteres), de qualquer ferramenta, com ou sem objetivo. Uma regra só, sem lista de ferramentas.

Exceções:
- o estado de um comando que ainda roda: não é o resultado dele;
- a chamada fora de uma conversa: sem dono, a leitura não teria como ser restrita;
- as ferramentas de entrega (`send_*`), cujo conteúdo já é a mensagem ou o arquivo enviado.

**Antes do corte:** `exec_command` (16 mil), `ssh_exec` (8 mil), `web_navigate` e `read_document` (50 mil) entregam o texto inteiro para guardar. Na leitura de um documento em partes, só a primeira guarda; as seguintes já leem o mesmo texto.

O teto de 1 MB do `exec_command`, que encerra o comando, não muda aqui. O que passou dele nunca foi recebido, e o resultado é guardado como incompleto.

## D3 — Por quanto tempo: 7 dias de uso

Decidido em 24/12/2026. **Dia sem uso não conta.** Quem passa duas semanas sem abrir o NewClaw encontra os resultados na volta.

- **Dia de uso:** dia, na hora local, em que uma pessoa mandou ao menos uma mensagem ou respondeu a um pedido de aprovação, em qualquer conversa. Cada dia conta uma vez. Reinício, tarefa agendada e retomada automática não contam.
- **Início da contagem:** quando o resultado é guardado. Esse dia é o dia 1.
- **Fim:** o resultado é apagado na primeira limpeza depois de terminar o 7º dia de uso.
- **Consultar o resultado não reinicia a contagem.**
- **Nunca apagado pelo prazo:** o resultado de um objetivo ativo ou à espera de aprovação. Quando o objetivo termina, vale a contagem que já corria: se os 7 dias passaram durante a pausa, o resultado sai na limpeza seguinte.
- Apagar a conversa apaga os resultados dela.
- O número 7 é configurável (`RESULTADOS_DIAS_DE_USO`).
- A limpeza roda sozinha, junto com a do `MemoryCurator`, e registra quantos resultados e quantos caracteres removeu, sem o conteúdo.
- Uma referência vencida é informada como vencida. Nunca devolve vazio calado.

Exemplo: guardado na segunda (dia 1), uso na terça (dia 2), nenhum uso de quarta a domingo, uso na segunda seguinte (dia 3). Restam 4 dias de uso.

**Como contar:** uma tabela `dias_de_uso`, com uma linha por data, gravada quando chega a mensagem de uma pessoa ou a resposta dela a um pedido de aprovação. A data é a chave: repetir não soma. É uma lista de datas, e não um número somado, para que um reinício ou uma gravação repetida não altere a conta.

Contar pelas mensagens gravadas foi considerado e descartado: as antigas são podadas, apagar a conversa as remove, e o turno de uma tarefa agendada pode ficar gravado como mensagem de usuário.

**Consequência aceita:** numa instalação parada, nada vence. O resultado fica no banco até o uso voltar ou a conversa ser apagada.

## D4 — O que fica de fora da proposta recebida

A revisão externa pediu itens que não entram, com o motivo:

| Item | Motivo |
|---|---|
| Hash SHA-256 | Não há quem o confira. A transação já impede gravação pela metade, e o tamanho é registrado. Entra se surgir um consumidor |
| `goal_id` e `step_id` como identidade | Conversa sem objetivo também usa ferramentas. A identidade é da chamada; o objetivo aponta para ela |
| `artifact_read` | `read_document` já lê em partes e passa a aceitar o identificador |

## Como ficaria

1. A ferramenta que corta (`exec_command`, `ssh_exec` e as demais) passa a devolver também o texto inteiro, num campo do `ToolResult`.
2. `comSegredos` mascara, guarda o texto inteiro e troca o campo pela referência.
3. O corte declarado informa o identificador e como continuar a leitura.
4. A tentativa do objetivo e cada item do `subToolHistory` guardam a referência.
5. Depois de uma pausa ou de um reinício, quem consultava `saidasCompletas` lê pela referência (`resultadoDaTentativa`).

Falha ao gravar não derruba a ferramenta: o resultado segue como hoje, e a falta da cópia é declarada ao agente e no log.

## O que mudou ao implementar

1. **`saidasCompletas` continua.** O texto aprovado a removia. Durante a execução, ela é o que o agente viu, sem nenhuma leitura do banco, e cobre o caso em que gravar falhou. O banco entra quando ela não tem o resultado. As duas ficam atrás de uma função só, então quem consulta não escolhe.
2. **A página relida também é guardada.** O texto aprovado a excluía. Sem ela, uma etapa que procurou uma linha e foi interrompida voltaria com o começo do resultado original, e não com a linha encontrada. Não há cópia em cadeia: guarda-se a página lida (até 16 mil caracteres), nunca o resultado inteiro outra vez.
3. **A coluna `mostrado`** registra quanto o agente viu. É o que permite devolver, depois da pausa, o mesmo tamanho de texto, e não 1 MB.
4. **O erro de uma ferramenta** passa a mostrar o começo e o fim. Antes, só os 1.500 primeiros caracteres, e a causa de um comando costuma vir no fim.
5. **A tarefa agendada e a retomada por aprovação** passaram a ter a conversa no contexto. Sem isso, o que elas obtinham não teria dono.
6. **Achado no caminho:** com "senha <SEGREDO:nome>" no texto, o marcador era tomado por uma senha nova, também nas mensagens que chegam. Corrigido na expressão que os dois usos dividem.

7. **Achados na revisão: quem usava os 300 caracteres como se fossem o resultado.** Os três existiam antes, mesmo sem pausa:
   - um passo do plano com `{{step_1.output}}` (gravar o que outro passo leu, por exemplo) recebia só os 300 primeiros caracteres, sem aviso. Agora recebe o resultado inteiro;
   - o critério "a saída não contém X" era dado como cumprido olhando só o começo. Agora olha o texto inteiro, e não afirma a ausência quando parte se perdeu;
   - os fatos do replanejamento e da revisão de risco mostravam "começo e fim" desse começo. Agora mostram o fim de verdade.

8. **O texto vai comprimido.** A primeira medição no Linux mostrou pausas de até 1 s ao gravar 1 MB. Gravar custava 5 ms; a pausa era o SQLite passando o WAL para o arquivo e esperando o disco, a cada 4 MB escritos. Comprimir custa 7 ms e torna essa espera umas cinco vezes mais rara. A coluna `texto` não é legível por fora; o tamanho e a conta de credenciais ocultadas são.

9. **A busca aceita vários textos e ganhou o contrário (`sem`).** Achado com modelos locais, antes de publicar:
   - eles pediam `procurar="erro|alerta|diferente"`. Como um texto só, a resposta era "nenhuma linha contém", e o modelo dizia que não havia nada. Agora `|` separa os textos, e a resposta lista cada um;
   - para achar a linha diferente entre 20 mil iguais, é preciso excluir a comum. Com `findstr /V`, que trata espaço como "ou", o modelo excluía tudo. `sem="nada a relatar"` devolve só o que foge, com a frase inteira como um texto.
10. **Três defeitos antigos que os mesmos testes mostraram, corrigidos aqui (`S563`):**
    - um filtro no fim do encadeamento (`x | findstr y`) sem nenhuma linha voltava como falha, e um programa que falhava depois de um `grep` voltava como "nenhum resultado". Agora vale o comando que dá o código de saída;
    - o `find` que listava arquivos e saía com código 1 perdia a lista;
    - `read_document` lia código e configuração por `strings`, que descarta linhas com menos de 20 caracteres. Um arquivo sem byte 0 é lido inteiro.

11. **O aviso do corte vem depois do trecho.** Com o aviso só no cabeçalho, 16 mil caracteres acima, vários modelos locais responderam sobre o texto inteiro tendo visto uma parte ("todas as notas estão pagas"). Agora ele vem no fim, com quanto foi mostrado e quanto falta (`avisoDoTrecho`), e é o mesmo texto na saída cortada, na ação repetida e nos passos anteriores. Quando tudo o que se guardou já está à mostra, mas a ferramenta foi interrompida, ele diz isso, sem mandar ler o que não existe.
12. **Mais dois defeitos antigos, achados na mesma bateria (`S553`, `S563`):**
    - `findstr "nada a relatar"` procura cada palavra separada, e não a frase. Com `/V`, escondia a linha procurada, e a resposta era "nenhuma diferença". O resultado passa a dizer o que foi procurado; o comando não é alterado.
    - A síntese podia inventar um resultado de ferramenta, copiando o cabeçalho interno (`[Resultado 4 de 4 — read_document]`), e ele era entregue. Agora é tratado como mensagem interna, como o JSON do protocolo: a resposta é pedida de novo e, se repetir, sai só o que se sabe que aconteceu.
13. **O agente passa a saber o que já foi obtido na conversa.** No teste do sistema completo, à pergunta "naquela mesma saída, algum bloco foi diferente?", o agente procurou o texto em arquivos e chegou a reler o código do script: 173 s e duas aprovações. O resultado estava no banco, e nada dizia isso ao turno novo. Agora:
    - cada resultado guarda o pedido que o gerou (coluna `pedido`: argumentos mascarados, até 500 caracteres, com o corte declarado);
    - o planejador, o replanejamento e a conversa direta recebem os 5 mais novos: identificador, data, ferramenta, pedido e tamanho. É fato, não ordem: quem decide ler é o modelo;
    - `read_document` com `filename="resultado:"` lista todos os da conversa.
14. **Quem recebe o aviso de corte recebe também o leitor.** Num turno classificado como "rodar comando", `read_document` só existia no catálogo de ferramentas, e o modelo repetia o comando. Agora, quando uma mensagem do turno manda ler um resultado guardado, a ferramenta entra na lista, sem passar por cima de uma restrição de ferramentas.
15. **A busca diz em quantas linhas procurou.** "19.999 trechos sem X" era lido como "todos". O cabeçalho passa a dizer "num texto de 20.000 linhas".
16. **Mais quatro defeitos antigos que o teste do sistema completo mostrou, corrigidos aqui:**
    - `./workspace` virava uma pasta `workspace` dentro da outra, e um comando já aprovado falhava (`S433`);
    - um arquivo em UTF-16, que é o que o `>` do Windows PowerShell grava, era lido como UTF-8: chegava com um caractere nulo entre as letras, a busca não achava nada, e uma edição por linhas o estragaria. Vale o que a marca no começo do arquivo declara; sem marca, continua UTF-8 (`src/shared/arquivoDeTexto.ts`, `S563`);
    - só o comando que falhava informava o código de saída. "Terminou sem erro" era suposição do agente, e o juiz avisava, com razão, que nada o confirmava. O código 0 passa a chegar ao agente e aos juízes como campo do resultado, sem entrar no texto que outro passo usa como dado (`S563`);
    - a ação aprovada que é o próprio passo do plano era registrada só com o trecho, sem a referência ao resultado inteiro (`S562`).
17. **Os juízes veem o que a etapa do agente consultou por dentro.** No teste do reinício no Linux, a busca certa foi feita dentro de uma etapa e achou a linha, mas o juiz do objetivo recebia só o texto final da etapa. Concluiu que nada tinha sido consultado e reprovou uma resposta certa: um replano, uma busca em arquivos e um pedido de aprovação à toa (236 s). O juiz do passo tinha o mesmo ponto cego: lia "ferramentas chamadas: nenhuma" na etapa que só escreve a resposta. Agora:
    - o registro de cada chamada interna guarda o resultado curto (até 300 caracteres, sem credencial), que não vai para a tabela, e o código de saída;
    - o juiz do objetivo recebe cada chamada interna com o que voltou, só no espaço que os resultados principais deixam livre; o que não coube é dito;
    - o juiz do passo recebe, só quando a etapa não chamou nada, o que as outras obtiveram (até 6 mil caracteres), e o que é de um plano anterior vai marcado.
18. **O planejador sabe que a saída já fica guardada.** Sem isso, ele acrescentava `| tee /tmp/saida.txt` ao comando para reler depois, e o redirecionamento exigia aprovação.
19. **Achados na revisão do código, corrigidos antes de publicar (`S562`, `S501`, `S87`):**
    - o que se digita numa página (`browser`, `action=type`) pode ser uma senha e não tem cara de credencial. Não vai para o texto guardado, e no pedido fica só o tamanho (`argumentosSigilosos`, que cada ferramenta declara);
    - o resultado de um passo direto e o de uma ação aprovada (pelo botão ou por texto) passam a ter o objetivo como dono. Sem isso, a limpeza podia apagar o resultado de um objetivo ainda à espera;
    - `/clear` tira do contexto os resultados que já existiam (coluna `fora_do_contexto`). Nada é apagado: quem tem o identificador, ou pede a lista, lê;
    - quando `{{step_N.output}}` usa um texto que não é o original (credencial ocultada ou parte perdida), a tentativa registra isso num campo próprio (`entradaAlterada`), que os juízes, o replanejamento e a etapa seguinte leem. Nunca no texto, que é dado para outro passo;
    - um documento lido só em parte (OCR das 10 primeiras páginas, página em que o OCR falhou, extração por `strings`) é guardado como incompleto, com os avisos junto do texto;
    - um comando remoto interrompido pelo prazo, pelo tamanho ou pela queda da conexão é guardado como incompleto, e o agente é avisado;
    - `completo` é calculado depois de ocultar os segredos, porque o marcador pode ser maior que o valor.
20. **Defeito antigo do `ssh_exec`, achado ao testar o item anterior (`S87`).** A falha de conexão era reconhecida pela mensagem de erro do Node, que repete a linha de comando, e nela está `ConnectTimeout=5`. Todo comando remoto que terminava com erro era relatado como "SSH connection timed out", sem a saída nem o código. "Permission denied" num arquivo virava falha de autenticação. Agora vale o código 255, que é o do próprio `ssh`, e o que ele escreveu.

## Validação com modelos locais (24/12/2026)

**Bateria isolada.** Três situações em 11 modelos, uma por vez. "Meio": achar uma linha no meio de uma saída cortada. "Pausa": usar, depois de uma aprovação, o que foi obtido antes dela. "Documento": procurar num texto longo.

| Modelo | Meio | Pausa | Documento |
|---|---|---|---|
| MuseGlimmer | certo | certo | certo |
| Inkling | certo | certo | certo |
| Mistral 5 | certo | certo | certo |
| Gemma 4 26B | 3 de 3 | 3 de 3 | certo |
| Qwen4 35B | 3 de 3 | 2 de 3 | certo |
| Qwen 3.5 9B | 2 de 3 | 3 de 3 | certo |
| LFM 2.5 24B | errado | certo | 2 de 2 |
| Flint | certo | errado; disse que não achou | certo |
| GLM 4.7 Flash | 0 a 1 de 3 | 2 de 3 | certo |
| GPT-OSS 20B | 0 de 3 | 0 de 3 | certo |
| Gemma 4 E4B | 0 de 3 | 0 de 3 | certo |

- Antes da mudança, quase todos erravam as duas primeiras.
- Os erros que sobram são do modelo: a referência e a instrução estavam à vista, e ele não as usou ou leu errado.
- São poucas repetições por modelo: a tabela mostra se o mecanismo funciona, não qual modelo é melhor.

**Sistema completo.** Instância separada, no Windows, com o Qwen4: um comando com 20 mil linhas e uma linha diferente, sorteada a cada execução; a pergunta sobre ela em outro turno; e um comando que pede aprovação.

| | Antes das correções 13 a 16 | Depois |
|---|---|---|
| Linha diferente encontrada no turno seguinte | sim, por outro caminho (173 s, 2 aprovações) | sim, em todas as rodadas, sem repetir o inventário |
| Comando aprovado | 3 aprovações até funcionar | 1 aprovação |
| Processo reiniciado entre o comando e a pergunta | não medido | certo, lido do banco (194 s, 6 leituras) |

O tempo do segundo turno variou de 42 a 194 s, conforme quantas vezes o modelo decidiu conferir. Nenhuma credencial em claro foi encontrada no banco em nenhuma conferência.

**No Linux**, a mesma conversa rodou numa instância separada da produção, com 256 MB de memória e o modelo do Windows por um túnel: as três respostas certas e uma aprovação, a do comando que de fato a exige. O caso do reinício, antes da correção 17, levou 236 s e uma aprovação desnecessária; depois, 114 s e nenhuma. É uma rodada de cada, com um modelo: mostra que o defeito sumiu, não quanto se ganha em média.

## Desempenho medido (24/12/2026)

Processo com 256 MB de heap, banco em arquivo, 30 repetições por tamanho. O Linux é um servidor de 4 núcleos com 8 GB.

| | Windows: mediana (p95) | Linux: mediana (p95) |
|---|---|---|
| Ocultar credenciais, comprimir e gravar 5 mil caracteres | 0,9 ms (1,2) | 0,9 ms (2,1) |
| Idem, 100 mil | 4,0 ms (4,9) | 4,6 ms (11) |
| Idem, 1 MB, sem parar | 37 ms (61) | 40 ms (110) |
| Idem, 1 MB, uma por segundo | não medido | 78 ms (111; pior 418) |
| Idem, sem comprimir | não medido | 91 ms (487; pior 1.002) |
| Ler o meio de 1 MB | 6,1 ms (17) | 4,6 ms (9,0) |
| Ler o fim de 1 MB | 5,3 ms (5,6) | 4,4 ms (14) |
| Procurar no fim de 1 MB | 4,9 ms (12) | 3,8 ms (10) |
| Ler depois de fechar e abrir o banco | 6,6 ms | 5,0 ms |
| Atraso das outras conversas com 4 objetivos gravando 1 MB sem parar | 126 ms (203; pior 252) | 134 ms (622; pior 633) |
| Heap no pico desse teste | 71 MB | 75 MB |

- Nenhum erro de isolamento nas 100 gravações simultâneas, com outro processo gravando no mesmo banco.
- Os cerca de 130 MB de texto do teste ocuparam 18 MB no banco (146 MB sem comprimir).
- A maior parte do tempo que resta é procurar credenciais, não o banco.
- O teste dos 4 objetivos é o pior caso montado de propósito: 100 MB em poucos segundos.
- **O que sobra:** a espera do disco a cada 4 MB escritos (0,2 a 0,4 s nesse servidor) vale para qualquer escrita do NewClaw e já existia. Este ADR só deixa de agravá-la.

## Relação com a limpeza do contexto (PR 5)

Este ADR resolve uma perda que já existe e se sustenta sozinho. O PR 5 depende dele para trocar um resultado antigo pela referência, mas tem ADR e métricas próprias.

**Este PR não reduz tokens por si.** O ganho possível é evitar a repetição de comandos; será medido, não prometido.

## Critérios de sucesso

| Situação | Esperado |
|---|---|
| Comando com 20 mil linhas | O agente recebe a prévia e acha uma linha do meio sem repetir o comando |
| Objetivo pausado para aprovação | A etapa seguinte lê o resultado inteiro de antes da pausa |
| NewClaw reiniciado no meio | A referência continua válida |
| Resultado com uma senha do cofre | O banco tem o marcador, nunca o valor |
| Falha ao gravar no banco | A ferramenta funciona, e a falta da cópia é declarada |
| Resultado vencido | O agente é informado de que venceu |
| 30 dias corridos sem uso | Nada é apagado |
| 7 dias de uso, com reinícios e tarefas agendadas no meio | Só os dias com mensagem ou aprovação de uma pessoa contam |
| Resultado consultado no 6º dia | A contagem não recomeça |
| Comando que passou de 1 MB | Guardado como incompleto, e a leitura diz isso |
| Chave de API desconhecida na saída | Ocultada, com a contagem na leitura |
| Duas conversas ao mesmo tempo | Nenhuma lê nem altera o resultado da outra |

A validação final é numa instância isolada, com modelo real, no Windows e no Linux.

## Riscos

- **O agente pode reler demais.** Reler custa entrada. A medição compara releituras com repetições evitadas.
- **Dado pessoal fica mais tempo no disco.** Páginas e e-mails lidos passam a ficar até o prazo da D3.
- **Escrita síncrona.** O `better-sqlite3` grava no mesmo processo que atende as conversas. Uma gravação longa para todas.

## Medições antes de concluir

Nas duas plataformas, contra a versão sem a mudança:

| Medida | Por quê |
|---|---|
| Tempo para mascarar e gravar 1 MB | É o maior resultado que o `exec_command` entrega |
| Atraso das outras conversas durante a gravação | A escrita é síncrona |
| Memória na gravação e na leitura | O serviço Linux roda com 256 MB de heap |
| Ler o meio e o fim de um resultado de 1 MB, e procurar nele | É o uso esperado |
| Ler depois de reiniciar | É a razão do ADR |
| Objetivos simultâneos gravando e lendo | Isolamento e disputa pelo banco |

Se 1 MB atrasar as outras conversas de forma perceptível, a gravação será dividida ou movida antes da entrega. Não se entrega com o gargalo anotado.

## Reversão

Desfazer a ligação em `comSegredos` volta ao comportamento anterior, com o corte declarado. A tabela pode ser esvaziada a qualquer momento: a referência passa a dizer que o resultado não existe, e o agente refaz a consulta.
