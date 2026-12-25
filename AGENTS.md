@docs/DIRETRIZ_ARQUITETURA_2026-07-13.md
@docs/ARCHITECTURE.md
@docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md
@docs/ARCHITECTURE/TRATAMENTO_DE_DEFEITOS.md

# Instruções adicionais para o trabalho neste projeto

1. **Rastrear os acontecimentos pelos logs.** Ao investigar um problema, correlacione os registros por data e horário no log de auditoria local `NewClaw\logs\newclaw-audit.log` dentro do perfil do usuário (por exemplo, `%USERPROFILE%\NewClaw\logs\newclaw-audit.log` no Windows). Não inclua caminhos de perfil pessoal nos arquivos do projeto. Trate logs como evidência e verifique sua disponibilidade antes de depender deles.

2. **Corrigir em função do objetivo do usuário.** Investigue a causa do problema e corrija-o considerando como o NewClaw pode cumprir o objetivo solicitado pelo usuário, em vez de apenas mascarar o sintoma observado.

3. **Preservar compatibilidade multiplataforma e multilíngue.** O NewClaw é um projeto Open Source destinado a Windows, Linux e macOS, com suporte a português, inglês e espanhol. Evite soluções específicas de uma máquina, sistema operacional, idioma ou configuração quando não forem parte comprovada dos requisitos. Prefira soluções holísticas que respeitem a arquitetura e os contratos existentes.

4. **Proteger dados sensíveis.** Não inclua dados pessoais, credenciais, caminhos privados ou outros segredos da mantenedora no código, nos testes, na documentação ou nos arquivos publicados do NewClaw. Use exemplos genéricos e mecanismos apropriados de configuração.

5. **Basear mudanças em evidências concretas.** Faça correções sustentadas por evidências verificáveis, como logs, código, reproduções ou documentação pertinente. Distinga fatos observados de hipóteses e não altere comportamento sem justificativa ligada ao problema investigado.

6. **Verificar regressões e o fluxo completo de navegação.** Após cada modificação, verifique as regressões pertinentes e percorra a navegação como uma pessoa usuária iniciante, seguindo o fluxo completo desde o início até o resultado, sem pular etapas. Informe o que foi verificado e quaisquer limitações do ambiente. Não afirme que verificações foram feitas se não foram executadas.

    A suíte de regressão completa leva mais de meia hora; por isso:

    - **Durante o trabalho:** `npm run test:regression:afetados` — roda só os testes afetados pelas mudanças desde que a branch saiu de `origin/main` (commits, alterações não commitadas e arquivos novos). A seleção é conservadora e mostra o motivo de cada teste escolhido (ver `docs/testes/TESTES_AFETADOS.md`).
    - **Suíte completa (`npm run test:regression`):** roda no CI a cada push no `main`, logo depois do merge; em todo PR o CI roda os afetados, em Windows e Ubuntu (decisão da operadora, 30/10/2026). Confira o resultado do `main` depois do merge. O resultado dos afetados nunca pode ser relatado como "suíte verde" — o relatório diz `modo: "afetados"`.
    - **Sempre que fizer uma correção, utilizar as skills de validação pertinentes** antes de declarar concluído ou enviar ao GitHub:
      - **Revisão do diff (`/review` / `/code-review`):** aplicar o checklist de revisão pré-landing (duas passadas + *Fix-First*) sobre o diff completo para capturar regressões sutis, casos de borda e desvios de contrato.
      - **Validação em instância isolada real (`verify` — `.agents/skills/verify/SKILL.md` / `.claude/skills/verify/SKILL.md`):** subir instância isolada com LLM, banco, workspace e porta separados conforme a Etapa 4 da Validação Progressiva (`docs/DIRETRIZ_ARQUITETURA_2026-07-13.md`).
      - **Investigação de falhas (`/investigate`):** usar quando um teste real ou de regressão falhar.
      - **Auditoria de segurança (`security-audit` — `.claude/skills/security-audit/SKILL.md`):** usar quando a mudança tocar autenticação, rede, SQL, IPC, execução shell ou fronteira de confiança.
      - Ler sempre o `SKILL.md` ou checklist real antes de executar, sem presumir procedimentos, e registrar no relatório quais skills foram aplicadas e eventuais limitações do ambiente.

