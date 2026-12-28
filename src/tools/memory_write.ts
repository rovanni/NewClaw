/**
 * memory_write — Criar, atualizar, conectar, deletar ou mesclar nós de memória
 * v2: Adicionado action=merge com análise inteligente
 *
 * Ações:
 * - create: Criar novo nó
 * - update: Atualizar nó existente
 * - connect: Conectar dois nós
 * - delete: Remover nó e suas conexões
 * - merge: Mesclar nós duplicados (análise inteligente)
 */

import { ToolExecutor, ToolResult, ConfirmacaoDoDono } from '../loop/agentLoopTypes';
import { MemoryManager, MemoryNode } from '../memory/MemoryManager';
import { MemoryGovernor } from '../memory/MemoryGovernor';
import type { MemoryFacade } from '../memory/MemoryFacade';
import { modeloDeEmbedding } from '../memory/EmbeddingService';
import { isProtectedNode, descreverNo, nomeDoNo } from '../memory/MemoryFacade';
import { errorMessage } from '../shared/errors';
import type { ExecutionOutcome } from '../memory/ProceduralMemoryService';
import { classifyDomain, type DomainClassifierLLM } from '../memory/DomainRegistry';
import { CognitiveMemoryIndex } from '../memory/CognitiveMemoryIndex';
import { MultiLayerRetriever } from '../memory/MultiLayerRetriever';
import type { OwnerProfileService } from '../services/OwnerProfileService';

export class MemoryWriteTool implements ToolExecutor {
    name = 'memory_write';
    guardaOMarcador = true as const;   // ADR-019/S463: a memória guarda <SEGREDO:nome>, nunca o valor
    description = 'Criar, atualizar, conectar, deletar ou mesclar nós na memória. REGRAS OBRIGATÓRIAS: (1) SEMPRE busque antes para evitar duplicatas. (2) SEMPRE conecte o novo nó a um nó existente no grafo (use action=connect após create, ou inclua from/relation na mesma chamada). (3) NÓS SEM CONEXÃO = GRAFO QUEBRADO. Tipos de nó: identity, preference, project, context, fact, skill, infrastructure. Relações válidas: belongs_to, owns, prefers, works_on, uses, runs_on, depends_on, contains, created, hosts. Para fatos sobre o usuário, conectar a user_identity com relação "has_trait" ou "created". Para projetos, usar tipo "project" e conectar a user_identity com "works_on" ou "owns". Para infraestrutura, usar tipo "infrastructure" e conectar a user_identity com "uses" ou ao servidor com "runs_on".';
    // ARCH-015 (S26): texto co-localizado, agregado por GoalPlanner.buildRequiredArgsReference().
    requiredArgsHint = `- memory_write: SEMPRE forneça action (create|update|connect|delete|merge|reinforce). Para create: forneça type + name + content. Para update: forneça id (ou o nome exato do nó, como memory_search mostra) + content. Para connect: forneça from + to + relation. Nunca invente um id: use o id que uma ferramenta devolveu ou o nome exato do nó. Nunca chame memory_write sem action.
  TIPOS DE NÓ — escolha o correto para garantir persistência:
    "fact"       → dados pessoais do usuário (portfolio, posições, watchlists, histórico). Decay muito lento. USE ESTE para dados que o usuário forneceu explicitamente.
    "preference" → preferências e configurações do usuário.
    "project"    → projetos e objetivos em andamento.
    "knowledge"  → informações técnicas aprendidas.
    "context"    → dados efêmeros de sessão (desaparecem em dias). NÃO use para dados que o usuário precisa recuperar depois.`;
    parameters = {
        type: 'object',
        properties: {
            action: {
                type: 'string',
                enum: ['create', 'update', 'connect', 'delete', 'merge', 'reinforce'],
                description: 'Ação: create (novo nó), update (atualizar existente), connect (ligar dois nós), delete (remover nó), merge (mesclar duplicatas), reinforce (registrar resultado de execução de skill/strategy/rule)'
            },
            id: { type: 'string', description: 'ID do nó — ou o NOME exato do nó, como memory_search mostra. Obrigatório para update/delete/reinforce. Para merge: o nó que vai absorver.' },
            type: { type: 'string', enum: ['identity', 'preference', 'project', 'context', 'fact', 'skill', 'infrastructure', 'trait', 'rule', 'strategy', 'knowledge'], description: 'Tipo do nó (apenas para create)' },
            name: { type: 'string', description: 'Nome do nó (create/update), como uma pessoa escreveria, com espaços: aparece para o usuário no recibo. Não é um identificador.' },
            content: { type: 'string', description: 'Conteúdo do nó (create/update)' },
            from: { type: 'string', description: 'ID ou nome exato do nó de origem (connect)' },
            to: { type: 'string', description: 'ID ou nome exato do nó de destino (connect)' },
            relation: { type: 'string', description: 'Tipo da relação (connect)' },
            merge_ids: { type: 'array', items: { type: 'string' }, description: 'Lista de IDs a mesclar no nó principal (merge). Esses nós serão removidos.' },
            domain: { type: 'string', enum: ['core_identity', 'user_modeling', 'memory_graph', 'active_context', 'skills_tools', 'governance_safety', 'cognitive_architecture'], description: `Domínio cognitivo do nó (create/update). active_context é só para estado passageiro: vence em ${MemoryGovernor.DEFAULT_TTLS.active_context} dias sem atualização (projeto não vence).` },
            outcome: { type: 'string', enum: ['success', 'failure', 'partial'], description: 'Resultado da execução (reinforce)' },
            context: { type: 'string', description: 'Descrição opcional do contexto de execução (reinforce)' }
        },
        required: ['action']
    };

