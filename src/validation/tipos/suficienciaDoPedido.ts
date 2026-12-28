/**
 * Tipo de validação `suficiencia_do_pedido` (ADR-015) — "o pedido traz, por si ou pela memória, todos os dados do
 * usuário que a ação exige?". Roda logo depois da pergunta, antes de qualquer ferramenta.
 *
 * Só dados (ADR-014): a pergunta, as entradas com papel, o checklist, a citação conferida pelo motor e o campo extra
 * com a pergunta ao usuário. Nenhuma lógica de domínio aqui além do adaptador, que traduz o veredito para a decisão
 * do consumidor (seguir ou perguntar).
 */
import type { DescritorDeValidacao, VereditoPadrao } from '../contratoDeValidacao';

/** Decisão para o consumidor (GoalOrchestrator). */
export interface DecisaoDeSuficiencia {
    /**
     * `seguir`: nada falta, ou falta e a memória respondeu (com a origem conferida).
     * `perguntar`: falta um dado e ninguém o tem — ou a origem citada não existe nas fontes.
     * `sem_veredito`: o motor não chegou a um veredito por infraestrutura (prazo, modelo fora) — não bloqueia (ADR-015).
     */
    acao: 'seguir' | 'perguntar' | 'sem_veredito';
    /** Escrita pelo modelo, no idioma do pedido. */
    pergunta?: string;
    /** Dados que faltam (ou cuja origem citada não foi encontrada). */
    faltando: string[];
    /** Dados resolvidos, com o valor e o trecho literal de onde vieram. */
    resolvidos: Array<{ dado: string; valor?: string; trecho?: string }>;
    motivo?: string;
    /**
     * ADR-029: o pedido reescrito para ser entendido SEM a conversa ("Pode fazer?" → "Criar a versão estilo CamScanner em
     * Rust e HTML…"). O padrão "standalone question" da LangChain/LlamaIndex, na chamada que já resolve o referente. Vira
     * `goal.objective`; ausente quando o modelo não o escreveu ou sem veredito — aí vale o texto do pedido, como antes.
     */
    pedidoCompleto?: string;
}

export const TIPO_SUFICIENCIA_DO_PEDIDO = 'suficiencia_do_pedido';

export function adaptarSuficiencia(v: VereditoPadrao): DecisaoDeSuficiencia {
    const faltando = v.itens.filter(i => i.confere === 'nao' || i.confere === 'sem_evidencia').map(i => i.item);
    const resolvidos = v.itens.filter(i => i.confere === 'sim').map(i => ({ dado: i.item, valor: i.evidencia, trecho: i.trecho }));
    const pergunta = v.extras?.pergunta_ao_usuario;
    // Sem veredito do modelo por infraestrutura (entrada ausente, teto, prazo, saída inválida): não bloqueia.
    if (v.estado === 'nao_avaliavel' && v.naoAvaliavelPorque) {
        return { acao: 'sem_veredito', faltando, resolvidos, motivo: v.naoAvaliavelPorque };
    }
    // Falta dado (nao) ou a origem citada não existe (sem_evidencia, posto pela pré-verificação): pergunta obrigatória.
    if (faltando.length > 0) return { acao: 'perguntar', pergunta, faltando, resolvidos, motivo: v.motivo };
    const pedidoCompleto = (v.extras?.pedido_completo ?? '').trim();
    return { acao: 'seguir', faltando, resolvidos, motivo: v.motivo, ...(pedidoCompleto ? { pedidoCompleto } : {}) };
}

