/**
 * DomainRegistry — Hub de domínios cognitivos para o grafo de memória
 *
 * Arquitetura: USER → DOMAIN_HUB → MEMORY_NODE (ao invés de USER → tudo flat)
 *
 * 10 domínios pré-definidos + criação emergente controlada (futuro).
 * Classificação por keyword scoring com threshold de confiança.
 */

import { createLogger } from '../shared/AppLogger';
import { keywordBoundaryMatches } from '../shared/keywordBoundary';
import type { MemoryManager } from './MemoryManager';
import type { ProviderFactory } from '../core/ProviderFactory';

const log = createLogger('DomainRegistry');

export interface DomainDefinition {
    id: string;
    name: string;
    description: string;
    keywords: string[];
}

export interface DomainClassification {
    domainId: string;
    confidence: number;
}

export const DOMAIN_DEFINITIONS: DomainDefinition[] = [
    {
        id: 'domain_identidade',
        name: 'IDENTIDADE',
        description: 'Nome, perfil, dados pessoais, profissão, quem é o usuário',
        keywords: ['nome', 'identidade', 'perfil', 'usuário', 'quem sou', 'pessoa', 'profissão', 'cargo', 'trabalho', 'empresa', 'eu sou', 'meu nome', 'chamo', 'sou o', 'sou a']
    },
    {
        id: 'domain_docencia',
        name: 'DOCÊNCIA',
        description: 'Ensino, aulas, slides, materiais educacionais, alunos',
        keywords: ['aula', 'slide', 'ensino', 'docência', 'professor', 'aluno', 'matéria', 'disciplina', 'educação', 'turma', 'curso', 'faculdade', 'universidade', 'escola', 'lecture', 'apresentação']
    },
    {
        id: 'domain_projetos',
        name: 'PROJETOS',
        description: 'Projetos de software, sistemas, desenvolvimento, código',
        keywords: ['projeto', 'sistema', 'aplicação', 'app', 'desenvolvimento', 'código', 'software', 'api', 'backend', 'frontend', 'bot', 'newclaw', 'github', 'deploy', 'typescript', 'python', 'node', 'repositório']
    },
    {
        id: 'domain_cripto',
        name: 'CRIPTO',
        description: 'Criptomoedas, exchange, trading, Bitcoin, portfólio',
        keywords: ['bitcoin', 'btc', 'ethereum', 'eth', 'cripto', 'criptomoeda', 'exchange', 'trading', 'binance', 'portfólio', 'altcoin', 'defi', 'blockchain', 'saldo', 'mercado cripto', 'token', 'carteira']
    },
    {
        id: 'domain_clima',
        name: 'CLIMA',
        description: 'Previsão do tempo, temperatura, chuva, clima',
        keywords: ['clima', 'tempo', 'temperatura', 'chuva', 'sol', 'vento', 'previsão', 'umidade', 'frio', 'calor', 'celsius', 'meteorologia', 'precipitação']
    },
    {
        id: 'domain_infra',
        name: 'INFRA',
        description: 'Infraestrutura, servidores, VPS, SSH, Linux, banco de dados',
        keywords: ['servidor', 'vps', 'ssh', 'linux', 'ubuntu', 'docker', 'nginx', 'banco de dados', 'database', 'infra', 'infraestrutura', 'cloud', 'gpu', 'ram', 'cpu', 'disco', 'memória ram', 'contêiner', 'kubernetes']
    },
    {
        id: 'domain_agenda',
        name: 'AGENDA',
        description: 'Compromissos, tarefas, lembretes, datas, eventos',
        keywords: ['agenda', 'compromisso', 'tarefa', 'lembrete', 'reunião', 'evento', 'prazo', 'deadline', 'horário', 'calendário', 'amanhã', 'semana', 'data', 'marcar', 'agendar']
    },
    {
        id: 'domain_skills',
        name: 'SKILLS',
        description: 'Habilidades do assistente, ferramentas, capacidades do sistema NewClaw',
        keywords: ['skill', 'habilidade', 'ferramenta', 'capacidade', 'função', 'pdf', 'áudio', 'imagem', 'conversão', 'geração', 'assistente', 'newclaw', 'recurso', 'funcionalidade']
    },
    {
        id: 'domain_preferencias',
        name: 'PREFERÊNCIAS',
        description: 'Preferências pessoais do usuário, configurações, gostos, estilo',
        keywords: ['prefere', 'prefiro', 'gosto', 'favorito', 'configuração', 'preferência', 'estilo', 'idioma', 'linguagem', 'formato', 'padrão', 'amo', 'adoro', 'odeio', 'detesto']
    },
    {
        id: 'domain_social',
        name: 'SOCIAL',
        description: 'Família, amigos, relações pessoais, contatos',
        keywords: ['família', 'amigo', 'colega', 'contato', 'pessoa', 'social', 'filho', 'filha', 'esposa', 'marido', 'pai', 'mãe', 'irmão', 'irmã', 'parente', 'namorado', 'namorada']
    }
];

