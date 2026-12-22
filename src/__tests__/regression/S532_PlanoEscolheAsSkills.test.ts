/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S532 (ADR-059, incremento 4: o plano escolhe as skills uma vez)
 *
 * Decisão da operadora (17/12/2026): nos objetivos, o planejador escolhe as skills na lista de títulos e os passos herdam,
 * sem nova escolha; o replano pode trocar. Saiu o texto das skills casadas por gatilho no pedido ("INSTRUÇÕES DE SKILL
 * ATIVAS", `GoalOrchestrator` → `getSkillContextForQuery`) e a "descoberta" por gatilho do Q1 (`contextualize`).
 *
 * Real: SkillLoader com SKILL.md numa pasta temporária, GoalPlanner (plan/replan com o LLM imitado), GoalStore num SQLite em
 * memória, AgentLoop.blocoDasSkillsDoObjetivo e AgentLoop.carregarFerramentas (protótipo, sem construtor).
 *
 * Execução: npx ts-node src/__tests__/regression/S532_PlanoEscolheAsSkills.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { SkillLoader } from '../../skills/SkillLoader';
import { GoalPlanner } from '../../loop/GoalPlanner';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';
import { GoalStore } from '../../loop/GoalStore';
import { AgentLoop } from '../../loop/AgentLoop';
import type { Goal, GoalBlocker } from '../../loop/GoalTypes';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
async function quieto<T>(f: () => T | Promise<T>): Promise<T> {
    const [l, w, i] = [console.log, console.warn, console.info];
    console.log = console.warn = console.info = () => { /* silêncio */ };
    try { return await f(); } finally { console.log = l; console.warn = w; console.info = i; }
}

const OUTRO = process.platform === 'win32' ? 'linux' : 'win32';

function planejadorFalso(loader: SkillLoader, resposta: Record<string, unknown>): { planner: GoalPlanner; prompts: string[] } {
    const prompts: string[] = [];
    const providerFactory = {
        chatWithFallback: async (messages: Array<{ content: string }>) => {
            prompts.push(messages[0]?.content ?? '');
            return { status: 'success', content: JSON.stringify(resposta), attempts: [] };
        },
    } as any;
    const reflection = { findBlockerLessons: () => '', findHardConstraints: () => [] } as any;
    const planner = new GoalPlanner(providerFactory, reflection, async () => ({ isStub: false }) as any);
    (planner as any).skillLoader = loader;
    return { planner, prompts };
}

function goal(over: Partial<Goal> = {}): Goal {
    const now = Date.now();
    return {
        id: 'goal_s532', sessionKey: 'test:s532', conversationId: 'conv-s532',
        userIntent: 'quero listar as músicas do servidor', objective: 'Listar as músicas do servidor',
        status: 'planning', currentPlan: [], attempts: [], blockers: [],
        toolsTried: [], strategiesTried: [], successCriteria: [], sentArtifacts: [],
        retryBudget: 3, replanBudget: 5, confidence: 0.9, requiresAuth: false, authorizationScope: [],
        createdAt: now, updatedAt: now, expiresAt: now + 3_600_000,
        ...over,
    } as Goal;
}

const PASSO = { id: 'step_1', description: 'Responder ao usuário com a lista de músicas encontrada no servidor' };

async function main(): Promise<void> {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-s532-'));
    try {
        const skill = (dir: string, cab: string, corpo: string) => {
            fs.mkdirSync(path.join(base, dir), { recursive: true });
            fs.writeFileSync(path.join(base, dir, 'SKILL.md'), `---\nname: ${dir}\n${cab}---\n${corpo}\n`, 'utf8');
        };
        skill('musicas', 'description: Lista as músicas do servidor de streaming da rede local\ntriggers: listar as músicas\ntools: ssh_exec\n', 'CORPO-MUSICAS: use o alias SSH.');
        skill('slides', 'description: Monta apresentação de slides editável\n', 'CORPO-SLIDES: python-pptx.');
        skill('so-outro', `description: Só no outro sistema\nplataformas: ${OUTRO}\n`, 'CORPO-OUTRO.');
        const loader = new SkillLoader(base);
        await quieto(() => loader.loadAll());

        console.log('\n=== S532-1 — plan(): o planejador recebe a lista para escolher e devolve as skills conferidas ===');
        {
            const { planner, prompts } = planejadorFalso(loader, { steps: [PASSO], strategy: 'ler e responder', skills: ['musicas', 'nao-existe', 'so-outro', 'musicas'] });
            planner.setSkillContext('');
            const r = await quieto(() => planner.plan(goal(), '', 'tools ok'));
            const p = prompts[0] ?? '';
            assert(JSON.stringify(r.skills) === '["musicas"]', 'só a skill que existe neste sistema fica; repetida, inexistente e de outro sistema saem', r.skills);
            assert(p.includes('HABILIDADES (skills)') && p.includes('- musicas: Lista as músicas do servidor'), 'o prompt traz a lista com nome e para que serve', p.slice(0, 400));
            assert(p.includes('"skills": ["nome-da-skill"]'), 'o esquema do plano pede o campo skills');
            assert(!p.includes('CORPO-MUSICAS') && !p.includes('INSTRUÇÕES DE SKILL ATIVAS'), 'nenhum corpo de skill entra no plano por gatilho, mesmo com o gatilho no pedido');
            assert(!p.includes('- so-outro:'), 'skill de outro sistema fora da lista do planejador');
        }
        {
            const { planner } = planejadorFalso(loader, { steps: [PASSO], strategy: 's' });
            const r = await quieto(() => planner.plan(goal(), '', 'tools ok'));
            assert(r.skills === undefined, 'plano sem o campo skills → undefined (o planejador não disse)', r.skills);
        }
        {
            const { planner } = planejadorFalso(loader, { steps: [PASSO], strategy: 's', skills: [] });
            const r = await quieto(() => planner.plan(goal(), '', 'tools ok'));
            assert(Array.isArray(r.skills) && r.skills.length === 0, 'skills: [] → nenhuma, dito pelo planejador', r.skills);
        }

        console.log('\n=== S532-2 — replan(): mostra as skills do plano atual e pode trocar ===');
        {
            const { planner, prompts } = planejadorFalso(loader, { steps: [PASSO], strategy: 'outra', skills: ['slides'] });
            const bloqueio: GoalBlocker = { kind: 'goal_incomplete', description: 'faltou a lista', suggestedActions: [], detectedAt: Date.now() };
            const r = await quieto(() => planner.replan(goal({ skillsDoPlano: ['musicas'] }), bloqueio, '', 'tools ok'));
            assert((prompts[0] ?? '').includes('Skills do plano atual: musicas'), 'o replano vê as skills do plano vigente', (prompts[0] ?? '').slice(0, 300));
            assert(JSON.stringify(r.skills) === '["slides"]', 'o replano troca as skills', r.skills);
        }

        console.log('\n=== S532-3 — o plano adotado grava as skills no goal (persistem no banco) ===');
        {
            assert(JSON.stringify(GoalExecutionLoop.skillsDoPlanoAdotado({ skills: ['musicas'] })) === '{"skillsDoPlano":["musicas"]}', 'planejador disse → grava');
            assert(JSON.stringify(GoalExecutionLoop.skillsDoPlanoAdotado({ skills: [] })) === '{"skillsDoPlano":[]}', 'disse nenhuma → grava vazio');
            assert(JSON.stringify(GoalExecutionLoop.skillsDoPlanoAdotado({})) === '{}', 'não disse → não mexe (ficam as do plano anterior)');
            const store = new GoalStore(new (Database as any)(':memory:'));
            const g = await quieto(() => store.create({ ...goal(), id: undefined } as any));
            assert(JSON.stringify(store.getById(g.id)?.skillsDoPlano) === '[]', 'goal novo começa sem skills');
            await quieto(() => store.update(g.id, { skillsDoPlano: ['musicas', 'slides'] }));
            assert(JSON.stringify(store.getById(g.id)?.skillsDoPlano) === '["musicas","slides"]', 'a escolha volta do banco (sobrevive a reinício)');
        }

        console.log('\n=== S532-4 — o passo recebe o texto das skills do plano, sem nova escolha ===');
        {
            const loop = Object.create(AgentLoop.prototype) as any;
            loop.skillLoader = loader;
            const registro = new Map<string, any>([['ssh_exec', { name: 'ssh_exec' }]]);
            loop.registroDoTurno = () => registro;
            loop.ts = () => '';
            const ctx = { channel: 'web', chatId: 'c', skillsDoObjetivo: ['musicas', 'so-outro', 'removida'], goalTrace: { goalId: 'g1', stepId: 'step_1' } } as any;
            const bloco = await quieto(() => loop.blocoDasSkillsDoObjetivo(ctx)) as string;
            assert(bloco.includes('CORPO-MUSICAS: use o alias SSH.'), 'o corpo inteiro da skill escolhida vai no passo', bloco);
            assert(!bloco.includes('CORPO-OUTRO') && !bloco.includes('CORPO-SLIDES'), 'nem a de outro sistema nem a não escolhida');
            assert(bloco.includes('Ferramentas citadas por esta skill que não estão na lista: ssh_exec'), 'avisa a ferramenta citada que não está na lista do turno', bloco);
            assert(!(await quieto(() => loop.blocoDasSkillsDoObjetivo(ctx, [{ name: 'ssh_exec' }])) as string).includes('Ferramentas citadas'), 'sem aviso quando a ferramenta já está na lista');
            assert(await quieto(() => loop.blocoDasSkillsDoObjetivo({ channel: 'web', chatId: 'c' })) === '', 'fora de goal (sem skillsDoObjetivo) → nada');

            const resposta = await quieto(() => loop.carregarFerramentas(['musicas', 'slides'], [], ctx)) as string;
            assert(resposta.includes('Já estavam disponíveis: musicas') && !resposta.includes('CORPO-MUSICAS'), 'carregar a skill que o plano já deu não manda o texto de novo', resposta);
            assert(resposta.includes('CORPO-SLIDES'), 'outra skill da lista continua carregável no passo', resposta);
        }

        console.log('\n=== S532-5 — o gatilho no pedido não escolhe mais nada no objetivo ===');
        {
            const ler = (r: string) => fs.readFileSync(path.join(process.cwd(), 'src', r), 'utf8');
            assert(!/getSkillContextForQuery\s*\(/.test(ler('loop/GoalOrchestrator.ts')) && !/getSkillContextForQuery\s*\(/.test(ler('loop/AgentLoop.ts')),
                'GoalOrchestrator não monta mais o texto das skills casadas no pedido');
            assert(/this\.executionLoop\.setSkillContext\(''\)/.test(ler('loop/GoalOrchestrator.ts')),
                'o contexto de skill do goal anterior (dicas do RiskAnalyzer) continua sendo limpo no começo de cada goal');
        }
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }

    console.log(`\n${passed} passaram, ${failed} falharam`);
    if (failed > 0) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
