/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S531 (D2 do diagnóstico "UX de texto durante objetivos", 17/12/2026)
 * O relato de progresso de um objetivo longo mostra, de cada etapa, o resumo que quem planejou escreveu para o usuário
 * (`resumoParaOUsuario`), nunca a `description`, que é instrução para o executor. Sem resumo, só a posição ("etapa N de M").
 *
 * ORIGEM: Telegram, 17/12/2026 14:21 — num pedido para conferir as correções de nomes de músicas e playlists, o aviso
 * "Ainda estou trabalhando" trouxe "Health-check da <vm> via SSH (alias <vm>, nunca o hostname): container Navidrome de pé,
 * ping HTTP local (302 é normal…)" e "▶ Agora: Consolidação e entrega (sem ferramenta fixa — o AgentLoop decide as chamadas
 * em runtime…)". A usuária: "isso para a experiência de usuário é muito ruim". Decisão dela (D2): resumo por etapa escrito
 * pelo planejador, sem chamada extra ao modelo.
 *
 * REGRESSÃO SE: a description voltar ao relato; o resumo se perder entre o JSON do planejador e o plano gravado (inclusive na
 * nova sanitização do revisor de risco); algum prompt que cria etapas deixar de pedir o resumo; as etapas que o próprio
 * laço injeta (texto do áudio, envio de áudio, envio de arquivo) ficarem sem resumo ou mostrarem o caminho inteiro.
 *
 * Execução: npx ts-node src/__tests__/regression/S531_ResumoDaEtapaNoRelato.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { montarRelatoDeProgresso, avaliarRelatoDeProgresso, rotuloDaEtapa, campoDoResumoParaOUsuario } from '../../loop/relatoDeProgresso';
import { sanitizePlanSteps, RESUMO_DA_ETAPA_DO_AUDIO } from '../../loop/planning/sanitizePlanSteps';
import { GoalPlanner, detectMissingRequiredArgs } from '../../loop/GoalPlanner';
import { GoalExecutionLoop } from '../../loop/GoalExecutionLoop';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

// As descriptions do caso real (hostname trocado por marcador): instrução para o executor, nunca para o usuário.
const DESC_HEALTH = 'Health-check da <vm> via SSH (alias <vm>, nunca o hostname): container Navidrome de pé, ping HTTP local (302 é normal, não é erro) e última varredura';
const DESC_AGORA = 'Consolidação e entrega (sem ferramenta fixa — o AgentLoop decide as chamadas em runtime com os dados medidos): cruzar a varredura do disco com o banco';

