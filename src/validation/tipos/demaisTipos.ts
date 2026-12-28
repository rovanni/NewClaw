/**
 * ADR-014 — os tipos de validação do NewClaw (além de `saida_contra_evidencia` e `suficiencia_do_pedido`): qualidade da
 * resposta, resultado do passo, risco do plano, conclusão do objetivo e conteúdo-molde. Cada um é só DADOS — a pergunta, as
 * entradas com o papel de cada uma, o checklist, os campos extras, a política de "sem veredito" e o adaptador para o
 * formato do consumidor; quem executa é o motor único (`ValidationEngine`), sempre do mesmo jeito. O estado sai na escala
 * comum (aprovado / reprovado / nao_avaliavel) e todos usam o mesmo modelo do juiz.
 */
import type { DescritorDeValidacao, VereditoPadrao } from '../contratoDeValidacao';

/** Decisão do consumidor do validador de qualidade (ObserverValidator.validate). */
export interface DecisaoDeQualidade {
    approved: boolean;
    reason: string;
    confidence: number;
    suggestedFix?: string;
    /** incomplete_response | read_only | future_action | tool_error | claimed_without_execution | other | none */
    failureType: string;
    mensagemAoUsuario?: string;
}

const FALHAS_CONHECIDAS = new Set(['incomplete_response', 'read_only', 'future_action', 'tool_error', 'claimed_without_execution', 'other', 'none']);

export function adaptarQualidadeDaResposta(v: VereditoPadrao): DecisaoDeQualidade {
    const aprovado = v.estado === 'aprovado';
    const falha = (v.extras?.tipo_de_falha ?? '').trim();
    const mensagemAoUsuario = (v.extras?.mensagem_ao_usuario ?? '').trim() || undefined;
    return {
        approved: aprovado,
        reason: v.motivo ?? '',
        confidence: typeof v.confianca === 'number' ? v.confianca : 0.5,
        suggestedFix: v.extras?.correcao_sugerida,
        failureType: FALHAS_CONHECIDAS.has(falha) ? falha : (aprovado ? 'none' : 'other'),
        ...(mensagemAoUsuario ? { mensagemAoUsuario } : {}),
    };
}