/**
 * Classifica um texto no domínio mais adequado usando keyword scoring.
 * Retorna null se nenhum domínio atinge o threshold mínimo.
 *
 * Score = keyword_hits / sqrt(total_keywords)
 * Confidence = min(score * 2, 1.0)
 * Threshold mínimo: confidence >= 0.15 (pelo menos 1 keyword em domínio pequeno)
 */
export function classifyDomain(text: string): DomainClassification | null {
    if (!text || text.trim().length === 0) return null;

    const normalized = text.toLowerCase();
    let bestDomain: string | null = null;
    let bestScore = 0;

    for (const domain of DOMAIN_DEFINITIONS) {
        let hits = 0;
        for (const keyword of domain.keywords) {
            // Keywords CURTAS (≤6 chars) colidem como substring acidental dentro de palavras
            // não relacionadas com muita frequência em português — confirmado com evidência real
            // rodando classifyDomain(): "ram" (RAM) casa dentro de QUALQUER verbo conjugado no
            // pretérito "eles/elas" (ficaram, moraram, chegaram...) → domain_infra errado; "sol"
            // casa dentro de resolver/resolução/solução → domain_clima errado; "calor" casa
            // dentro de "calorias" → domain_clima errado; "amo" casa dentro de "namorado" (já
            // documentado antes, ver histórico). keywordBoundaryMatches() exige que a keyword
            // apareça como palavra própria (ou com plural regular "+s", pra não quebrar "aula"
            // casando "aulas", "projeto" casando "projetos" etc. — a maioria destas keywords é
            // um stem no singular que depende de .includes() pra pegar o plural). Keywords mais
            // LONGAS (7+ chars) têm risco de colisão desprezível e continuam com .includes()
            // simples, pra não perder casamento com plurais irregulares (ex: "servidor" →
            // "servidores", que adiciona "es", não só "s").
            const matched = keyword.length <= 6
                ? keywordBoundaryMatches(normalized, keyword)
                : normalized.includes(keyword);
            if (matched) hits++;
        }
        if (hits === 0) continue;
        const score = hits / Math.sqrt(domain.keywords.length);
        if (score > bestScore) {
            bestScore = score;
            bestDomain = domain.id;
        }
    }

    if (!bestDomain || bestScore < 0.08) return null;

    const confidence = Math.min(bestScore * 2.5, 1.0);
    if (confidence < 0.15) return null;

    return { domainId: bestDomain, confidence };
}

export function getDomainById(id: string): DomainDefinition | undefined {
    return DOMAIN_DEFINITIONS.find(d => d.id === id);
}

export type DomainClassifierLLM = (text: string) => Promise<DomainClassification | null>;

// A intenção original ("classificação de domínio não justifica esperar um LLM lento") continua
// valendo e virou o perfil 'classificacao' em shared/auxTimeout.ts. O que saiu foi o número
// fixo: 6s descrevia a velocidade de um modelo de nuvem, não a natureza da chamada.

function buildDomainClassificationPrompt(text: string): string {
    const domainList = DOMAIN_DEFINITIONS.map(d => `- ${d.id}: ${d.description}`).join('\n');
    return `Classifique o texto abaixo em UM dos domínios listados. Se não se encaixar claramente em nenhum, responda domainId: null.

Domínios disponíveis:
${domainList}

Texto: "${text.slice(0, 400)}"

Responda APENAS com JSON válido, sem markdown:
{"domainId": "domain_xxx" ou null, "confidence": 0.0-1.0}`;
}