async function main(): Promise<void> {
    console.log('\n=== S531.1 — o relato do caso real mostra os resumos, nunca as descriptions ===');
    {
        const agora = Date.now();
        const goal: any = {
            currentPlan: [
                { id: 'step_1', description: DESC_HEALTH, resumoParaOUsuario: 'Conferir se o Navidrome está no ar', status: 'completed', executedAt: agora - 60_000 },
                { id: 'step_2', description: DESC_AGORA, resumoParaOUsuario: 'Comparar os nomes no disco com os do aplicativo', status: 'executing' },
            ],
            attempts: [{ planStepId: 'step_1', result: 'success', executedAt: agora - 60_000 }],
        };
        const texto = montarRelatoDeProgresso(goal, agora - 5 * 60_000, agora - 4 * 60_000, agora);
        assert(/Concluído desde o último aviso: Conferir se o Navidrome está no ar\./.test(texto), 'concluído = o resumo da etapa', texto);
        assert(/▶ Agora: Comparar os nomes no disco com os do aplicativo\./.test(texto), 'agora = o resumo da etapa', texto);
        assert(!/Health-check|SSH|hostname|AgentLoop|runtime|302/.test(texto), 'nada da description (instrução interna) chega ao usuário', texto);
    }

    console.log('\n=== S531.2 — sem resumo, só a posição: nunca a description, nem limpa por regex ===');
    {
        const agora = Date.now();
        const goal: any = {
            currentPlan: [
                { id: 'a', description: DESC_HEALTH, status: 'completed', executedAt: agora - 30_000 },
                { id: 'b', description: DESC_AGORA, status: 'pending' },
                { id: 'c', description: 'Enviar', status: 'pending' },
            ],
            attempts: [],
        };
        const texto = montarRelatoDeProgresso(goal, agora - 5 * 60_000, agora - 60_000, agora);
        assert(/Concluído desde o último aviso: etapa 1 de 3\./.test(texto) && /▶ Agora: etapa 2 de 3\./.test(texto), '"etapa N de M"', texto);
        assert(!/Health|Consolidação|AgentLoop/.test(texto), 'a description não aparece', texto);
        const vazio: any = { id: 'v', description: DESC_HEALTH, resumoParaOUsuario: '   ', status: 'pending' };
        assert(rotuloDaEtapa(vazio, [vazio]) === 'etapa 1 de 1', 'resumo em branco conta como ausente');
        const longo: any = { id: 'l', description: 'x', resumoParaOUsuario: 'a'.repeat(300), status: 'pending' };
        assert(rotuloDaEtapa(longo, [longo]).length === 140, 'resumo longo cortado em 140 (com reticências)');
    }

    console.log('\n=== S531.2b — resumo com ponto final não sai com pontuação dobrada (validação real, 18/12/2026) ===');
    {
        // Caso real (Qwen4, instância isolada): "Concluído desde o último aviso: Verificar se já existem …; Conferir quais
        // músicas existem na pasta das novidades.." e "▶ Agora: Adicionar cada música nova à sua playlist Favoritas..".
        const agora = Date.now();
        const goal: any = {
            currentPlan: [
                { id: 'a', description: 'x', resumoParaOUsuario: 'Verificar a playlist Favoritas.', status: 'completed', executedAt: agora - 30_000 },
                { id: 'b', description: 'x', resumoParaOUsuario: 'Conferir as músicas novas.', status: 'completed', executedAt: agora - 20_000 },
                { id: 'c', description: 'x', resumoParaOUsuario: 'Adicionar cada música à playlist;', status: 'pending' },
            ],
            attempts: [],
        };
        const texto = montarRelatoDeProgresso(goal, agora - 5 * 60_000, agora - 60_000, agora);
        assert(!/\.\.|;\.|\.;/.test(texto), 'nenhum ".." nem ";." no relato', texto);
        assert(/: Verificar a playlist Favoritas; Conferir as músicas novas\.\n/.test(texto), 'concluídos: o ponto só no fim da frase', texto);
        assert(/▶ Agora: Adicionar cada música à playlist\.\n/.test(texto), 'agora: a pontuação do resumo dá lugar à da frase', texto);
        const reticencias: any = { id: 'r', description: 'x', resumoParaOUsuario: 'Conferir uma por uma...', status: 'pending' };
        assert(rotuloDaEtapa(reticencias, [reticencias]) === 'Conferir uma por uma...', 'reticências não são ponto final: ficam');
    }

    console.log('\n=== S531.3 — a novidade do relato segue o resumo: mesmo passo, mesmo rótulo, sem repetir aviso ===');
    {
        const agora = Date.now();
        const goal: any = { currentPlan: [{ id: 's1', description: DESC_AGORA, resumoParaOUsuario: 'Montar a playlist', status: 'executing' }], attempts: [] };
        const r1 = avaliarRelatoDeProgresso(goal, agora - 5 * 60_000, agora - 5 * 60_000, agora, undefined);
        const r2 = avaliarRelatoDeProgresso(goal, agora - 10 * 60_000, agora - 5 * 60_000, agora, r1.passoAtual);
        assert(r1.passoAtual === 's1:Montar a playlist' && r2.houveNovidade === false, 'o mesmo passo não gera aviso repetido', r1.passoAtual);
    }

    console.log('\n=== S531.4 — o resumo do planejador chega ao plano gravado (parse real do planejador) ===');
    {
        const planner = Object.create(GoalPlanner.prototype) as any;
        planner.classifyContentStub = async () => ({ isStub: false, reason: 'teste' });
        const raw = JSON.stringify({
            steps: [
                { id: 'step_1', description: DESC_HEALTH, resumoParaOUsuario: '  Conferir se o Navidrome\n está no ar ' },
                { id: 'step_2', description: DESC_AGORA },
            ],
            strategy: 'x',
        });
        const { steps } = await planner.parsePlanResponse(raw);
        assert(steps[0]?.resumoParaOUsuario === 'Conferir se o Navidrome está no ar', 'resumo preservado (espaços e quebra normalizados)', steps[0]);
        assert(!('resumoParaOUsuario' in (steps[1] ?? {})), 'sem resumo no JSON, o campo fica ausente (nada inventado)', steps[1]);
    }

    console.log('\n=== S531.5 — etapa do áudio inserida tem resumo, e a nova sanitização (revisor de risco) o mantém ===');
    {
        const registro = { get: (n: string) => (['send_audio'].includes(n) ? {} : undefined) };
        const classificador = async () => ({ isStub: false, reason: 'teste' });
        const sanitizar = async (passos: any[]) => (await sanitizePlanSteps(passos.map(p => ({ ...p, toolArgs: p.toolArgs ? { ...p.toolArgs } : undefined })),
            registro as any, '[S531]', detectMissingRequiredArgs, classificador as any)).steps;
        const plano = await sanitizar([{ id: 'step_1', description: 'Enviar áudio', resumoParaOUsuario: 'Mandar o áudio', toolName: 'send_audio', toolArgs: { text: 'rascunho do planejador' } }]);
        const etapaDoTexto = plano.find((s: any) => s.escreveOTextoDoAudio === true);
        assert(etapaDoTexto?.resumoParaOUsuario === RESUMO_DA_ETAPA_DO_AUDIO, 'a etapa que escreve o texto do áudio tem resumo próprio', etapaDoTexto);
        assert(plano.find((s: any) => s.toolName === 'send_audio')?.resumoParaOUsuario === 'Mandar o áudio', 'o envio mantém o resumo do planejador');
        const denovo = await sanitizar(plano);
        assert(denovo.length === plano.length && denovo.every((s: any, i: number) => s.resumoParaOUsuario === plano[i].resumoParaOUsuario),
            'sanitizar de novo (plano ajustado do revisor) não perde nem duplica resumos', denovo);
    }

    console.log('\n=== S531.6 — envios injetados pelo laço: resumo com o nome do arquivo, sem o caminho ===');
    {
        assert(GoalExecutionLoop.resumoDoEnvioDeArquivo('/home/alguem/workspace/saida/relatorio.pdf') === 'Enviar o arquivo "relatorio.pdf"', 'caminho POSIX → só o nome');
        assert(GoalExecutionLoop.resumoDoEnvioDeArquivo('C:\\Users\\alguem\\workspace\\aula.pptx') === 'Enviar o arquivo "aula.pptx"', 'caminho Windows → só o nome');
        assert(GoalExecutionLoop.resumoDoEnvioDeArquivo(undefined) === 'Enviar o arquivo', 'sem caminho, sem inventar nome');
        const fonte = fs.readFileSync(path.join(process.cwd(), 'src', 'loop', 'GoalExecutionLoop.ts'), 'utf-8');
        assert((fonte.match(/resumoParaOUsuario: GoalExecutionLoop\.resumoDoEnvioDeArquivo\(/g) ?? []).length === 2,
            'os dois envios de arquivo injetados (adiado do agente e arquivo achado no workspace) usam o resumo');
        assert(/description: 'Enviar resposta em áudio ao usuário',\n\s+resumoParaOUsuario: 'Enviar a resposta em áudio',/.test(fonte), 'o áudio adiado injetado tem resumo');
    }

    console.log('\n=== S531.7 — todo prompt que cria etapas pede o resumo, no idioma configurado ===');
    {
        const antes = process.env.APP_LANG;
        process.env.APP_LANG = 'es-ES';
        assert(campoDoResumoParaOUsuario().includes('no idioma es-ES'), 'o idioma vem de APP_LANG (config.language)');
        delete process.env.APP_LANG;
        assert(campoDoResumoParaOUsuario().includes('no idioma pt-BR'), 'sem APP_LANG, o padrão do sistema (pt-BR, como em index.ts)');
        if (antes !== undefined) process.env.APP_LANG = antes;
        assert(/sem nome de ferramenta, comando, host, caminho/.test(campoDoResumoParaOUsuario()), 'o campo diz o que não pode entrar');

        const planner = Object.create(GoalPlanner.prototype) as any;
        const minimo: string = planner.buildMinimalPrompt({ objective: 'x', userIntent: 'y' });
        assert(minimo.includes('"resumoParaOUsuario"'), 'prompt mínimo (fallback) pede o resumo', minimo.slice(0, 400));
        const planejador = fs.readFileSync(path.join(process.cwd(), 'src', 'loop', 'GoalPlanner.ts'), 'utf-8');
        assert((planejador.match(/\$\{campoDoResumoParaOUsuario\(\)\}/g) ?? []).length === 3, 'plano, replano e prompt mínimo usam o mesmo campo');
        const risco = fs.readFileSync(path.join(process.cwd(), 'src', 'loop', 'RiskAnalyzer.ts'), 'utf-8');
        assert(/"plan": \[\{"id": "step_1", "description": "\.\.\.", \$\{campoDoResumoParaOUsuario\(\)\}/.test(risco), 'o revisor de risco também escreve o resumo ao reescrever o plano');
        assert(/resumoParaOUsuario: \$\{s\.resumoParaOUsuario\}/.test(risco), 'o revisor vê o resumo atual de cada etapa (para mantê-lo)');
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S531 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch((err) => { console.error('S531 erro inesperado:', err); process.exit(1); });