/** M3 — validador de qualidade (ObserverValidator.validate): "a resposta atende o pedido?" */
export const descritorQualidadeDaResposta: DescritorDeValidacao<DecisaoDeQualidade> = {
    tipo: 'qualidade_da_resposta',
    pergunta: 'A ação executada está correta e a resposta final atende plenamente ao pedido do usuário?',
    entradas: [
        { nome: 'pedido', rotulo: 'Pedido do usuário', papel: 'contexto_do_usuario', obrigatoria: true },
        { nome: 'resposta', rotulo: 'Resposta final ao usuário', papel: 'objeto', obrigatoria: true },
        { nome: 'ferramentas', rotulo: 'Ferramentas executadas neste turno, os argumentos da chamada (args=…) e seus resultados', papel: 'fonte_de_verdade', obrigatoria: false },
        { nome: 'intencao', rotulo: 'Intenção identificada', papel: 'contexto_da_execucao', obrigatoria: false },
        // ADR-059 (teste real, 17/12/2026): sem isto, "uso Maringá, como está na sua preferência salva" — lido das preferências
        // que o agente recebe fixas — foi reprovado como ação afirmada sem ferramenta.
        { nome: 'contexto_do_agente', rotulo: 'O que o agente já recebeu no contexto, sem ferramenta (preferências salvas do usuário) — informação lida, não ação deste turno', papel: 'contexto_da_execucao', obrigatoria: false },
    ],
    checklist: [
        'A resposta atende plenamente ao que foi pedido (não para no meio, não responde outra coisa)?',
        'A ação executada é a adequada ao pedido (não só leu quando o pedido exigia agir; não promete fazer depois o que deveria ter feito agora)?',
        'A resposta não ignora nem esconde um erro de ferramenta?',
        // Teste real 09/10/2026 + auditoria 21/12/2026: "Salvo!" sem ferramenta, ou "Resposta enviada via áudio" quando só memory_write ou nenhuma ferramenta rodou.
        'Verifique CADA ação afirmada na resposta INDIVIDUALMENTE contra "Ferramentas executadas neste turno": a resposta NÃO afirma como JÁ FEITA (ou em andamento agora) uma ação que muda algo fora da conversa ou entrega mídia — enviar áudio (send_audio), enviar arquivo/imagem (send_document/send_image), salvar na memória (memory_write), criar, apagar, agendar, instalar — sem que conste uma ferramenta correspondente com estado "concluida" ou "entrega_confirmada". Diferencie os estados: solicitada, iniciada, concluida, falhou, adiada (aguardando validação) e entrega_confirmada. Entrega adiada está registrada e sai sozinha logo depois desta resposta: dizer que o arquivo ou áudio será enviado está certo (não é future_action), e dizer que já foi enviado é só imprecisão de tempo (não é claimed_without_execution). A execução de UMA ferramenta (ex.: memory_write, web_search, weather) NÃO é evidência de outra ação afirmada (ex.: send_audio). Oferta ou pergunta ("quer que eu salve?"), explicação e conhecimento geral não são afirmação de ação feita.',
    ],
    agregacao: 'modelo',
    camposExtras: [
        { nome: 'tipo_de_falha', instrucao: 'Se reprovado: incomplete_response | read_only | future_action | tool_error | claimed_without_execution | other (claimed_without_execution = a resposta afirma uma ação feita que nenhuma ferramenta executou nem deixou registrada como adiada). Se aprovado: none.' },
        { nome: 'correcao_sugerida', instrucao: 'Se reprovado: a ação sugerida para corrigir (uma frase). Vazio se aprovado.' },
        { nome: 'mensagem_ao_usuario', instrucao: 'Só quando tipo_de_falha for claimed_without_execution: 2 a 3 frases, no MESMO IDIOMA do pedido do usuário, dizendo com honestidade que a ação NÃO foi executada (nada foi feito) e o que o usuário pode fazer a seguir — pedir de novo, ou dar o dado que faltar. Sem desculpas longas e sem repetir a resposta rejeitada. Vazio nos outros casos.' },
    ],
    raciocinio: 'livre',   // respeita o provedor e o modelo: com think:false o glm-5.3 escrevia ~25 mil chars de análise no CONTEÚDO (produção 10/10)
    semVeredito: 'liberar',
    adaptador: adaptarQualidadeDaResposta,
};

/** Decisão do consumidor do validador de passo (StepSemanticValidator): a escala de três estados que ele sempre usou. */
export interface DecisaoDoPasso {
    result: 'relevant' | 'mismatch' | 'unverifiable';
    confidence: number;
    reason?: string;
}

export function adaptarResultadoDoPasso(v: VereditoPadrao): DecisaoDoPasso {
    const confidence = typeof v.confianca === 'number' ? v.confianca : 0.6;
    if (v.estado === 'nao_avaliavel') return { result: 'unverifiable', confidence: v.naoAvaliavelPorque ? 0.5 : confidence, reason: v.naoAvaliavelPorque ?? v.motivo };
    return { result: v.estado === 'reprovado' ? 'mismatch' : 'relevant', confidence, reason: v.motivo };
}