7. **Consultar os alertas de segurança do GitHub.** Ao trabalhar neste projeto, verifique os problemas reportados em [GitHub Security do NewClaw](https://github.com/rovanni/NewClaw/security) e considere os alertas relevantes para a mudança investigada.

8. **Determinar quem decide e com quais informações.** Antes de escolher mecanismo para uma decisão, siga a diretriz **Responsabilidade antes do Mecanismo** (`docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`): determinismo valida aspectos objetivos e estruturais; interpretação semântica cabe ao LLM ou componente semântico apropriado, sem regex ou heurísticas como substitutos. Para qualquer decisão delegada a um LLM, aplique **Informação Completa para Decidir** (`docs/ARCHITECTURE/INFORMACAO_COMPLETA_PARA_DECIDIR.md`): forneça as informações necessárias para a decisão, torne lacunas explícitas e não espere que o modelo infira contexto que não recebeu.

9. **Manter uma única fonte autoritativa de conhecimento (ARCH).** Aplique os critérios de **Quando Extrair Duplicação** (`docs/ARCHITECTURE/QUANDO_EXTRAIR_DUPLICACAO.md`) para decidir quando conhecimento compartilhado precisa de uma representação autoritativa e quando duplicação independente deve permanecer.
10. **Conduzir investigações que cruzam camadas como uma única campanha.** Quando um problema atravessar mais de uma camada arquitetural, investigue-o de ponta a ponta como uma campanha única, com etapas internas e sequenciais:

    1. Mapeie o fluxo completo da entrada até a saída e defina as sprints necessárias para investigar o problema inteiro.
    2. Trate as sprints como etapas da mesma campanha, não como investigações independentes nem checkpoints de aprovação.
    3. Incorpore novas descobertas relacionadas ao problema original à sprint adequada ou a uma nova sprint da mesma campanha; não inicie outra campanha para fragmentar o mesmo problema.
    4. Execute todas as sprints aplicáveis sem pedir confirmação entre elas e apresente uma única conclusão consolidada ao final.
    5. Registre problemas que não pertençam ao problema original como **fora do escopo**, sem desviar a campanha, e dê destino a cada um (Regra 13).
    6. Não tome decisões arquiteturais sem evidências. Se uma decisão depender do julgamento do usuário, conclua as análises possíveis, registre evidências, alternativas e riscos, marque-a como **pendente** e apresente-a na conclusão consolidada.

    O objetivo é investigar profundamente o problema inteiro, organizar e executar o trabalho em etapas internas sem fragmentar a campanha nem substituir decisões desconhecidas por hipóteses, e entregar uma única conclusão consolidada.

11. **Medir o ambiente; nunca escrever receitas no código.** Conhecimento sobre o ambiente de execução — sistema operacional, versões (PowerShell, Python, distribuição…), shell, programas instalados, janela de contexto do modelo, comandos de instalação — não entra no código como regra ou dica fixa ("o PowerShell 5.1 não aceita &&", "instale com apt-get", "use pdftotext"). A receita envelhece quando as versões mudam, fica errada em outra máquina e engana duas vezes: o agente a segue e o juiz a toma como verdade.

    - **Medir em vez de supor.** O código só sabe perguntar ao sistema: consultas guardadas como dados (ex.: `src/shared/sondasDoAmbiente.json`), executadas por um executor genérico, sem LLM; as respostas vão para o agente e para os juízes, que deduzem o que cada versão aceita. Limites também derivam de medição (ex.: o teto do prompt do juiz e o contexto do agente vêm da janela real do modelo); um padrão conservador só vale quando não há medição, e é declarado como tal.
    - **Mensagens de erro relatam fatos.** Dizem o que foi tentado e o que cada tentativa respondeu; não prescrevem como instalar ou contornar. Se apontarem um caminho, que seja uma ferramenta do próprio NewClaw (ex.: `read_document`), nunca um programa externo que pode não existir na máquina.

    Evidência (15/10/2026): o erro da ferramenta `read` para PDF dizia "use exec_command com pdftotext ou pandoc". Num Windows sem `pdftotext`, o agente não leu o calendário — e o juiz de qualidade, ao reprovar a resposta, repetiu a mesma dica errada como se fosse fato.

12. **Reutilizar antes de criar (ARCH-REUSE-001).** Siga a diretriz **Reutilização Antes da Criação** (`docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`): nenhum agente deve criar um novo componente, serviço, módulo, mecanismo, abstração ou sistema para resolver um problema sem antes investigar as soluções existentes no repositório e avaliar sua adequação. A novidade isolada não constitui justificativa técnica.

    - **Ordem de preferência:**
      1. Reutilizar uma solução existente e validada.
      2. Adaptar uma solução existente quando necessário.
      3. Refatorar ou substituir uma implementação inadequada, mediante justificativa técnica.
      4. Desenvolver uma solução nova apenas quando as alternativas forem insuficientes ou quando uma alternativa superior for demonstrada por evidências verificáveis (testes, benchmarks ou análise de complexidade).
    - **Investigação e proteção contra duplicação:** Investigue o código existente, serviços, módulos, histórico de alterações e documentação arquitetural antes de implementar. Não crie componentes ou abstrações apenas para contornar dificuldades locais quando uma solução existente puder resolver com menor complexidade.
    - **Registro da decisão:** Toda decisão de alteração relevante deve registrar o problema, as soluções existentes investigadas, as alternativas consideradas, a justificativa da escolha e as evidências.

    *Princípio:* Investigue antes de criar. Reutilize antes de duplicar. Adapte antes de substituir. Demonstre antes de declarar superioridade. Documente para que o próximo agente não precise começar do zero.

13. **Tratar todo defeito encontrado.** Siga a diretriz **Tratamento de Defeitos** (`docs/ARCHITECTURE/TRATAMENTO_DE_DEFEITOS.md`): todo defeito é investigado, de qualquer gravidade; a causa raiz é corrigida na origem; adiar exige motivo técnico e plano; teste ignorado, falha ou cenário não executado nunca é relatado como aprovado.
