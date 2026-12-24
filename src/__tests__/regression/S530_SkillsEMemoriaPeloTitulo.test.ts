/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S530 (ADR-059, aceita em 17/12/2026: skills e memória pelo título)
 *
 * Decisão da operadora: nada entra sozinho. O agente recebe a lista de títulos das skills (descrição cortada em 60
 * caracteres, declarado; sem as de outro sistema), fixa no começo do contexto junto com as preferências salvas, e carrega
 * o corpo da skill que servir com `carregar_ferramenta`. A memória vem por `memory_search`, que mostra títulos e o começo
 * de cada item e abre inteiro só o que o agente escolher (`abrir`).
 *
 * Real: SkillLoader com SKILL.md numa pasta temporária, ContextBudget, MemorySearchTool, AgentLoop.definicaoDoCatalogo e
 * AgentLoop.carregarFerramentas (protótipo, sem construtor). Imitado: só o MemoryManager da busca e o registro de ferramentas.
 *
 * Execução: npx ts-node src/__tests__/regression/S530_SkillsEMemoriaPeloTitulo.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sl from '../../skills/SkillLoader';
import { ContextBudget } from '../../loop/ContextBuilder';
import { MemorySearchTool } from '../../tools/memory_search';
import { AgentLoop } from '../../loop/AgentLoop';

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

const AQUI = process.platform;
const OUTRO = AQUI === 'win32' ? 'linux' : 'win32';
const LONGA = 'Use quando o usuário pedir a lista de músicas do servidor de streaming da rede local e o status dele';