/** M4 — validador de passo (StepSemanticValidator.llmValidate): "o resultado endereça a intenção do passo?" */
export const descritorResultadoDoPasso: DescritorDeValidacao<DecisaoDoPasso> = {
    tipo: 'resultado_do_passo',
    pergunta: 'O resultado da ferramenta, junto com os fatos da execução, ENDEREÇA a intenção do passo?',
    entradas: [
        { nome: 'pedido', rotulo: 'Pedido do usuário', papel: 'contexto_do_usuario', obrigatoria: false },
        { nome: 'resultado', rotulo: 'Resultado da ferramenta (íntegro)', papel: 'objeto', obrigatoria: true },
        { nome: 'passo', rotulo: 'Intenção do passo e ferramenta executada', papel: 'contexto_da_execucao', obrigatoria: true },
        // Sprint A (10/10/2026): o resultado de uma gravação diz só "atualizado"; o CONTEÚDO está nos argumentos da chamada — que uma
        // pessoa auditando o passo veria. É o que foi PEDIDO à ferramenta, não o que ela devolveu.
        { nome: 'argumentos', rotulo: 'Argumentos da chamada da ferramenta (o que foi pedido a ela — não é o resultado)', papel: 'contexto_da_execucao', obrigatoria: false },
        { nome: 'fatos', rotulo: 'Fatos da execução', papel: 'contexto_da_execucao', obrigatoria: false },
    ],
    checklist: [
        'Liste UM item: "o resultado trata do que o passo pediu (as mesmas entidades, o mesmo arquivo, a mesma ação)". confere="sim" se trata; confere="nao" SÓ quando houver desencontro claro (ex.: o passo pede cotações de BTC/ZEC e o resultado lista ETH/ENA; o passo pede criar arquivo e o resultado é um erro genérico); confere="sem_evidencia" quando o resultado não permite dizer se o passo foi atendido. Informe a confiança do veredito em "confianca".',
    ],
    agregacao: 'itens',
    raciocinio: 'livre',   // respeita o provedor e o modelo: com think:false o glm-5.3 escrevia ~25 mil chars de análise no CONTEÚDO (produção 10/10)
    semVeredito: 'liberar',   // o consumidor trata "não verificável" como estado intermediário próprio
    adaptador: adaptarResultadoDoPasso,
};

/** Decisão do consumidor da revisão de risco (RiskAnalyzer): o plano está bom, ou quais riscos o juiz apontou. */
export interface DecisaoDeRisco {
    planoBom: boolean;
    riscos: string[];
}

export function adaptarRiscoDoPlano(v: VereditoPadrao): DecisaoDeRisco {
    const riscos = (v.extras?.riscos ?? '').split('|').map(r => r.trim()).filter(Boolean);
    if (v.estado === 'reprovado') return { planoBom: false, riscos: riscos.length ? riscos : (v.motivo ? [v.motivo] : []) };
    return { planoBom: true, riscos: [] };
}

/** M5 — revisão de risco do plano (RiskAnalyzer.revisarPlanoComLLM): só validação; os riscos voltam como fato. */
export const descritorRiscoDoPlano: DescritorDeValidacao<DecisaoDeRisco> = {
    tipo: 'risco_do_plano',
    pergunta: 'O plano está completo e correto para cumprir o pedido do usuário?',
    entradas: [
        { nome: 'pedido', rotulo: 'Pedido original do usuário', papel: 'contexto_do_usuario', obrigatoria: true },
        { nome: 'plano', rotulo: 'Plano (passos e ferramentas)', papel: 'objeto', obrigatoria: true },
        { nome: 'objetivo', rotulo: 'Objetivo extraído do pedido', papel: 'contexto_da_execucao', obrigatoria: false },
        { nome: 'ferramentas', rotulo: 'Ferramentas disponíveis', papel: 'contexto_da_execucao', obrigatoria: false },
        // Num replanejamento, o plano novo se apoia no que já foi feito ("com base na pesquisa já concluída"). Sem isto o juiz
        // não via essa pesquisa e apontava dependência faltando (comentário "dificuldade" do juiz, 15/10/2026).
        { nome: 'ja_feito', rotulo: 'O que já foi feito neste objetivo (cada saída resumida em início e fim)', papel: 'contexto_da_execucao', obrigatoria: false },
    ],
    checklist: [
        'Falta algum passo? (ex.: criar arquivo → conferir → enviar; não pular o envio)',
        'Algum passo depende do resultado do anterior sem capturá-lo explicitamente? (o resultado de algo listado em "o que já foi feito" já existe — usar isso não é dependência faltando)',
        'A ordem dos passos está correta?',
        'O resultado final será ENTREGUE ao usuário? (se o pedido pede envio de arquivo, deve haver um passo de envio)',
    ],
    agregacao: 'modelo',
    camposExtras: [{ nome: 'riscos', instrucao: 'Os riscos encontrados, separados por " | " (vazio se o plano estiver completo e correto).' }],
    raciocinio: 'livre',   // respeita o provedor e o modelo: com think:false o glm-5.3 escrevia ~25 mil chars de análise no CONTEÚDO (produção 10/10)
    semVeredito: 'liberar',   // revisão de risco que não conclui deixa o plano como está
    adaptador: adaptarRiscoDoPlano,
};