    private memoryManager: MemoryManager;
    private facade: MemoryFacade;
    private cognitiveIndex: CognitiveMemoryIndex | null = null;
    private ownerService: OwnerProfileService | null = null;
    private domainClassifierLLM?: DomainClassifierLLM;

    // IDs e nomes que representam a identidade do dono — nunca devem ser sobrescritos pelo LLM
    private static readonly OWNER_IDENTITY_IDS = new Set(['user_identity', 'core_user', 'USER', 'user', 'USUARIO', 'usuario']);

    constructor(memoryManager: MemoryManager, ownerService?: OwnerProfileService) {
        this.memoryManager = memoryManager;
        this.facade = memoryManager.getFacade();
        this.ownerService = ownerService ?? null;
    }

    /**
     * Injeta um classificador de domínio baseado em LLM (ver DomainRegistry.createDomainClassifierLLM).
     * Opcional: se nunca for chamado, comportamento idêntico ao anterior (classifyDomain via regex).
     */
    setDomainClassifierLLM(fn: DomainClassifierLLM): void {
        this.domainClassifierLLM = fn;
    }

    private async classifyDomainForNode(text: string) {
        return this.domainClassifierLLM ? await this.domainClassifierLLM(text) : classifyDomain(text);
    }

    private isOwnerIdentityNode(id: string): boolean {
        return MemoryWriteTool.OWNER_IDENTITY_IDS.has(id) ||
               id.toLowerCase().startsWith('user_identity');
    }

    private checkOwnerLock(id: string, action: string, content: string): ToolResult | null {
        if (!this.ownerService?.isLocked()) return null;
        if (!this.isOwnerIdentityNode(id)) return null;
        if (action !== 'create' && action !== 'update') return null;

        this.ownerService.logBlockedOverwrite(id, content, 'memory_write_tool');
        return {
            success: false,
            output: '',
            error: `Identidade do proprietário protegida: o nó "${id}" não pode ser alterado automaticamente. ` +
                   `Para registrar uma pessoa mencionada na conversa, crie um nó separado com id "person_<nome>" e tipo "identity".`
        };
    }

    /**
     * O nó a que o agente se refere: pelo id ou pelo NOME exato que as ferramentas lhe mostram (memory_search e o contexto
     * mostram o nome, não o id). VPS, 16/11/2026: update com id="Carro da Dona - Peugeot 208 Allure 2014 vermelho" — o
     * nome exato de um nó — falhou com "não encontrado"; 21/11/2026: connect/update com slugs inventados
     * ("skill_pipeline_transcricao_videos") para o nó "Pipeline de transcrição de vídeos (…)". Nos dois o modelo só acertou
     * depois de listar com memory_admin.
     *
     * Resolve só o que é fato: id existente, ou nome igual de UM nó. Nome de dois ou mais nós, ou nada encontrado, vira
     * erro que diz o que fazer, com as candidatas e os ids (Anthropic, "Writing effective tools for agents", 2025: nomes
     * em vez de ids crípticos; erro com a correção acionável). Quem escolhe entre parecidas é o agente.
     */
    private resolverNo(ref: unknown, rotulo = 'Nó'): { node: MemoryNode } | { erro: string } {
        const texto = typeof ref === 'string' ? ref.trim() : '';
        const porId = texto ? this.memoryManager.getNode(texto) : undefined;
        if (porId) return { node: porId };
        const porNome = texto ? this.memoryManager.getNodesByName(texto) : [];
        if (porNome.length === 1) return { node: porNome[0] };
        const listar = (nos: MemoryNode[]) => nos.map(n => `"${n.name}" (id: ${n.id})`).join('; ');
        if (porNome.length > 1) {
            return { erro: `${rotulo} "${texto}": ${porNome.length} nós têm esse nome — passe o id do certo: ${listar(porNome)}.` };
        }
        const candidatas = this.candidatasParaReferencia(texto);
        return {
            erro: `${rotulo} "${texto}" não encontrado (nem como id, nem como nome exato de um nó). `
                + (candidatas.length > 0
                    ? `Nós parecidos na memória: ${listar(candidatas)}. Passe o id ou o nome exato de um deles.`
                    : 'Busque com memory_search e passe o nome exato que ela mostra.'),
        };
    }

    /** Nós com palavras da referência no nome ou no conteúdo — a mesma busca por palavras da memória (MultiLayerRetriever). */
    private candidatasParaReferencia(texto: string): MemoryNode[] {
        // Um id inventado tem o formato dos gerados aqui (slug_timestamp): sublinhado vira espaço e o número sai, senão o
        // timestamp ocupa um dos termos da busca.
        const palavras = texto.replace(/_/g, ' ').replace(/\b\d{6,}\b/g, ' ').trim();
        if (!palavras) return [];
        try {
            return new MultiLayerRetriever(this.memoryManager.getDatabase()).keywordSearch(palavras, 5)
                .slice(0, 5)
                .map(c => this.memoryManager.getNode(c.nodeId))
                .filter((n): n is MemoryNode => !!n);
        } catch {
            return [];   // a lista é ajuda; sem ela o erro ainda diz o que fazer
        }
    }

    private getCognitiveIndex(): CognitiveMemoryIndex {
        if (!this.cognitiveIndex) {
            this.cognitiveIndex = new CognitiveMemoryIndex(this.memoryManager.getDatabase());
        }
        return this.cognitiveIndex;
    }

