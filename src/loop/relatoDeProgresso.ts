/**
 * Relato de progresso de um objetivo longo (ADR-027) — sem relógio que encerre o trabalho, quem espera precisa ver o que está
 * acontecendo. A cada `intervaloDoRelatoMs()`, uma mensagem no mesmo canal: há quanto tempo o objetivo roda, o que foi
 * concluído desde o último relato e o passo atual. Montado a partir de FATOS do goal (resumos do plano, tentativas), sem
 * chamada de modelo — não gasta cota e não pode inventar progresso.
 */
import type { Goal, PlanStep } from '../shared/domainTypes';
import type { SemanticStatusEvent } from '../shared/SemanticStatus';
import { mascararSegredos } from '../shared/segredos';

/** Minutos entre relatos: RELATO_DE_PROGRESSO_MIN (padrão 5; 0 desliga; inválido = o padrão). Lido a cada uso (o .env pode chegar depois). */
export function intervaloDoRelatoMs(): number {
    const n = Number(process.env.RELATO_DE_PROGRESSO_MIN?.trim() || NaN);
    const min = Number.isFinite(n) && n >= 0 ? n : 5;
    return min * 60_000;
}

/**
 * O instrumento de escrita do resumo, o mesmo em todo prompt que cria etapas (planejador, replano, prompt mínimo e revisor
 * de risco): o campo `resumoParaOUsuario` do JSON da etapa. Quem planeja é quem sabe o que a etapa faz; o relato só repete.
 */
export function campoDoResumoParaOUsuario(idioma: string = process.env.APP_LANG || 'pt-BR'): string {
    return `"resumoParaOUsuario": "o que esta etapa faz, numa frase curta para o usuário leigo, no idioma ${idioma} — sem nome ` +
        `de ferramenta, comando, host, caminho, credencial ou instrução interna (ex.: Conferir os nomes das músicas na biblioteca)"`;
}

/**
 * E2 (18/12/2026) — o aviso de início do objetivo, escrito por quem planejou: o mesmo instrumento do resumo da etapa, um
 * campo do JSON do plano. Caso real (17/12): a 1ª mensagem do objetivo só saiu aos 5 min, com o relato de progresso.
 */
export function campoDoAvisoDeInicio(idioma: string = process.env.APP_LANG || 'pt-BR'): string {
    return `"avisoDeInicio": "uma ou duas frases curtas para o usuário leigo, no idioma ${idioma}, ditas antes de começar: o que ` +
        `você vai fazer para atender o pedido — sem nome de ferramenta, comando, host, caminho, credencial ou instrução interna ` +
        `(ex.: Vou conferir as músicas novas e a playlist no servidor de música. Te aviso do andamento.)"`;
}

/** O texto do aviso de início, ou undefined quando o planejador não escreveu (nada é inventado no lugar). */
export function textoDoAvisoDeInicio(aviso: unknown, max = 400): string | undefined {
    // Mascara ANTES de cortar: o corte no meio de um segredo deixaria o começo dele em claro (a máscara troca o valor inteiro).
    const texto = typeof aviso === 'string' ? mascararSegredos(aviso.replace(/\s+/g, ' ').trim()) : '';
    if (!texto) return undefined;
    return texto.length > max ? `${texto.slice(0, max - 1)}…` : texto;
}

/**
 * Como o usuário vê uma etapa no relato (S531, D2): o resumo que quem planejou escreveu para ele. A `description` é instrução
 * para o executor (caso real, 17/12/2026: "Health-check da <vm> via SSH (alias <vm>, nunca o hostname)…" chegou ao Telegram)
 * e nunca é mostrada. Sem resumo, só a posição — "etapa N de M": um fato, sem adivinhar o que a etapa faz.
 */
export function rotuloDaEtapa(etapa: PlanStep, plano: readonly PlanStep[], max = 140): string {
    // O rótulo entra no meio de uma frase do relato, que já põe a pontuação ("…: A; B." / "▶ Agora: A."). O ponto final que o
    // planejador escreve no resumo saía dobrado ("Conferir as músicas.." — validação real, 18/12/2026). As reticências ficam.
    const resumo = typeof etapa.resumoParaOUsuario === 'string'
        ? etapa.resumoParaOUsuario.replace(/\s+/g, ' ').trim().replace(/(?<!\.)\.$|[;,:]+$/, '').trim()
        : '';
    if (resumo) return mascararSegredos(resumo.length > max ? `${resumo.slice(0, max - 1)}…` : resumo);
    return `etapa ${plano.findIndex(s => s.id === etapa.id) + 1} de ${plano.length}`;
}

/**
 * Ponto final, só se a frase ainda não termina em pontuação de fim (code-review, 18/12/2026: o resumo da etapa pode
 * terminar em "?" ou "!", e o relato saía "…responde?.").
 */
export function fecharFrase(frase: string): string {
    return /[.?!…]$/.test(frase) ? frase : `${frase}.`;
}