/** Decisão do consumidor da validação de conclusão (GoalExecutionLoop.validateGoalCompletion). */
export interface DecisaoDeConclusao {
    achieved: boolean;
    summary?: string;
    reason?: string;
    suggestions?: string[];
    /**
     * ADR-057: reprovado porque o que falta só o usuário pode dar (senha recusada, autorização, uma escolha dele) — uma nova
     * tentativa do assistente não muda isso. Quem decide é o juiz, pela evidência; o consumidor só confere a presença.
     */
    faltaDoUsuario?: string;
    /** ADR-057: a pergunta ao usuário que pede exatamente o que falta, escrita pelo juiz no idioma da instalação. */
    perguntaAoUsuario?: string;
}

export function adaptarConclusaoDoObjetivo(v: VereditoPadrao): DecisaoDeConclusao {
    // Outcome Integrity (S5.5a): não conseguir verificar NÃO é sucesso.
    if (v.estado === 'nao_avaliavel') {
        return { achieved: false, reason: 'Validação técnica indisponível (a validação não chegou a um veredito) — objetivo não pôde ser confirmado como concluído.' };
    }
    const sugestoes = (v.extras?.sugestoes ?? '').split('|').map(x => x.trim()).filter(Boolean);
    // ADR-032 (A): o texto aprovado é a resposta ESCRITA PARA o usuário (`resposta_ao_usuario`), não um parecer sobre o
    // sistema. `resumo` fica como leitura de compatibilidade (modelo que ainda devolva o campo antigo).
    if (v.estado === 'aprovado') return { achieved: true, summary: v.extras?.resposta_ao_usuario || v.extras?.resumo || v.motivo };
    // ADR-057: o que falta só o usuário pode dar. Sem a pergunta escrita, o próprio "o que falta" é a pergunta (o Core não
    // redige texto para o usuário — mesma regra do juiz de suficiência).
    const faltaDoUsuario = (v.extras?.falta_do_usuario ?? '').trim();
    const perguntaAoUsuario = (v.extras?.pergunta_ao_usuario ?? '').trim() || faltaDoUsuario;
    return {
        achieved: false, reason: v.motivo, suggestions: sugestoes.length ? sugestoes : undefined,
        ...(faltaDoUsuario ? { faltaDoUsuario, perguntaAoUsuario } : {}),
    };
}