    /**
     * ADR-028: apagar e mesclar (que apaga os nós absorvidos) só com a confirmação da dona. Descreve por nome e conteúdo,
     * para ela decidir sem conhecer ids. `null` quando a chamada não apagaria nada — inclusive quando a própria
     * execução vai recusá-la (nó inexistente ou protegido): perguntar sobre isso seria pedir confirmação para nada.
     */
    confirmacaoDoDono(args: Record<string, unknown>): ConfirmacaoDoDono | null {
        // A mesma resolução da execução (id ou nome exato): senão um "delete" pelo nome passaria sem confirmação aqui e
        // apagaria lá.
        if (args.action !== 'delete' && args.action !== 'merge') return null;
        const resolvido = this.resolverNo(args.id);
        const alvo = 'node' in resolvido ? resolvido.node : null;
        if (args.action === 'delete') {
            if (!alvo || isProtectedNode(alvo.id)) return null;
            const node = alvo;
            const conexoes = this.facade.countNodeEdges(node.id);
            return {
                acao: 'Apagar uma informação da memória',
                detalhes: [descreverNo(node), ...(conexoes > 0 ? [`${conexoes} ligação(ões) com outras informações saem junto`] : [])],
            };
        }
        if (args.action === 'merge' && Array.isArray(args.merge_ids)) {
            if (!alvo || isProtectedNode(alvo.id)) return null;
            const absorvidos = (args.merge_ids as unknown[])
                .map(m => this.resolverNo(m))
                .map(r => ('node' in r ? r.node : null))
                .filter((n): n is MemoryNode => !!n && n.id !== alvo.id && !isProtectedNode(n.id));
            if (absorvidos.length === 0) return null;
            return {
                acao: 'Juntar informações repetidas da memória',
                detalhes: [
                    `Fica: ${descreverNo(alvo)}`,
                    ...absorvidos.map(n => `Sai (o texto vai para a que fica): ${descreverNo(n)}`),
                ],
            };
        }
        return null;
    }

    async execute(args: Record<string, any>): Promise<ToolResult> {
        let action = (args.action as string) || (args.content ? 'create' : '');

        // 1. Normalization Layer: Extract structured data if it looks like an identity statement.
        //    Only redirect to user_identity when owner is NOT yet locked (i.e., during onboarding).
        //    When locked, never auto-map a name mention to user_identity.
        if (args.content && !args.name && args.type !== 'identity') {
            const nameMatch = (args.content as string).match(/meu nome é ([\w\s]+)|me chamo ([\w\s]+)|sou o ([\w\s]+)/i);
            if (nameMatch) {
                const name = (nameMatch[1] || nameMatch[2] || nameMatch[3]).trim();
                if (!this.ownerService?.isLocked()) {
                    // Owner not yet set — this is the first-run onboarding path
                    args.name = name;
                    args.type = 'identity';
                    args.id = 'user_identity';
                    args.content = `Nome oficial: ${name}`;
                    action = 'create';
                } else {
                    // Owner already locked — treat as a third-party mention, not the owner
                    const personId = `person_${name.toLowerCase().replace(/\s+/g, '_')}`;
                    args.id = personId;
                    args.type = 'identity';
                    args.name = name;
                    args.content = `Pessoa mencionada: ${name}`;
                    action = 'create';
                }
            }
        }

        // create() já reimplementa este preenchimento (auto id via slug+timestamp, auto type
        // 'fact', auto name a partir do content) — mas ali passa primeiro por findSimilarNode()
        // para evitar duplicata. Gerar o id aqui, ANTES do dispatch, fazia create() nunca ver
        // `id` vazio — seu próprio bloco `if (!id) { ... findSimilarNode ... }` (adicionado no
        // commit ccdc9e9, 20/05/2026) ficou morto desde que foi escrito: o dedup por similaridade
        // nunca rodou em produção. Confirmado no incidente de 15/08/2026 (mesma campanha do
        // S236/S240): 6 nós distintos no banco real descrevem a mesma posição em PI Network.

        // 2. Owner identity guard — rejeita sobrescrita quando dono está configurado e bloqueado
        const lockCheck = this.checkOwnerLock(
            (args.id as string) || '',
            action,
            (args.content as string) || ''
        );
        if (lockCheck) return lockCheck;

        // 3. Validation Layer: Prevent free-text identity nodes
        if (args.type === 'identity' && action === 'create') {
            const forbiddenPatterns = [/se chama/i, /é o/i, /é a/i, /chamado/i, /usuário/i];
            const isUnstructured = (args.content || '').length > 60 || forbiddenPatterns.some(p => p.test(args.content || ''));
            if (isUnstructured) {
                return { success: false, output: '', error: 'Erro de integridade: Nós de identidade devem ser curtos e estruturados (apenas o nome). Rejeitado: ' + args.content };
            }
        }

        try {
            switch (action) {
                case 'create': return await this.create(args);
                case 'update': return await this.update(args);
                case 'connect': return await this.connect(args);
                case 'delete': return await this.delete(args);
                case 'merge': return await this.merge(args);
                case 'reinforce': return this.reinforce(args);
                default: return { success: false, output: '', error: `Ação "${action}" inválida. Use: create, update, connect, delete, merge, reinforce.` };
            }
        } catch (error) {
            return { success: false, output: '', error: `Erro: ${errorMessage(error)}` };
        }
    }

    // ── CREATE ────────────────────────────────────────────────