/**
 * Cria um classificador de domínio baseado em LLM — substitui o keyword-scoring de
 * classifyDomain() por julgamento semântico real nos pontos de chamada ASSÍNCRONOS, evitando a
 * classe de bug de colisão de substring que uma lista fixa de keywords sempre vai ter (ver
 * histórico desta sessão: "ram" em "ficaram", "sol" em "resolver", "calor" em "calorias" — todas
 * corrigidas, mas nenhuma lista de keywords cobre todo jeito de expressar um assunto).
 *
 * Não usado nos pontos SÍNCRONOS de classifyDomain() (ex: MemoryManager.addNode(), chamado 36x
 * em 12 arquivos) — converter esses pra async exigiria atualizar todos os call-sites, fora de
 * escopo (decisão consciente: ver [[project_session_bugs_jul2026_ai]]). Nesses pontos,
 * classifyDomain() (regex, já corrigido) continua sendo usado diretamente.
 *
 * Em qualquer falha (timeout, erro de rede, JSON inválido, domainId desconhecido), cai de volta
 * pro classifyDomain() (regex) — a feature nunca quebra completamente por causa de uma falha de
 * LLM, só perde a precisão extra.
 */
export function createDomainClassifierLLM(
    providerFactory: ProviderFactory,
    /**
     * Issue 071: aceita uma FUNÇÃO que lê o modelo na hora de cada chamada. Com o valor fixo, o classificador guardava o
     * modelo do boot — trocar o modelo no painel não chegava aqui, e ele seguiu chamando `glm-5.3:cloud` depois de o
     * usuário configurar tudo local (produção, 08/10/2026).
     */
    model?: string | (() => string | undefined),
): DomainClassifierLLM {
    return async (text: string): Promise<DomainClassification | null> => {
        if (!text || text.trim().length === 0) return null;

        try {
            const prompt = buildDomainClassificationPrompt(text);
            // Orçamento derivado da latência observada do provedor (shared/auxTimeout.ts). O teto
            // fixo de 6s abortava em TODO turno com modelo local — medido em 03/08/2026:
            // `FAILED This operation was aborted duration=6010ms`, sempre, enquanto o mesmo
            // classificador levava 1,3s num modelo de nuvem.
            const orcamento = providerFactory.getBudgetAuxiliar('classificacao');
            const result = await providerFactory.chatWithFallback(
                [{ role: 'user', content: prompt }],
                undefined,
                undefined,
                orcamento.timeoutMs,
                undefined,
                (typeof model === 'function' ? model() : model) || undefined,
                { funcao: 'classifierModel', diag: { component: 'DomainRegistry', role: 'classifier' } },
            );

            if (result.status !== 'success') {
                log.warn(`[DomainClassifierLLM] status=${result.status} — fallback pro classifyDomain (regex)`);
                return classifyDomain(text);
            }

            const cleaned = result.content.replace(/```json?\n?/g, '').replace(/```/g, '').trim();
            const parsed = JSON.parse(cleaned) as { domainId?: string | null; confidence?: number };

            if (!parsed.domainId || typeof parsed.confidence !== 'number') return null;
            if (!DOMAIN_DEFINITIONS.some(d => d.id === parsed.domainId)) {
                log.warn(`[DomainClassifierLLM] domainId desconhecido: "${parsed.domainId}" — fallback pro classifyDomain (regex)`);
                return classifyDomain(text);
            }

            return { domainId: parsed.domainId, confidence: Math.max(0, Math.min(1, parsed.confidence)) };
        } catch (err) {
            log.warn(`[DomainClassifierLLM] erro: ${(err as Error).message} — fallback pro classifyDomain (regex)`);
            return classifyDomain(text);
        }
    };
}

/**
 * Cria os 10 nós de domínio hub e os conecta ao user_identity.
 * Idempotente: verifica se já existem antes de criar.
 *
 * Deve ser chamado no startup, após o MemoryManager ser inicializado.
 */
export function bootstrapDomains(memoryManager: MemoryManager): void {
    const already = memoryManager.getNode('domain_identidade');
    if (already) {
        log.info('bootstrapDomains', 'Domain hubs already exist, skipping bootstrap');
        return;
    }

    log.info('bootstrapDomains', `Creating ${DOMAIN_DEFINITIONS.length} domain hub nodes...`);

    for (const domain of DOMAIN_DEFINITIONS) {
        try {
            memoryManager.addNode({
                id: domain.id,
                type: 'domain',
                name: domain.name,
                content: domain.description,
                confidence: 1.0,
                weight: 1.0
            }, 'system');

            try {
                memoryManager.addEdge('user_identity', domain.id, 'has_domain', 1.0, 1.0);
            } catch {
                // user_identity might not exist yet in first run — will be retried on next boot
            }
        } catch (e) {
            log.warn('bootstrapDomains', `Failed to create domain hub ${domain.id}: ${String(e)}`);
        }
    }

    log.info('bootstrapDomains', 'Domain hub bootstrap complete');
}