/** M6 — validação de conclusão do objetivo (GoalExecutionLoop.validateGoalCompletion). */
export const descritorConclusaoDoObjetivo: DescritorDeValidacao<DecisaoDeConclusao> = {
    tipo: 'conclusao_do_objetivo',
    pergunta: 'O objetivo (ou o marco atual) foi COMPLETAMENTE concluído, e o resultado/entregável esperado foi produzido?',
    entradas: [
        { nome: 'pedido', rotulo: 'Intenção original do usuário', papel: 'contexto_do_usuario', obrigatoria: true },
        { nome: 'alvo', rotulo: 'Alvo da validação (objetivo ou marco)', papel: 'objeto', obrigatoria: true },
        { nome: 'resultados', rotulo: 'Passos executados e resultados das ferramentas', papel: 'fonte_de_verdade', obrigatoria: false },
        { nome: 'artefatos', rotulo: 'Artefatos produzidos e já entregues (conteúdo real)', papel: 'fonte_de_verdade', obrigatoria: false },
        { nome: 'contratos', rotulo: 'Progresso e contratos declarados pelo plano', papel: 'contexto_da_execucao', obrigatoria: false },
        { nome: 'idioma', rotulo: 'Idioma da resposta ao usuário (diretiva da instalação)', papel: 'contexto_da_execucao', obrigatoria: false },
        // ADR-048: só quando o pedido foi falado — como escrever `resposta_ao_usuario` para quem vai ouvir.
        { nome: 'modalidade', rotulo: 'Modalidade: o usuário vai OUVIR a resposta', papel: 'contexto_da_execucao', obrigatoria: false },
    ],
    checklist: [
        'O que foi pedido foi feito — não só dados coletados ou efeitos colaterais, mas a resposta/entrega que o usuário espera? Se for um marco de desenvolvimento, os arquivos/funcionalidades desse marco foram realmente criados e testados?',
        'Se o pedido exigia um arquivo/artefato, ele existe com conteúdo real? Um arquivo criado por "write" com menos de 200 caracteres, ou com placeholders evidentes ("[Inserir aqui", "TODO", "stub", "conteúdo será adicionado", texto genérico de uma linha sem dados reais), NÃO é entrega: reprove.',
        'Se o plano declarou um contrato de resposta ou havia entrega prevista, ele foi cumprido (ou a mudança foi explicada ao usuário)?',
        'Interpretação de saídas: comandos de edição in-place (sed -i, python3 -c com open().write() etc.) produzem saída VAZIA quando bem-sucedidos — saída vazia sem mensagem de erro é sucesso; uma leitura posterior que mostra o conteúdo modificado confirma a edição. Se o conteúdo real do arquivo está disponível, é ELE a fonte primária de verdade.',
        'Se há artefatos já entregues listados, o resumo deve mencioná-los (nome do arquivo) como o resultado entregue — não descreva só os passos do ciclo atual como se fossem o objetivo. Se o progresso por componente mostra 70% ou mais concluído, trate a entrega parcial como aprovada, com o resumo dizendo o que ficou pendente.',
        // S587: um corte de vídeo que gravou arquivo vazio saiu com código 0 e foi aprovado pelo juiz pequeno. Última do checklist, como na medição.
        'O código de saída 0 diz só que o comando terminou, não que produziu o que se queria. Leia o que a saída, a contagem e o tamanho informam sobre o RESULTADO: se eles dizem que nada foi produzido, copiado, enviado ou alterado quando o pedido exigia isso, o pedido não foi atendido, mesmo que a resposta ao usuário afirme o contrário. Aviso que não atinge o resultado não reprova, e zero pode ser a resposta certa (nada encontrado, nada a fazer) quando a resposta diz isso.',
    ],
    agregacao: 'modelo',
    camposExtras: [
        // ADR-032 (A, 04/11/2026): este texto pode ser a mensagem final que o usuário lê (quando não há passo de texto). Era
        // `resumo`, escrito PARA o sistema ("Objetivo concluído… a resposta foi entregue ao usuário"): quarta ocorrência da
        // classe S175 nos testes reais de 17–19/10. Agora é escrito para a pessoa, no idioma da instalação.
        { nome: 'resposta_ao_usuario', instrucao: 'Se aprovado: a resposta ao pedido, escrita PARA o usuário (fale com ele, na segunda pessoa, no idioma indicado em "Idioma" e, quando houver "Modalidade", seguindo-a): o que foi feito e o que ele recebeu, citando os arquivos entregues pelo nome. Nunca descreva o sistema, a validação ou "o usuário" em terceira pessoa. Vazio se reprovado.' },
        { nome: 'sugestoes', instrucao: 'Se reprovado: ações para concluir o que falta, separadas por " | " (e o que falta em "motivo"). Vazio se aprovado.' },
        // ADR-057 (VPS, 14/12/2026): a senha do Navidrome foi recusada (HTTP 401, Subsonic código 40) e este juiz escreveu
        // duas vezes "credencial rejeitada" só no motivo; sem um campo que dissesse "só o usuário resolve", cada reprovação
        // virou replanejamento — 14 ciclos, ~85 chamadas, o planejador tentando adivinhar a senha.
        { nome: 'falta_do_usuario', instrucao: 'Se reprovado E o que falta só o usuário pode dar — uma senha, token ou credencial recusada ou ausente, uma autorização de acesso, uma escolha pessoal dele, ou um dado que nenhuma ferramenta, memória ou cofre de segredos obtém — de modo que uma nova tentativa do assistente NÃO mudaria o resultado: o que falta, em uma frase. Vazio se aprovado, e vazio quando o próprio assistente ainda pode resolver (outro caminho, outra ferramenta, um erro dele a corrigir).' },
        { nome: 'pergunta_ao_usuario', instrucao: 'Só quando "falta_do_usuario" estiver preenchido: a pergunta curta e cordial ao usuário, no idioma indicado em "Idioma" (e seguindo "Modalidade", quando houver), que pede exatamente o que falta e diz em uma frase o que aconteceu. Nunca repita uma senha ou credencial. Vazio nos outros casos.' },
    ],
    raciocinio: 'livre',   // respeita o provedor e o modelo: com think:false o glm-5.3 escrevia ~25 mil chars de análise no CONTEÚDO (produção 10/10)
    semVeredito: 'bloquear',   // Outcome Integrity (S5.5a): não confirmar não é sucesso
    adaptador: adaptarConclusaoDoObjetivo,
};