    private async create(args: Record<string, any>): Promise<ToolResult> {
        // Auto-fill missing fields to prevent LLM errors
        let { id, type, name, content, domain } = args;
        
        if (!content && args.action === 'create') {
            return { success: false, output: '', error: 'create exige pelo menos "content" para criar um nó.' };
        }
        
        // Auto-assign type if missing
        if (!type) {
            type = 'fact';
        }

        // Auto-assign name if missing
        if (!name) {
            name = (content as string).slice(0, 50);
        }

        // Auto-generate id if missing — but first check for a similar existing node, to avoid creating duplicates of the same
        // fact with different timestamps.
        //
        // Parecido NÃO é o mesmo fato, e quem decide isso é o agente (AGENTS.md, regra 9). Histórico:
        // - até 17/10/2026 o nó parecido era SOBRESCRITO aqui: "salvar os dados do e-mail e da agenda" trocou nome e conteúdo de
        //   um nó sobre a VPS (3 palavras em comum) — o fato da VPS se perdeu;
        // - de 21/10 a 22/10 nada era gravado e o agente tinha de decidir (update × create com id). Em 3 de 4 testes reais o
        //   modelo NÃO decidiu: encerrou o turno dizendo "a gravação falhou" (produção, 21/10 22:07, grade do 2º semestre).
        // Agora a gravação SEMPRE acontece (nó novo — nada se perde, nada é sobrescrito) e o nó parecido vai como fato, com a
        // chamada exata para mesclar se for o mesmo. Se o agente não fizer nada, o pior caso é uma duplicata recuperável.
        let parecido: MemoryNode | null = null;
        if (!id) {
            parecido = this.findSimilarNode(content as string, type as string);
            const slug = (name || content || 'node').toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 30);
            // O id GERADO nunca pode cair num nó existente: duas gravações com o mesmo nome no mesmo milissegundo davam o
            // mesmo id, e a segunda entrava no ramo "já existia" abaixo — SOBRESCREVIA a primeira (CI, 06/11/2026: S240-3 no
            // Ubuntu/Node 24). Só o id que o agente passa explicitamente atualiza um nó.
            const base = `${slug}_${Date.now()}`;
            id = base;
            for (let n = 2; this.memoryManager.getNode(id); n++) id = `${base}_${n}`;
        }

        const existing = this.memoryManager.getNode(id);
        if (existing) {
            existing.name = name;
            existing.type = type as MemoryNode['type'];
            existing.content = content;
            this.gravarAtualizado(existing);

            if (domain) this.facade.setNodeDomain(id, domain as string);
            await this.regenerateEmbedding(id, existing);

            return { success: true, output: `✅ Nó "${id}" atualizado (já existia).`, alteracao: `Atualizou: ${nomeDoNo(existing)}` };
        }

        const newNode: MemoryNode = { id, type: type as MemoryNode['type'], name, content };
        this.memoryManager.addNode(newNode);

        if (type === 'identity' && id !== 'core_user') {
            try { this.memoryManager.addEdge('core_user', id, 'has_identity'); } catch { /* ignore */ }
        }

        // Domain-aware auto-routing: connect via domain hub when confidence >= 0.65,
        // otherwise fall back to direct user_identity connection (flat graph)
        if (type !== 'identity' && type !== 'domain' && id !== 'core_user' && id !== 'user_identity') {
            const domainResult = await this.classifyDomainForNode(`${name} ${content}`);
            const domainHub = domainResult ? this.memoryManager.getNode(domainResult.domainId) : null;

            if (domainHub && domainResult && domainResult.confidence >= 0.65) {
                // High-confidence: route via domain hub (reduces flat star graph)
                try { this.memoryManager.addEdge(domainResult.domainId, id, 'contains'); } catch { /* ignore */ }
            } else {
                // Low confidence: keep direct user_identity connection
                const userIdentity = this.memoryManager.getNode('user_identity');
                if (userIdentity) {
                    const relation = this.inferRelation(type, name, content);
                    try { this.memoryManager.addEdge('user_identity', id, relation); } catch { /* ignore */ }
                }
            }
        }

        // Fatos sociais/familiares: sempre conectar diretamente ao USER para
        // garantir Degree > 0 independente da confiança do domínio.
        if (this.isFamilyOrSocialContent(name as string || '', content as string || '')) {
            const userNode = this.memoryManager.getNode('user_identity')
                ?? this.memoryManager.getNode('core_user');
            if (userNode) {
                const familyRel = this.inferFamilyRelation(content as string || '');
                try { this.memoryManager.addEdge(userNode.id, id, familyRel); } catch { /* ignore */ }
            }
        }

        if (domain) this.facade.setNodeDomain(id, domain as string);

        // Sem isso, um nó recém-criado nunca tem linha em memory_embeddings — fica permanentemente
        // invisível à metade vetorial de MemoryManager.semanticSearch() (só update/connect/merge
        // geravam embedding; create() nunca gerou, desde a extração para MemoryFacade em 17/05/2026).
        // A busca lexical (S236) cobre apenas queries que compartilham palavra com nome/conteúdo —
        // uma paráfrase ("minha posição atual") continua sem achar o fato.
        await this.regenerateEmbedding(id, newNode);

        // Force immediate indexing so the node is findable in the very next query.
        // Without this, CognitiveMemoryIndex only indexes lazily → race condition.
        try { this.getCognitiveIndex().getSummaries([id]); } catch { /* non-fatal */ }