/**
 * O texto do relato. `desde` = epoch ms do relato anterior (ou do início). Concluído = passo do plano atual que terminou depois
 * de `desde` — pelo estado do passo (`completed`) ou por uma tentativa que não falhou. 'partial' conta: é o desfecho comum do
 * passo do agente e o GoalEvaluator o trata como progresso (teste real, 23/10/2026: contando só 'success', todos os relatos
 * diziam "nenhum passo novo" com o comando de 4 min já concluído). Agora = o primeiro passo ainda pendente.
 */
export function montarRelatoDeProgresso(goal: Goal, inicioMs: number, desde: number, agora: number = Date.now()): string {
    const minutos = Math.max(1, Math.round((agora - inicioMs) / 60_000));
    const concluidos = coletarConcluidosDesde(goal, desde);
    const atual = goal.currentPlan.find(s => s.status === 'pending' || s.status === 'executing');
    const linhas = [`⏳ Ainda estou trabalhando no seu pedido (há ${minutos} min).`];
    linhas.push(concluidos.length
        ? fecharFrase(`✔ Concluído desde o último aviso: ${concluidos.slice(0, 4).join('; ')}${concluidos.length > 4 ? ` (+${concluidos.length - 4})` : ''}`)
        : '✔ Nenhum passo novo concluído desde o último aviso.');
    if (atual) linhas.push(fecharFrase(`▶ Agora: ${rotuloDaEtapa(atual, goal.currentPlan)}`));
    linhas.push('Para interromper, envie /cancelar.');
    return linhas.join('\n');
}

/**
 * Avalia se houve avanço real desde o último relato enviado ao usuário.
 * Evita mensagens periódicas repetidas quando nenhum passo concluiu e o passo atual não mudou.
 */
export function avaliarRelatoDeProgresso(
    goal: Goal,
    inicioMs: number,
    desde: number,
    agora: number = Date.now(),
    ultimoPassoRelatado?: string
): { texto: string; houveNovidade: boolean; passoAtual: string } {
    const concluidos = coletarConcluidosDesde(goal, desde);
    const atual = goal.currentPlan.find(s => s.status === 'pending' || s.status === 'executing');
    const passoAtual = atual ? `${atual.id}:${rotuloDaEtapa(atual, goal.currentPlan)}` : '';
    const houveNovidade = ultimoPassoRelatado === undefined
        || concluidos.length > 0
        || (passoAtual !== '' && passoAtual !== ultimoPassoRelatado);
    return {
        texto: montarRelatoDeProgresso(goal, inicioMs, desde, agora),
        houveNovidade,
        passoAtual,
    };
}

function coletarConcluidosDesde(goal: Goal, desde: number): string[] {
    const porId = new Map(goal.currentPlan.map(s => [s.id, s]));
    const concluidos: string[] = [];
    const anotar = (etapa: PlanStep | undefined) => {
        const texto = etapa ? rotuloDaEtapa(etapa, goal.currentPlan) : '';
        if (texto && !concluidos.includes(texto)) concluidos.push(texto);
    };
    for (const s of goal.currentPlan) if (s.status === 'completed' && (s.executedAt ?? 0) >= desde) anotar(s);
    for (const a of goal.attempts ?? []) {
        if (a.result === 'failure' || a.executedAt < desde) continue;
        // A tentativa só vale quando a etapa terminou de fato: depois de um 'partial' a etapa volta a pendente e é repetida
        // (handlePartialOutcome), e o relato a dava como concluída e como "▶ Agora" ao mesmo tempo (rodada com o Qwen4,
        // 18/12/2026: "✔ Concluído…: Anotar a lição técnica…" e "▶ Agora: Anotar a lição técnica…").
        const etapa = porId.get(a.planStepId);
        if (etapa?.status !== 'completed') continue;
        anotar(etapa);
    }
    return concluidos;
}

/**
 * O relato de um turno de CONVERSA longo (fora de objetivo — o objetivo tem o seu, acima). Não há plano: o fato disponível é o
 * status do turno (a ferramenta em uso, ou que o modelo está pensando/montando a resposta). Code-review de 23/10/2026: sem
 * teto, um comando que trabalha sem parar deixava o turno só com "Pensando..." até o "Parar".
 */
export function montarRelatoDoTurno(inicioMs: number, agora: number, status?: SemanticStatusEvent): string {
    const minutos = Math.max(1, Math.round((agora - inicioMs) / 60_000));
    const fazendo = status?.status === 'executing_tool' && status.tool
        ? `usando a ferramenta ${status.tool}`
        : status?.status === 'synthesizing' ? 'montando a resposta' : 'pensando no próximo passo';
    return [`⏳ Ainda estou trabalhando no seu pedido (há ${minutos} min).`, `▶ Agora: ${fazendo}.`, 'Para interromper, envie /cancelar.'].join('\n');
}