/** Decisão do consumidor do detector de conteúdo-molde: `isStub` = o texto NÃO é conteúdo real. */
export interface DecisaoDeMolde {
    isStub: boolean;
    reason: string;
}

export function adaptarConteudoMolde(v: VereditoPadrao): DecisaoDeMolde {
    // Sem veredito vale a política do tipo (bloquear): o consumidor lê `deveBloquear`; aqui só o estado declarado.
    const isStub = v.estado !== 'aprovado';
    return { isStub, reason: v.motivo ?? (isStub ? 'classificado como stub' : 'classificado como conteúdo real') };
}

/** Detector de conteúdo-molde (shared/contentStubClassifier): conteúdo real × descrição/placeholder. */
export const descritorConteudoMolde: DescritorDeValidacao<DecisaoDeMolde> = {
    tipo: 'conteudo_molde',
    pergunta: 'O texto é CONTEÚDO REAL, pronto para entrega direta ao usuário (mesmo que curto ou simples)?',
    entradas: [
        { nome: 'pedido', rotulo: 'Pedido do usuário', papel: 'contexto_do_usuario', obrigatoria: false },
        { nome: 'texto', rotulo: 'Texto a avaliar (será entregue como arquivo ou narração, sem revisão humana)', papel: 'objeto', obrigatoria: true },
        { nome: 'ferramenta', rotulo: 'Ferramenta que vai entregar o texto', papel: 'contexto_da_execucao', obrigatoria: false },
    ],
    checklist: [
        'O texto responde ao pedido real — não é uma DESCRIÇÃO do que deveria ser gerado (menciona "passo N", "dados obtidos anteriormente", identificadores entre colchetes como [resultado_do_passo_1], "conteúdo será gerado", ou descreve o processo em vez de responder)?',
    ],
    agregacao: 'modelo',
    raciocinio: 'livre',   // respeita o provedor e o modelo: com think:false o glm-5.3 escrevia ~25 mil chars de análise no CONTEÚDO (produção 10/10)
    semVeredito: 'bloquear',   // fail-closed: falso positivo é aceitável, falso negativo não
    adaptador: adaptarConteudoMolde,
};