        const avisoDeParecido = parecido
            ? ` ⚠️ Já existia um nó parecido: "${parecido.id}" (${parecido.type}, "${parecido.name}"). Se for o MESMO fato, mescle os dois `
              + `(nada se perde): memory_write action="merge" id="${id}" merge_ids=["${parecido.id}"]. Se for outro fato, não faça nada.`
            : '';
        return { success: true, output: `✅ Nó "${id}" (${type}) criado e auto-conectado ao grafo. Use action=connect para ligações adicionais.${avisoDeParecido}`, alteracao: `Guardou: ${nomeDoNo(newNode)}` };
    }

    // ── SIMILARITY CHECK ──────────────────────────────────────

    /**
     * Searches for an existing node with content similar to the new one.
     * Only matches nodes of the same type and that are not system nodes.
     * Returns null if no sufficiently similar node is found.
     * Similarity criterion: at least 3 unique meaningful words in common AND
     * new content length within 3× of the existing node (same scale of information).
     */
    private findSimilarNode(content: string, type: string): import('../memory/memoryTypes').MemoryNode | null {
        try {
            const stopwords = new Set(['para', 'como', 'sobre', 'quando', 'sempre', 'usar', 'usar', 'informar', 'especificar', 'não', 'sem', 'que', 'uma', 'uns', 'the', 'and', 'com', 'por', 'em']);
            const words = content.toLowerCase()
                .replace(/[^a-záàãâéêíóõôúç\s]/g, ' ')
                .split(/\s+/)
                .filter(w => w.length >= 5 && !stopwords.has(w));
            const uniqueWords = [...new Set(words)];
            if (uniqueWords.length < 3) return null;

            const candidates = this.memoryManager.keywordSearch(uniqueWords.slice(0, 6), 8);
            for (const node of candidates) {
                if (!node.content) continue;
                if (node.type !== type) continue;
                if (node.id.startsWith('core_') || node.id.startsWith('domain_') || node.id.startsWith('time_')) continue;

                const nodeWords = new Set(
                    node.content.toLowerCase().replace(/[^a-záàãâéêíóõôúç\s]/g, ' ').split(/\s+/).filter(w => w.length >= 5 && !stopwords.has(w))
                );
                const shared = uniqueWords.filter(w => nodeWords.has(w)).length;
                const lenRatio = content.length / Math.max(node.content.length, 1);

                if (shared >= 3 && lenRatio > 0.33 && lenRatio < 3) {
                    return node;
                }
            }
        } catch {
            // non-fatal
        }
        return null;
    }

    // ── UPDATE ────────────────────────────────────────────────

    private async update(args: Record<string, any>): Promise<ToolResult> {
        const { name, content, domain } = args;
        if (!args.id) return { success: false, output: '', error: 'update exige: id (ou o nome exato do nó).' };

        const r = this.resolverNo(args.id);
        if ('erro' in r) return { success: false, output: '', error: r.erro };
        const node = r.node;
        const id = node.id;
        // A trava da identidade do dono (execute) olhou o texto passado; pelo nome, o nó resolvido pode ser o do dono.
        const lock = this.checkOwnerLock(id, 'update', (content as string) || '');
        if (lock) return lock;

        if (name) node.name = name;
        if (content) node.content = content;
        // O arquivamento troca o tipo por `context` e guarda o de antes.
        if (String(node.metadata?.archived) === 'true' && node.metadata?.original_type) node.type = node.metadata.original_type as MemoryNode['type'];
        this.gravarAtualizado(node);

        if (domain) this.facade.setNodeDomain(id, domain as string);

        await this.regenerateEmbedding(id, node);

        // Force re-indexing so updated content is visible immediately.
        try { this.getCognitiveIndex().getSummaries([id]); } catch { /* non-fatal */ }

        return { success: true, output: `✅ Nó "${id}" atualizado.`, alteracao: `Atualizou: ${nomeDoNo(node)}` };
    }

    /**
     * Grava o nó que o agente atualizou e o põe de volta em uso (S590, 28/12/2026). Antes, atualizar um nó vencido ou arquivado
     * respondia "atualizado" e ele continuava fora da memória: o projeto venceu em 16/12 e ficou assim nas atualizações de 28/12.
     */
    private gravarAtualizado(node: MemoryNode): void {
        if (String(node.metadata?.archived) === 'true') {
            const { archived: _a, archived_at: _b, original_type: _c, ...metadata } = node.metadata ?? {};
            node.metadata = metadata;
            // Sem valor, a gravação classifica o conteúdo como num nó novo; o 0,1 do arquivamento não é a confiança dele.
            node.confidence = undefined;
            node.weight = undefined;
        }
        this.memoryManager.addNode(node);
        this.facade.renovarValidade(node.id);
    }

    // ── CONNECT ────────────────────────────────────────────────

    private async connect(args: Record<string, any>): Promise<ToolResult> {
        const { relation } = args;
        if (!args.from || !args.to || !relation) {
            return { success: false, output: '', error: 'connect exige: from, to, relation.' };
        }

        const rFrom = this.resolverNo(args.from, 'Nó origem');
        if ('erro' in rFrom) return { success: false, output: '', error: rFrom.erro };
        const rTo = this.resolverNo(args.to, 'Nó destino');
        if ('erro' in rTo) return { success: false, output: '', error: rTo.erro };
        const fromNode = rFrom.node, toNode = rTo.node;
        const from = fromNode.id, to = toNode.id;

        // A relação gravada, não a pedida: inválida para os tipos dos nós, o grafo grava a de reserva (graphRepository.addEdge).
        const gravada = this.memoryManager.addEdge(from, to, relation);

        // Generate embedding for from node
        await this.regenerateEmbedding(from, fromNode);

        const trocada = gravada !== relation ? ` (a relação "${relation}" não vale para esses tipos de nó; gravada como "${gravada}")` : '';
        // No recibo, a relação pelo rótulo da ontologia ("hospeda", "relacionado"), não pelo nome técnico: `related_to` é
        // jargão para quem é leigo e o `_` punha a linha inteira entre crases (rodada com o Qwen4, 18/12/2026). Relação
        // fora da ontologia (o grafo aceita) sai pelo nome, sem o `_`.
        const rotulo = MemoryManager.RELATION_ONTOLOGY[gravada]?.label ?? gravada.replace(/_/g, ' ');
        return { success: true, output: `✅ Conectado: ${from} → [${gravada}] → ${to}.${trocada}`, alteracao: `Ligou ${nomeDoNo(fromNode)} ${nomeDoNo(toNode, { comA: true })} (relação: ${rotulo})` };
    }

    // ── DELETE ────────────────────────────────────────────────

    private async delete(args: Record<string, any>): Promise<ToolResult> {
        if (!args.id) return { success: false, output: '', error: 'delete exige: id (ou o nome exato do nó).' };

        if (isProtectedNode(args.id as string)) {
            return { success: false, output: '', error: `Nó protegido: "${args.id}" não pode ser deletado. É um núcleo cognitivo do sistema. Use action=update para modificar seu conteúdo.` };
        }

        const r = this.resolverNo(args.id);
        if ('erro' in r) return { success: false, output: '', error: r.erro };
        const node = r.node;
        const id = node.id;
        if (isProtectedNode(id)) {
            return { success: false, output: '', error: `Nó protegido: "${id}" não pode ser deletado. É um núcleo cognitivo do sistema. Use action=update para modificar seu conteúdo.` };
        }

        const edgeCount = this.facade.countNodeEdges(id as string);
        this.facade.deleteNodeFull(id as string);

        return { success: true, output: `✅ Nó "${id}" (${node.type}/${node.name}) removido com ${edgeCount} conexões.`, alteracao: `Apagou: ${nomeDoNo(node)}` };
    }

    // ── REINFORCE ─────────────────────────────────────────────

    private reinforce(args: Record<string, any>): ToolResult {
        const { outcome, context } = args;
        if (!args.id) return { success: false, output: '', error: 'reinforce exige: id (ou o nome exato) do nó a reforçar — a skill, estratégia ou regra cujo resultado está registrando.' };
        if (!outcome || !['success', 'failure', 'partial'].includes(outcome)) {
            return { success: false, output: '', error: 'reinforce exige: outcome (success | failure | partial).' };
        }

        const r = this.resolverNo(args.id);
        if ('erro' in r) return { success: false, output: '', error: r.erro };
        const node = r.node;
        const id = node.id;

        this.memoryManager.getProceduralMemory().recordExecution(id as string, outcome as ExecutionOutcome, context as string | undefined);

        const emoji = outcome === 'success' ? '✅' : outcome === 'failure' ? '❌' : '⚠️';
        return {
            success: true,
            output: `${emoji} Execução de "${id}" (${node.type}/${node.name}) registrada como ${outcome}.`,
            alteracao: `Registrou o resultado (${outcome}) de "${node.name}"`,
        };
    }

    // ── MERGE (Inteligente) ──────────────────────────────────

    /**
     * Merge duplicate nodes into one.
     *
     * Algorithm:
     * 1. Validate: target must exist, source IDs must exist
     * 2. Check: are sources actually similar? (same name or overlapping content)
     * 3. Merge content: combine content from all sources into target
     * 4. Transfer edges: rewire all edges from sources to target
     * 5. Keep best type: use the most specific type among all nodes
     * 6. Delete sources
     * 7. Update embeddings
     *
     * Safety: Never merge nodes of type 'identity' with different names.
     */
    private async merge(args: Record<string, any>): Promise<ToolResult> {
        const { merge_ids } = args;
        if (!args.id || !merge_ids || !Array.isArray(merge_ids) || merge_ids.length === 0) {
            return { success: false, output: '', error: 'merge exige: id (nó destino) e merge_ids (lista de IDs para mesclar).' };
        }

        // 1. Validate target
        const rTarget = this.resolverNo(args.id, 'Nó destino');
        if ('erro' in rTarget) return { success: false, output: '', error: rTarget.erro };
        const target = rTarget.node;
        const id = target.id;

        // Safety: never merge into a protected node (core cognitive nodes are not targets for merge)
        if (isProtectedNode(id as string)) {
            return { success: false, output: '', error: `Segurança: "${id}" é um núcleo cognitivo protegido. Não é possível usá-lo como destino de merge. Use update para modificar seu conteúdo.` };
        }

        const results: string[] = [];
        const absorvidos: string[] = [];
        let edgesTransferred = 0;
        let contentMerged = false;

        for (const ref of merge_ids) {
            const rSource = this.resolverNo(ref);
            if ('erro' in rSource) {
                results.push(`⚠️ ${rSource.erro} Ignorado.`);
                continue;
            }
            const source = rSource.node;
            const sourceId = source.id;
            if (sourceId === id) continue; // Skip self

            // 2. Safety check: never use a protected node as merge source (it would be deleted)
            if (isProtectedNode(sourceId as string)) {
                results.push(`⚠️ "${sourceId}" é um núcleo cognitivo protegido, ignorado por segurança.`);
                continue;
            }

            // 3. Check similarity: same name OR overlapping content keywords
            const nameMatch = source.name.toLowerCase() === target.name.toLowerCase();
            const contentOverlap = this.calculateContentOverlap(source.content || '', target.content || '');
            if (!nameMatch && contentOverlap < 0.2) {
                results.push(`⚠️ "${sourceId}" parece diferente de "${id}" (similaridade: ${(contentOverlap * 100).toFixed(0)}%). Mesclando mesmo assim...`);
            }

            // 4. Merge content: append source content if not already present
            if (source.content && !target.content.includes(source.content.slice(0, 50))) {
                target.content = target.content + '\n\n' + source.content;
                contentMerged = true;
            }

            // 5. Transfer edges from source to target
            const sourceEdges = this.facade.getEdgesOf(sourceId as string);

            for (const edge of sourceEdges) {
                if (edge.from_node === sourceId && edge.to_node !== id) {
                    this.facade.insertEdgeIfNotExists(id as string, edge.to_node, edge.relation, edge.weight || 1.0);
                    edgesTransferred++;
                }
                if (edge.to_node === sourceId && edge.from_node !== id) {
                    this.facade.insertEdgeIfNotExists(edge.from_node, id as string, edge.relation, edge.weight || 1.0);
                    edgesTransferred++;
                }
            }

            // 6. Use best type (most specific wins: identity > preference > project > fact > context)
            const typePriority: Record<string, number> = {
                identity: 7, trait: 6, rule: 5, strategy: 4, knowledge: 3,
                preference: 3, project: 2, skill: 2, fact: 1, context: 1, infrastructure: 1
            };
            if ((typePriority[source.type] || 0) > (typePriority[target.type] || 0)) {
                target.type = source.type;
                results.push(`Tipo atualizado: ${source.type} (mais específico que ${target.type})`);
            }

            // Use best domain
            const sourceDomain = this.facade.getNodeDomain(sourceId as string);
            if (sourceDomain && !this.facade.getNodeDomain(id as string)) {
                this.facade.setNodeDomain(id as string, sourceDomain);
            }

            // 7. Delete source
            this.facade.deleteNodeFull(sourceId as string);

            results.push(`✅ "${sourceId}" (${source.type}/${source.name}) mesclado em "${id}"`);
            absorvidos.push(`"${source.name}"`);
        }

        // Update target with merged content
        if (contentMerged) {
            this.memoryManager.addNode(target);
        }

        if (args.domain) this.facade.setNodeDomain(id as string, args.domain as string);

        // Regenerate embedding
        await this.regenerateEmbedding(id, target);

        return {
            success: true,
            output: `✅ Merge concluído: ${merge_ids.length} nós mesclados em "${id}". ${edgesTransferred} conexões transferidas.\n${results.join('\n')}`,
            ...(absorvidos.length > 0 ? { alteracao: `Juntou em "${target.name}" (as outras foram apagadas): ${absorvidos.join(', ')}` } : {}),
        };
    }

    // ── Helpers ──────────────────────────────────────────────

    private async regenerateEmbedding(nodeId: string, node: MemoryNode): Promise<void> {
        if (!modeloDeEmbedding()) return;   // nenhum modelo de embedding escolhido (EMBED_MODEL)
        try {
            const text = `${node.name}: ${(node.content || '').slice(0, 200)}`;
            const resp = await fetch(`${this.memoryManager.getOllamaUrl()}/api/embeddings`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: modeloDeEmbedding(), prompt: text }),
                signal: AbortSignal.timeout(15000)
            });
            if (resp.ok) {
                const data = await resp.json() as { embedding?: number[] };
                if (data.embedding) {
                    const buf = Buffer.from(new Float64Array(data.embedding).buffer);
                    this.facade.upsertEmbedding(nodeId, buf, modeloDeEmbedding());
                }
            }
        } catch { /* embedding optional */ }
    }

    /**
     * Calculate content overlap between two strings (Jaccard similarity of words).
     * Returns 0-1 where 1 = identical content.
     */
    private calculateContentOverlap(a: string, b: string): number {
        if (!a || !b) return 0;
        const wordsA = new Set(a.toLowerCase().split(/\s+/).filter(w => w.length > 3));
        const wordsB = new Set(b.toLowerCase().split(/\s+/).filter(w => w.length > 3));
        if (wordsA.size === 0 || wordsB.size === 0) return 0;
        let intersection = 0;
        for (const w of wordsA) { if (wordsB.has(w)) intersection++; }
        return intersection / Math.max(wordsA.size, wordsB.size);
    }

    /**
     * Detecta se o conteúdo é sobre família ou relações pessoais do usuário.
     * Usado para garantir conexão direta ao USER node (Degree > 0).
     */
    private isFamilyOrSocialContent(name: string, content: string): boolean {
        const text = (name + ' ' + content).toLowerCase();
        // "\b" final não fecha depois de "irmã": "ã" não é \w em JS, então a transição \w->\W
        // exigida pelo \b nunca ocorre quando "irmã" é seguida de espaço/pontuação/fim de
        // string (o caso comum) — só "irma" (sem acento) casava. Pior: o mesmo defeito fazia
        // "irmã" casar (incorretamente) como prefixo de "irmãs"/"irmãozinho", porque a letra
        // seguinte (\w) criava uma falsa transição \W->\w. "(?!\w)" no lugar do "\b" final
        // assevera apenas "não seguido de caractere de palavra", sem depender de "ã" ser \w —
        // corrige os dois problemas ao mesmo tempo. Mesma classe de bug de PromptComposer.ts
        // (commit f281c9c), mas na borda oposta: lá "á" era o primeiro caractere após o "\b"
        // de abertura; aqui "ã" é o último caractere antes do "\b" de fechamento.
        // "irmaos|irmas|irmãos|irmãs": regressão encontrada em auditoria pós-patch — "irmã"
        // sozinha (sem "s") casava "irmãs"/"irmãos" antes por acidente (como prefixo, mesmo bug
        // de boundary corrigido acima); a correção do boundary fechou esse acidente, mas o plural
        // nunca esteve no léxico como forma própria, ao contrário de "filho/filha/filhos/filhas"
        // (que já cobre singular E plural deliberadamente). Adicionado aqui para restaurar a
        // cobertura de plural que "irmão/irmã" sempre deveria ter tido, seguindo o mesmo padrão
        // já estabelecido no léxico — não é expansão de vocabulário nova, é correção de uma
        // assimetria pré-existente exposta pelo fix do "\b".
        // "namorad" (stem incompleto): achado em auditoria (07/07/2026) — QUALQUER assertion de
        // boundary logo após um stem incompleto ("\b" OU "(?!\w)") nunca fecha, porque a letra
        // que completa a palavra real ("o"/"a" de "namorado"/"namorada") É um caractere de
        // palavra — não é um bug de acento, é usar boundary logo depois de um prefixo em vez da
        // palavra completa. "Ela é minha namorada"/"Ele é meu namorado" nunca casavam. Mesmo
        // padrão de correção já usado acima para "irmã": enumerar as formas completas em vez de
        // depender de prefixo + boundary.
        return /\b(filho|filha|filhos|filhas|esposa|marido|familia|familiar|irmao|irma|irmão|irmã|irmaos|irmas|irmãos|irmãs|mae|mãe|pai|conjuge|cônjuge|parente|casado|solteiro|crianca|criança|nasceu|aniversario|aniversário|namorado|namorada|namorados|namoradas)(?!\w)/.test(text);
    }

    /**
     * Infere a relação semântica correta para fatos familiares.
     */
    private inferFamilyRelation(content: string): string {
        const text = content.toLowerCase();
        if (/\b(filho|filha|filhos|filhas|crianca|criança)\b/.test(text)) return 'has_child';
        // "namorad"/"casad": mesmo bug de stem incompleto + boundary corrigido em
        // isFamilyOrSocialContent acima — "Sou casado"/"Ela é minha namorada" nunca casavam
        // porque "\b" nunca fecha logo após um prefixo (a letra que completa a palavra real é
        // \w). Formas completas enumeradas, boundary trocado para "(?!\w)" por consistência.
        if (/\b(esposa|marido|conjuge|cônjuge|namorado|namorada|namorados|namoradas|casado|casada|casados|casadas)(?!\w)/.test(text)) return 'has_spouse';
        // Mesmo defeito de "\b" final + "irmã" do isFamilyOrSocialContent acima (regex
        // independente, mesmo termo, mesma causa raiz) — corrigido da mesma forma. Mesmo plural
        // ausente ("irmaos|irmas|irmãos|irmãs") adicionado pela mesma razão (ver comentário acima).
        if (/\b(pai|mae|mãe|irmao|irma|irmão|irmã|irmaos|irmas|irmãos|irmãs|familiar|familia|família)(?!\w)/.test(text)) return 'has_family';
        return 'has_relation';
    }

    /**
     * Smart relation inference based on node type + content analysis.
     * Instead of mapping fact→has_trait always, it analyzes:
     * - Projects created by user → 'created'
     * - Infrastructure/services → 'uses'  
     * - Facts about preferences → 'prefers'
     * - Facts about goals → 'has_goal'
     * - Facts about traits → 'has_trait'
     * - Context/knowledge → 'belongs_to'
     */
    private inferRelation(type: string, name: string, content: string): string {
        const text = ((name || '') + ' ' + (content || '')).toLowerCase();
        
        // Ontology: identity→{project,fact} uses 'created' for authorship
        // Ontology: identity→{skill,context,infrastructure} uses 'uses'
        // Ontology: identity→{preference} uses 'prefers'
        // Ontology: identity→{project} uses 'works_on'
        // Ontology: identity→{fact,preference} uses 'has_trait'
        // Ontology: identity→{project,fact} uses 'has_goal'
        
        switch (type) {
            case 'preference':
                return 'prefers';
            case 'project':
                // Projects the user created → 'created', projects they work on → 'works_on'
                if (text.match(/criei|criou|desenvolvi|autor|meu projeto|minha/i)) return 'created';
                return 'works_on';
            case 'skill':
                return 'uses';
            case 'infrastructure':
                return 'uses';
            case 'context':
                return 'belongs_to';
            case 'fact':
                // Smart: analyze what kind of fact
                if (text.match(/criei|criou|desenvolvi|autor|built|made|fiz|construí/i)) return 'created';
                // "amo" sem boundary casava como substring de "namorado"/"namorada" (ex: "meu
                // namorado mora em Londrina" → 'prefers', errado). Só "amo" precisa de \b — é a
                // única palavra desta lista que colide com uma palavra natural não relacionada
                // (prefiro/gosto/adoro/favorit não têm esse problema, mantidos como estavam).
                if (text.match(/prefiro|gosto|adoro|\bamo\b|favorit/i)) return 'prefers';
                if (text.match(/objetivo|meta|goal|plano|planejo/i)) return 'has_goal';
                if (text.match(/traço|característica|habilidade|skill|trait/i)) return 'has_trait';
                // Default for facts: has_trait is valid (identity→fact)
                return 'has_trait';
            case 'trait':
                return 'has_trait';
            case 'rule':
            case 'strategy':
            case 'knowledge':
                return 'belongs_to';
            default:
                return 'related_to';
        }
    }
}