export const descritorSuficienciaDoPedido: DescritorDeValidacao<DecisaoDeSuficiencia> = {
    tipo: TIPO_SUFICIENCIA_DO_PEDIDO,
    pergunta: 'O pedido do usuário traz — por si mesmo, pelas preferências salvas, pela memória ou pela conversa (recente ou mais antiga) — todos os dados específicos do usuário que a ação pedida exige?',
    entradas: [
        { nome: 'pedido', rotulo: 'Pedido do usuário', papel: 'objeto', obrigatoria: true },
        { nome: 'preferencias', rotulo: 'Preferências salvas do usuário', papel: 'fonte_de_verdade', obrigatoria: false },
        { nome: 'memoria', rotulo: 'Memória do usuário próxima do pedido', papel: 'fonte_de_verdade', obrigatoria: false },
        { nome: 'conversa', rotulo: 'Conversa recente (antes deste pedido)', papel: 'fonte_de_verdade', obrigatoria: false },
        // ADR-045 (D4, teste real 30/11/2026): "Pode passar os links dos vídeos do TikTok que eu te mandei ontem à noite?" virou
        // pergunta — os links estavam gravados, mas fora da conversa recente. Mesma ideia da memória próxima do pedido.
        { nome: 'conversa_anterior', rotulo: 'Mensagens mais antigas desta conversa que casam com as palavras do pedido (busca por texto; pode repetir trechos da conversa recente e o próprio pedido)', papel: 'fonte_de_verdade', obrigatoria: false },
        { nome: 'ferramentas', rotulo: 'Ferramentas disponíveis e os dados que cada uma exige', papel: 'contexto_da_execucao', obrigatoria: false },
        // 14/10/2026: o mesmo pedido ("alguma novidade no meu e-mail?") foi reprovado no Windows e aprovado no Linux — mesmo
        // modelo, memória vazia nas duas. A skill gmail-himalaya existia nas duas, mas o juiz não a via e precisou adivinhar
        // se o acesso ao e-mail estava configurado (Informação Completa para Decidir).
        { nome: 'skills', rotulo: 'Skills instaladas — procedimentos que o assistente já sabe executar (nome: descrição)', papel: 'contexto_da_execucao', obrigatoria: false },
    ],
    checklist: [
        'Liste como itens SOMENTE os dados específicos do usuário que a ação pedida exige e que nenhuma ferramenta descobre sozinha — por exemplo: a cidade de uma previsão do tempo, qual arquivo editar, para quem enviar. NÃO liste o que as ferramentas obtêm (cotação, notícias, a previsão em si, o conteúdo de um arquivo já indicado), nem preferências de formato ou estilo.',
        // ADR-046 (D4, produção VPS 30/11/2026): "Me lembra de pagar o mercado pago dia 03/12/2026" não dizia a hora, e o
        // planejador escolheu 09:00 sozinho. Quando o lembrete dispara é dado de quem pede (Nunca Adivinhar).
        // ADR-049 (D1, teste real 08/12/2026): sem canal escolhido, o agente gravou "painel" sozinho a partir da recusa da
        // ferramenta. Por onde o aviso chega é escolha de quem pede, como a hora.
        'Lembrete, aviso ou agendamento: se as preferências salvas trazem "Canal dos avisos agendados: NÃO ESCOLHIDO", o canal por onde o aviso vai chegar é dado do usuário: liste-o como item, com confere="nao", e a pergunta ao usuário cita as opções escritas nessa preferência — a não ser que o pedido ou a conversa recente digam o canal ("me avisa no Telegram", "pode ser no painel"), aí confere="sim" com o trecho. Se a preferência traz um canal escolhido, não liste o canal.',
        'Lembrete, aviso ou agendamento: a data e a HORA em que ele deve disparar são dados do usuário. Se o pedido, as preferências salvas, a memória ou a conversa não trazem a hora escrita, liste a hora como item, com confere="nao" — nunca suponha um horário. "Todo dia às 8h", "amanhã às 15h" e "dia 03/12 às 10h" trazem a hora.',
        // Produção Windows 29/11/2026: "Memorize isso!" logo depois de uma resposta virou "O que exatamente você quer que eu
        // memorize?" — o juiz tinha a resposta inteira na conversa, mas listou "o conteúdo a memorizar" como dado faltante.
        // Nos assistentes atuais (ChatGPT `save_memories`, LangMem `manage_memory`, Mem0) quem escreve a memória é o próprio
        // agente, a partir da conversa; o usuário não é cobrado do texto.
        'Conteúdo que o próprio assistente escreve a partir do que já está escrito no pedido, na conversa recente ou na memória — o que memorizar, salvar, anotar, resumir, traduzir, reenviar ou transformar — NÃO é dado faltante do usuário: o assistente o redige na execução. Pedidos como "memorize", "salva isso", "guarda essa resposta", "anota o que você disse" têm como objeto o que está escrito na conversa recente; só liste esse conteúdo como item se a conversa recente não tiver nada que possa ser esse objeto.',
        // O mesmo juiz, 20/11/2026: "Atualmente só essas duas mesmo" — a mensagem anterior dizia "apenas de River (530) e Pi
        // (13)" — também virou pergunta. Pesquisa (Clarify When Necessary, 2023; When to Ask, When to Answer, 2026): perguntar
        // só enquanto há mais de uma candidata, e a pergunta nomeia as candidatas.
        'Referência à conversa ("isso", "essas duas", "o que você disse", "a resposta anterior") se resolve pelo que está escrito na conversa recente: confere="sim", com o trecho de onde vem. Partes de uma mesma mensagem não são candidatas diferentes — "isso" logo depois de uma resposta é essa resposta. Só marque confere="nao" quando houver DUAS OU MAIS candidatas diferentes escritas na conversa e nada no pedido indicar qual; nesse caso a pergunta ao usuário cita as candidatas para ele escolher.',
        'Para cada dado: confere="sim" se o valor está no pedido, nas preferências salvas, na memória, na conversa recente ou nas mensagens mais antigas desta conversa — coloque só o valor em "evidencia" e copie em "trecho" o texto LITERAL de onde ele vem; confere="nao" se ele não está em nenhum desses lugares. Nunca deduza um valor que não está escrito.',
        'Quando o pedido se refere a algo dito ou enviado antes nesta conversa ("os links que te mandei ontem", "aquele arquivo de semana passada"), procure também nas mensagens mais antigas desta conversa. Se ali houver mais de uma candidata e nada no pedido indicar qual, a pergunta ao usuário cita as candidatas.',
        // Teste real 09/10: "a cidade da minha mãe" foi resolvida com a preferência "cidade padrão" — o trecho existia,
        // mas respondia a OUTRO dado.
        'O valor precisa responder EXATAMENTE ao dado pedido. Uma preferência genérica (ex.: "cidade padrão para a previsão do tempo") só vale quando o pedido não especifica outra coisa; se o pedido se refere a algo específico — a cidade de outra pessoa, um arquivo ou destinatário determinado — a preferência genérica NÃO responde, e o dado só conta como encontrado se esse valor específico estiver escrito.',
        'Se uma skill instalada já descreve como o assistente acessa o recurso do pedido (ex.: ler o e-mail de uma conta configurada), a conta e o meio de acesso NÃO são dados faltantes do usuário — a skill os resolve na execução.',
        'Se a ação não exige nenhum dado do usuário além do que já está claro, devolva "itens": [] e estado "aprovado".',
    ],
    agregacao: 'itens',
    preVerificacoes: ['citacao_existe_na_fonte'],
    // O dado pode estar no próprio pedido ("previsão do tempo em X").
    fontesDaCitacao: ['objeto', 'fonte_de_verdade'],
    // Aqui "nao" é "não está escrito em nenhum desses lugares": não existe trecho para citar.
    citacaoExigidaEm: ['sim'],
    camposExtras: [{
        nome: 'pergunta_ao_usuario',
        instrucao: 'Obrigatória quando algum item tem confere="nao"; escreva sempre que houver itens: a pergunta curta e cordial que pediria ao usuário exatamente os dados listados, no MESMO IDIOMA do pedido do usuário. O sistema só a usa se algum dado não estiver comprovado. Vazio quando não há itens.',
    }, {
        // ADR-029 (24/10/2026): "Pode fazer?" virou um objetivo literal "Pode fazer?" — este juiz já tinha entendido, pela
        // conversa, que era criar a versão do CamScanner em Rust+HTML, mas só a decisão seguir/perguntar era usada.
        nome: 'pedido_completo',
        instrucao: 'Reescreva o pedido do usuário como um pedido completo, que se entenda SEM a conversa: troque referências ("isso", "pode fazer?", "essa porta", "o mesmo", "os links que te mandei") pelo que está ESCRITO na conversa recente ou nas mensagens mais antigas desta conversa, no MESMO IDIOMA do pedido. Não acrescente nada que não esteja escrito, não responda ao pedido e não invente detalhes. Se o pedido já se entende sozinho, copie-o igual.',
    }],
    raciocinio: 'livre',   // respeita o provedor e o modelo: com think:false o glm-5.3 escrevia ~25 mil chars de análise no CONTEÚDO (produção 10/10)
    semVeredito: 'liberar',   // ADR-015: sem veredito não bloqueia o pedido
    adaptador: adaptarSuficiencia,
};