async function main(): Promise<void> {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-s530-'));
    try {
        const skill = (dir: string, cab: string, corpo: string) => {
            fs.mkdirSync(path.join(base, dir), { recursive: true });
            fs.writeFileSync(path.join(base, dir, 'SKILL.md'), `---\nname: ${dir}\n${cab}---\n${corpo}\n`, 'utf8');
        };
        skill('musicas', `description: ${LONGA}\ntriggers: listar músicas\ntools: ssh_exec\n`, 'Corpo inteiro da skill de músicas.');
        skill('curta', 'description: Faz uma coisa curta\n', 'Corpo curto.');
        skill('so-outro', `description: Só no outro sistema\nplataformas: ${OUTRO}\n`, 'Corpo do outro sistema.');
        skill('nasceu-fora', `description: Aprendida no outro sistema\nsistema_origem: ${OUTRO}\nvalidada_em: ${OUTRO}@abcdef01\n`, 'Corpo nascido fora.');
        skill('validada-aqui', `description: Nasceu fora e funcionou aqui\nsistema_origem: ${OUTRO}\nvalidada_em: ${OUTRO}@abcdef01, ${AQUI}@12345678\n`, 'Corpo validado aqui.');
        skill('sem-campos', 'description: Skill antiga sem cabeçalho de portabilidade\n', 'Corpo antigo.');

        console.log('\n=== S530-1 — a lista de títulos: corte declarado, sem as de outro sistema ===');
        const loader = new sl.SkillLoader(base);
        const todas = await quieto(() => loader.loadAll());
        assert(todas.length === 6, 'todas continuam instaladas (sair da lista não apaga nada)', todas.map(s => s.name));
        const indice = sl.indiceDeSkills(todas, { limite: 60, plataforma: AQUI });
        assert(indice.listadas === 4 && indice.fora.sort().join(',') === 'nasceu-fora,so-outro',
            'fora da lista: plataformas sem este sistema; nascida em outro e nunca validada aqui', indice);
        assert(!/Corpo/.test(indice.texto), 'nenhum corpo de skill na lista', indice.texto);
        assert(indice.texto.includes(`- musicas: ${LONGA.slice(0, 60).trimEnd()}…`) && !indice.texto.includes(LONGA),
            'descrição longa cortada em 60 caracteres, com reticências', indice.texto);
        assert(/descrição cortada em 60 caracteres/.test(indice.texto) && /2 skill\(s\) de outro sistema não entram/.test(indice.texto),
            'o cabeçalho declara o corte e quantas ficaram fora', indice.texto.split('\n')[0]);
        assert(indice.texto.includes('- validada-aqui:') && indice.texto.includes('- sem-campos:'),
            'nascida fora mas validada aqui fica; sem campos (desconhecido) fica');
        assert(sl.indiceDeSkills(todas, { limite: 60, plataforma: AQUI }).texto === indice.texto, 'a mesma lista a cada chamada (começo estável, cache)');
        assert(sl.limiteDaDescricaoNoIndice({}) === 60 && sl.limiteDaDescricaoNoIndice({ SKILLS_INDICE_DESCRICAO: '120' }) === 120
            && sl.limiteDaDescricaoNoIndice({ SKILLS_INDICE_DESCRICAO: 'x' }) === 60, 'limite padrão 60 (Hermes), configurável, inválido = padrão');
        assert(loader.getSkillSummaries() === sl.indiceDeSkills(loader.getAllSkills()).texto, 'juiz de suficiência e planejador: a mesma fonte');
        const src = (...p: string[]) => fs.readFileSync(path.join(__dirname, '../..', ...p), 'utf8');
        assert(/indiceDeSkills\(skills, \{ recuo: ' ' \+ ' ' \}\)|indiceDeSkills\(skills, \{ recuo: '  ' \}\)/.test(src('loop', 'GoalPlanner.ts')), 'o planejador usa a mesma lista');

        console.log('\n=== S530-2 — o agente não recebe mais corpo por palavra casada ===');
        const agentLoop = src('loop', 'AgentLoop.ts');
        assert(!/= discoverSkills\(manualSkills, userText\)/.test(agentLoop) && !/### SKILL MANUAL/.test(agentLoop),
            'o turno do agente não casa gatilho no texto nem injeta "SKILL MANUAL"');
        assert(/indiceDeSkillsDoTurno,\n\s+ferramentasChars,\n\s+\);/.test(agentLoop), 'a lista de títulos vai para o contexto do turno');

        console.log('\n=== S530-3 — carregar a skill pelo nome (carregar_ferramenta) ===');
        const registro = new Map<string, any>([['read', { name: 'read', description: 'Lê.', parameters: {} }], ['ssh_exec', { name: 'ssh_exec', description: 'SSH.', parameters: {} }]]);
        const catalogoSemFora = AgentLoop.definicaoDoCatalogo(registro as any, new Set(['read', 'ssh_exec']), true);
        assert(!!catalogoSemFora && /texto de uma skill pelo nome/.test(catalogoSemFora.description),
            'com skills, carregar_ferramenta existe mesmo sem ferramenta de fora', catalogoSemFora?.description);
        assert(AgentLoop.definicaoDoCatalogo(registro as any, new Set(['read', 'ssh_exec'])) === undefined, 'sem skills e sem nada de fora: como antes, não existe');
        const loop = Object.create(AgentLoop.prototype) as any;
        loop.tools = registro;
        loop.skillLoader = loader;
        loop.ts = () => '';
        const lista: Array<{ name: string }> = [{ name: 'read' }];
        const resposta = await quieto(() => loop.carregarFerramentas(['musicas', 'so-outro', 'nao-existe'], lista, undefined)) as string;
        assert(resposta.includes('### SKILL: musicas\nCorpo inteiro da skill de músicas.'), 'o corpo inteiro vem na resposta', resposta);
        assert(/ssh_exec/.test(resposta) && /Ferramentas citadas por esta skill/.test(resposta), 'as ferramentas citadas pela skill, fora da lista, são ditas', resposta);
        assert(/Não existem: so-outro, nao-existe/.test(resposta) && !resposta.includes('Corpo do outro sistema'),
            'skill de outro sistema não carrega (não está na lista); nome desconhecido é dito', resposta);
        assert(lista.length === 1, 'carregar skill não mexe na lista de ferramentas');

        console.log('\n=== S530-4 — o contexto: preferências e lista fixas no começo, sem bloco de memória ===');
        const blocos = new ContextBudget().buildMessages({
            systemPrompt: 'PROMPT-MESTRE', preferencesBlock: '[PREFERÊNCIAS] p1', skillsIndexBlock: '[HABILIDADES DISPONÍVEIS] lista',
            stateBlock: '[ESTADO]\nData: agora', recentMessages: [{ role: 'user', content: 'antes' }], currentUserMessage: 'pedido',
        });
        const ordem = blocos.map(b => b.content.split('\n')[0]);
        assert(ordem.slice(0, 4).join(' | ') === 'PROMPT-MESTRE | [PREFERÊNCIAS] p1 | [HABILIDADES DISPONÍVEIS] lista | [ESTADO]',
            'ordem: prompt-mestre, preferências, lista de skills, e só depois o [ESTADO] com o minuto', ordem);
        const sessao = src('session', 'SessionContext.ts');
        assert(!/contextBuilder\.buildContext\(/.test(sessao) && !/MEMÓRIA — CONTEXTO PESSOAL/.test(sessao),
            'o turno não busca nem injeta memória sozinho');
        assert(/blocoDePreferencias\(/.test(sessao), 'as preferências entram pelo formato de sempre (blocoDePreferencias)');
        // Teste real 17/12: "uso Maringá, como na sua preferência salva" foi reprovado como ação afirmada sem ferramenta — o
        // juiz não via as preferências que o agente recebe fixas.
        const { descritorQualidadeDaResposta } = await import('../../validation/tipos/demaisTipos');
        assert(descritorQualidadeDaResposta.entradas.some(e => e.nome === 'contexto_do_agente' && e.papel === 'contexto_da_execucao'),
            'o juiz de ação afirmada tem a entrada do contexto que o agente já recebeu');
        assert(/contexto_do_agente\s*\}\s*:\s*\{\}\)/.test(agentLoop) && /ContextBuilder\.blocoDePreferencias\(/.test(agentLoop),
            'e o portão sem ferramenta passa as preferências para ele');

        console.log('\n=== S530-5 — memory_search: títulos primeiro, abrir o escolhido ===');
        const nos = [{ id: 'n1', name: 'navidrome_acesso', type: 'fact', content: 'A'.repeat(300) + ' FIM-DO-TEXTO' }];
        const mm = {
            semanticSearch: async () => nos.map(n => ({ ...n, score: 0.9 })),
            searchNodes: () => [],
            searchMessages: () => ({ trechos: [] }),
            getNodesByName: (nome: string) => nos.filter(n => n.name.toLowerCase() === nome.trim().toLowerCase()),
        };
        const tool = new MemorySearchTool(mm as any);
        const busca = await quieto(() => tool.execute({ query: 'navidrome' }));
        assert(busca.success && busca.output.includes('📌 navidrome_acesso') && !busca.output.includes('FIM-DO-TEXTO'),
            'a busca mostra o título e o começo, não o texto inteiro', busca.output.slice(0, 120));
        const aberto = await quieto(() => tool.execute({ abrir: ['navidrome_acesso'] }));
        assert(aberto.success && aberto.output.includes('FIM-DO-TEXTO'), 'abrir pelo título devolve o texto inteiro', aberto);
        const naoAchou = await quieto(() => tool.execute({ abrir: ['inventado'] }));
        assert(!naoAchou.success && /Não existe item com o título: inventado/.test(naoAchou.error ?? ''), 'título que não existe: dito, nada inventado', naoAchou);
        const semNada = await quieto(() => tool.execute({}));
        assert(!semNada.success, 'sem query e sem abrir: erro que diz as duas opções', semNada.error);
        assert(Array.isArray((tool.parameters as any).required) && (tool.parameters as any).required.length === 0, 'query deixou de ser obrigatória (abrir sozinho vale)');
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
    console.log(`\nS530: ${passed} passaram, ${failed} falharam`);
    if (failed > 0) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
