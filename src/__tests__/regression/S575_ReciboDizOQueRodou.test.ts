/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S575 (ADR-028, emenda de 26/12/2026: o recibo do objetivo que não conclui diz o que rodou)
 *
 * Origem: um objetivo cancelado já tinha trocado as faixas de uma playlist por um comando. O recibo "O que foi alterado neste
 * objetivo" citou só a memória, porque só as ferramentas de memória e de agenda declaram o que mudam.
 *
 * Regra: quem roda alguma coisa de efeito desconhecido (comando, chamada a um serviço, clique, arquivo gravado) declara o que rodou,
 * inclusive quando falhou ou foi interrompida. Cancelado ou com falha, o objetivo lista isso como fato ("foi executado, e pode ter
 * alterado algo"). Concluído, ou parado à espera da pessoa, não. Leitura e chamada que não chegou a rodar nunca entram.
 *
 * O que é real aqui: comandos de verdade pelo ExecCommandTool, um servidor HTTP local, o GoalStore num banco em memória e o
 * executeStep/buildResult do GoalExecutionLoop. Simulados: o ssh (não há servidor remoto), a página do navegador e o modelo.
 *
 * Execução: npx ts-node src/__tests__/regression/S575_ReciboDizOQueRodou.test.ts
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

const WS = fs.mkdtempSync(path.join(os.tmpdir(), 's575-'));
process.env.WORKSPACE_DIR = WS;
process.env.S575_TOKEN = 'valor-inventado-do-s575-0123456789';

/* eslint-disable @typescript-eslint/no-var-requires */
const cp = require('child_process');
const { ExecCommandTool } = require('../../tools/exec_command') as typeof import('../../tools/exec_command');
const { SshExecTool } = require('../../tools/ssh_exec') as typeof import('../../tools/ssh_exec');
const { ApiRequestTool } = require('../../tools/api_request') as typeof import('../../tools/api_request');
const { BrowserTool } = require('../../tools/browser') as typeof import('../../tools/browser');
const { WriteTool } = require('../../tools/write_tool') as typeof import('../../tools/write_tool');
const { EditTool } = require('../../tools/edit_tool') as typeof import('../../tools/edit_tool');
const { MENSAGEM_TAREFA_CANCELADA, MENSAGEM_ACAO_APROVADA_RODANDO } = require('../../loop/WorkflowTypes') as typeof import('../../loop/WorkflowTypes');
const { OrganizeWorkspaceTool } = require('../../tools/organize_workspace') as typeof import('../../tools/organize_workspace');
const { ToolRegistry } = require('../../core/ToolRegistry') as typeof import('../../core/ToolRegistry');
const { traceManager } = require('../../core/ExecutionTrace') as typeof import('../../core/ExecutionTrace');
const { AgentLoop } = require('../../loop/AgentLoop') as typeof import('../../loop/AgentLoop');
const { execucoesFromTrace } = require('../../loop/GoalExecutionLoop') as typeof import('../../loop/GoalExecutionLoop');
const { GoalOrchestrator } = require('../../loop/GoalOrchestrator') as typeof import('../../loop/GoalOrchestrator');
const { WorkflowEngine } = require('../../loop/WorkflowEngine') as typeof import('../../loop/WorkflowEngine');
const { resultadoNoRastro } = require('../../loop/agentLoopTypes') as typeof import('../../loop/agentLoopTypes');
const { linhaDaExecucao } = require('../../shared/argumentosDaChamada') as typeof import('../../shared/argumentosDaChamada');
const { ocultarCredenciais } = require('../../shared/segredos') as typeof import('../../shared/segredos');
const { executarNoTurno } = require('../../shared/turnCancellation') as typeof import('../../shared/turnCancellation');
const { makeLoop, makeGoal, emptyState, channelContext } = require('./_fixtures/goalLoopHarness') as typeof import('./_fixtures/goalLoopHarness');
/* eslint-enable @typescript-eslint/no-var-requires */

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  ✅ ${message}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${message}`, detail ?? ''); failed++; }
}

const TITULO = '⚙️ Também foi executado, e pode ter alterado algo:';
const TITULO_SO = '⚙️ Foi executado, e pode ter alterado algo:';
const GRAVA = `node -e "require('fs').writeFileSync('faixas.txt','ok')"`;
const FALHA = `node -e "require('fs').writeFileSync('meia.txt','ok');process.exit(3)"`;
const DEMORA = `node -e "setTimeout(()=>{},60000)"`;

async function comandos(): Promise<void> {
    console.log('\n=== S575-1 — comando local ===');
    const tool = new ExecCommandTool();
    const ok = await tool.execute({ command: GRAVA });
    assert(ok.success && fs.existsSync(path.join(WS, 'faixas.txt')) && ok.execucao === `Comando: ${GRAVA}`, 'comando que rodou: declarado', ok);
    const falhou = await tool.execute({ command: FALHA });
    assert(!falhou.success && fs.existsSync(path.join(WS, 'meia.txt')) && falhou.execucao === `Comando: ${FALHA} (terminou com código 3)`, 'comando que falhou no meio também: ele já tinha gravado', falhou);
    const leitura = await tool.execute({ command: 'git --version' });
    assert(leitura.execucao === undefined, 'comando só de leitura: nada a declarar', leitura);
    const vazio = await tool.execute({ command: '' });
    assert(!vazio.success && vazio.execucao === undefined, 'chamada sem comando não rodou: nada a declarar', vazio);

    const parar = new AbortController();
    setTimeout(() => parar.abort(), 2500);
    const cancelado = await executarNoTurno(parar.signal, () => tool.execute({ command: DEMORA }));
    assert(!cancelado.success && cancelado.execucao === `Comando: ${DEMORA} (interrompido antes do fim)`, 'cancelado no meio: declarado como interrompido', cancelado);
    const prazo = await tool.execute({ command: DEMORA, timeout: 2000 });
    assert(prazo.execucao === `Comando: ${DEMORA} (interrompido antes do fim)`, 'limite de tempo: declarado como interrompido', prazo);

    process.env.EXEC_EM_SEGUNDO_PLANO = '1';
    process.env.EXEC_SEGUNDO_PLANO_APOS_S = '2';
    const rapido = await tool.execute({ command: GRAVA });
    assert(rapido.execucao === `Comando: ${GRAVA}`, 'com segundo plano ligado, o que termina a tempo: declarado', rapido);
    const segue = await tool.execute({ command: DEMORA });
    assert(segue.execucao === `Comando: ${DEMORA} (foi para segundo plano)`, 'o que segue em segundo plano: declarado, dizendo isso', segue);
    const consulta = await tool.execute({ acompanhar: segue.processoEmAndamento, acao: 'encerrar' });
    assert(consulta.execucao === undefined, 'acompanhar o mesmo comando não o declara de novo', consulta);
    delete process.env.EXEC_EM_SEGUNDO_PLANO;
}

async function remotos(): Promise<void> {
    console.log('\n=== S575-2 — comando em outra máquina (ssh simulado) ===');
    const original = cp.execFile;
    const rodar = async (command: string, erro: Record<string, unknown> | null, stdout = '', stderr = '') => {
        cp.execFile = (_f: string, _a: string[], _o: unknown, cb: (e: unknown, o: string, s: string) => void) => cb(erro && Object.assign(new Error('Command failed: ssh'), erro), stdout, stderr);
        try { return await new SshExecTool().execute({ host: 'teste@maquina', command }); } finally { cp.execFile = original; }
    };
    const REINICIAR = 'systemctl restart musica';
    assert((await rodar(REINICIAR, null, 'ok')).execucao === `Comando em teste@maquina: ${REINICIAR}`, 'comando remoto que rodou: declarado');
    assert((await rodar(REINICIAR, { code: 5 }, '', 'unit not found')).execucao === `Comando em teste@maquina: ${REINICIAR} (terminou com código 5)`, 'terminou com erro lá: declarado');
    assert((await rodar(REINICIAR, { killed: true, signal: 'SIGTERM', code: null }, 'parou')).execucao === `Comando em teste@maquina: ${REINICIAR} (interrompido antes do fim)`, 'interrompido: declarado');
    for (const motivo of ['Permission denied (publickey).', 'Connection refused', 'Connection timed out', 'Host key verification failed.']) {
        const r = await rodar(REINICIAR, { code: 255 }, '', motivo);
        assert(!r.success && r.execucao === undefined, `conexão que não abriu (${motivo}): nada rodou lá`, r);
    }
    assert((await rodar(REINICIAR, { code: 'ENOENT' })).execucao === undefined, 'sem o programa ssh: nada rodou');
    assert((await rodar('df -h', null, 'ok')).execucao === undefined, 'leitura remota: nada a declarar');
}

async function servico(): Promise<void> {
    console.log('\n=== S575-3 — chamada a um serviço (servidor local) ===');
    let recebidas = 0;
    const servidor = http.createServer((req, res) => {
        recebidas++;
        if (req.url!.startsWith('/lento')) return;
        if (req.url!.startsWith('/cai')) { req.socket.destroy(); return; }
        res.statusCode = req.url!.startsWith('/erro') ? 500 : 200;
        res.end('{}');
    });
    await new Promise<void>(r => servidor.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(servidor.address() as { port: number }).port}`;
    const api = new ApiRequestTool();
    const ok = await api.execute({ method: 'POST', url: `${base}/rest/updatePlaylist?u=ana&p=chave-da-ana`, body: '{}' });
    assert(ok.success && ok.execucao === `Chamada: POST ${base}/rest/updatePlaylist`, 'POST: declarado só o endereço, sem o que vem depois do "?"', ok);
    const erro = await api.execute({ method: 'DELETE', url: `${base}/erro` });
    assert(erro.execucao === `Chamada: DELETE ${base}/erro (respondeu com erro 500)`, 'resposta de erro: declarado com o código', erro);
    const get = await api.execute({ method: 'GET', url: `${base}/lista` });
    assert(get.success && get.execucao === undefined, 'GET: nada a declarar', get);
    const antes = recebidas;
    const lento = await api.execute({ method: 'POST', url: `${base}/lento`, timeout: 400 });
    assert(recebidas === antes + 1 && lento.execucao === `Chamada: POST ${base}/lento (sem resposta)`, 'sem resposta no prazo: o serviço recebeu, então é declarado', lento);
    const caiu = await api.execute({ method: 'POST', url: `${base}/cai` });
    assert(!caiu.success && caiu.execucao === `Chamada: POST ${base}/cai (sem resposta)`, 'conexão que caiu depois de aberta: declarado', caiu);
    servidor.closeAllConnections();
    await new Promise<void>(r => servidor.close(() => r()));
    const recusada = await api.execute({ method: 'POST', url: `${base}/rest/updatePlaylist` });
    assert(!recusada.success && recusada.execucao === undefined, 'conexão recusada: nada chegou ao serviço', recusada);
}

async function arquivosEPagina(): Promise<void> {
    console.log('\n=== S575-4 — arquivo gravado e clique numa página (página simulada) ===');
    const nota = path.join(WS, 'nota.md');
    const w = await new WriteTool().execute({ path: 'nota.md', content: 'Lista de faixas para conferir com calma no fim do dia.' });
    assert(w.success && w.execucao === linhaDaExecucao('Arquivo gravado', nota), 'write: declarado', w);
    const e = await new EditTool().execute({ path: 'nota.md', append: true, content: '\nmais uma' });
    assert(e.success && e.execucao === linhaDaExecucao('Arquivo gravado', nota), 'edit: declarado', e);
    const semAlvo = await new EditTool().execute({ path: 'nota.md', oldText: 'texto que não está lá', newText: 'x' });
    assert(!semAlvo.success && semAlvo.execucao === undefined, 'edit que não mudou nada: nada a declarar', semAlvo);

    const vazia = fs.mkdtempSync(path.join(os.tmpdir(), 's575-org-'));
    process.env.WORKSPACE_DIR = vazia;
    const nada = await new OrganizeWorkspaceTool(new (require('better-sqlite3'))(':memory:')).execute({});
    assert(nada.execucao === undefined, 'organizar uma pasta vazia: nada foi movido, nada a declarar', nada);
    for (const f of ['aula_redes_1.md', 'aula_redes_2.md', 'aula_redes_3.html', 'aula_redes_3.pdf']) fs.writeFileSync(path.join(vazia, f), 'conteúdo de exemplo');
    const org = await new OrganizeWorkspaceTool(new (require('better-sqlite3'))(':memory:')).execute({});
    const movidos = 4 - fs.readdirSync(vazia, { withFileTypes: true }).filter(d => d.isFile()).length;
    assert(movidos > 0 && org.execucao === `Pasta de trabalho: ${movidos} arquivo(s) movido(s) para subpastas`, 'organizar: declara quantos arquivos moveu', { org, movidos });
    for (const f of ['aula_fisica_1.md', 'aula_fisica_2.md', 'aula_fisica_3.html']) fs.writeFileSync(path.join(vazia, f), 'conteúdo de exemplo');
    const doModulo = require('fs');   // o `import * as fs` é só leitura
    const mover = doModulo.renameSync;
    doModulo.renameSync = () => { throw new Error('arquivo em uso'); };
    const presos = await new OrganizeWorkspaceTool(new (require('better-sqlite3'))(':memory:')).execute({});
    doModulo.renameSync = mover;
    assert(/0 arquivo\(s\) movido/.test(presos.output) && presos.execucao === undefined, 'organizar sem conseguir mover nenhum: nada a declarar', presos);
    process.env.WORKSPACE_DIR = WS;

    let lerFalha = false;
    let temBotao = true;
    const pagina = {
        url: () => 'https://loja.exemplo/carrinho?q=segredo-digitado', title: async () => 'Loja',
        evaluate: async () => { if (lerFalha) throw new Error('a página fechou'); return { texto: 'Página da loja', elementos: [] }; },
        waitForSelector: async () => (temBotao ? { click: async () => {} } : null), waitForNetworkIdle: async () => {},
        locator: () => ({ setTimeout: () => ({ fill: async () => {} }) }), keyboard: { press: async () => {} },
    };
    const nav = new BrowserTool();
    nav.setContext('1', 'teste');
    (nav as any).paginas.set('teste:1', { contexto: {}, pagina, digitados: new Set() });
    const clique = await nav.execute({ action: 'click', text: 'Finalizar' });
    assert(clique.execucao === 'Página: clique em "Finalizar" em loja.exemplo', 'clique: declarado com o site, sem o endereço inteiro', clique);
    lerFalha = true;
    const cliqueSemLeitura = await nav.execute({ action: 'click', selector: '#pagar' });
    assert(!cliqueSemLeitura.success && cliqueSemLeitura.execucao === 'Página: clique em "#pagar" em loja.exemplo', 'clicou e a leitura falhou: o clique continua declarado', cliqueSemLeitura);
    lerFalha = false;
    const envio = await nav.execute({ action: 'type', selector: '#busca', value: 'segredo-digitado', submit: true });
    assert(envio.execucao === 'Página: envio do campo "#busca" em loja.exemplo' && !JSON.stringify(envio).includes('segredo-digitado'), 'campo enviado: declarado sem o valor digitado', envio);
    assert((await nav.execute({ action: 'type', selector: '#busca', value: 'abc' })).execucao === undefined, 'só digitar, sem enviar: nada a declarar');
    assert((await nav.execute({ action: 'text' })).execucao === undefined, 'ler a página: nada a declarar');
    temBotao = false;
    assert((await nav.execute({ action: 'click', text: 'Não existe' })).execucao === undefined, 'botão que não existe: não houve clique');
}

function linha(): void {
    console.log('\n=== S575-5 — a linha: uma só, curta e sem senha ===');
    assert(linhaDaExecucao('Comando', 'a\n  b\tc') === 'Comando: a b c', 'várias linhas viram uma');
    const longa = linhaDaExecucao('Comando', 'x'.repeat(500), 'terminou com código 1');
    assert(longa === `Comando: ${'x'.repeat(160)}… (terminou com código 1)`, 'comando longo: cortado com o corte à vista, e o fim continua lá', longa);
    const segredo = linhaDaExecucao('Comando', `enviar --chave ${process.env.S575_TOKEN}`);
    assert(!segredo.includes('valor-inventado'), 'o valor de um segredo conhecido não aparece', segredo);
    const noCorte = linhaDaExecucao('Comando', `${'y'.repeat(140)} ${process.env.S575_TOKEN}`);
    assert(!noCorte.includes('valor-inventado'), 'nem pela metade, quando o corte cai em cima dele', noCorte);

    // Senhas que o cofre não conhece, em formatos que só aparecem num comando ou num endereço. Todas inventadas.
    const BOT = `123456789:${'Aa1_'.repeat(8)}xyz`;
    const OCULTA = '<CREDENCIAL_OCULTADA>';
    for (const [texto, esperado] of [
        [`POST https://api.telegram.exemplo/bot${BOT}/sendMessage`, `POST https://api.telegram.exemplo/bot${OCULTA}/sendMessage`],
        [`POST https://hooks.exemplo/services/T01234567/B01234567/${'x1'.repeat(12)}`, `POST https://hooks.exemplo/services/T01234567/B01234567/${OCULTA}`],
        [`POST https://chat.exemplo/api/webhooks/123456789012345678/${'k_9'.repeat(10)}`, `POST https://chat.exemplo/api/webhooks/123456789012345678/${OCULTA}`],
        ['curl -u ana:flor https://x.exemplo', `curl -u ana:${OCULTA} https://x.exemplo`],
        ['curl --user "ana:flor do campo" https://x.exemplo', `curl --user "ana:${OCULTA}" https://x.exemplo`],
        ["curl -s -uana:flor 'https://x.exemplo'", `curl -s -uana:${OCULTA} 'https://x.exemplo'`],
        ['mysql -h banco -pflor -e "drop table x"', `mysql -h banco -p${OCULTA} -e "drop table x"`],
        ["mysqldump -p'flor do campo' loja", `mysqldump -p${OCULTA} loja`],
        ['sshpass -p flor ssh ana@maquina', `sshpass -p ${OCULTA} ssh ana@maquina`],
        ['redis-cli -h banco -a flor FLUSHALL', `redis-cli -h banco -a ${OCULTA} FLUSHALL`],
    ]) assert(ocultarCredenciais(texto).texto === esperado, `sem a senha: ${esperado}`, ocultarCredenciais(texto).texto);
    for (const comum of ['docker run -u 1000:1000 imagem', 'docker run -p 8080:80 imagem', 'mkdir -p pasta/nova', 'mysql -u root -p loja', 'mysql --port=3306 -P3306 loja', 'sudo -u postgres psql -c "select a::text"',
        'git push -u origin main:main', 'ssh -p 2222 ana@maquina', 'iwr -u https://x.exemplo', 'rm -a x; redis-cli ping', 'curl -u ana:<SEGREDO:senha_1> https://x.exemplo', '12:30:45 começou', `porta 8080:${'a'.repeat(35)}`, `quando 1798332437654:${'a'.repeat(35)}`, 'https://x.exemplo/services/lista/nova']) {
        assert(ocultarCredenciais(comum).ocultadas === 0, `comando comum passa inteiro: ${comum}`, ocultarCredenciais(comum).texto);
    }
    for (const [nome, repetido] of [['mysql', 'mysql '], ['redis', 'redis-cli '], ['curl', ' -u a'], ['números', '123456789:']]) {
        const t = Date.now();
        ocultarCredenciais(repetido.repeat(1_000_000 / repetido.length));
        assert(Date.now() - t < 3000, `1 MB feito para travar a busca (${nome}) termina logo`, Date.now() - t);
    }
}

async function doPassoAoRecibo(): Promise<void> {
    console.log('\n=== S575-6 — do passo ao recibo, com o banco de verdade ===');
    ToolRegistry.register(new ExecCommandTool());
    const { loop, goalStore } = makeLoop({ achieved: true, summary: 'ok' });
    const l = loop as any;
    const passo = (id: string, over: object = {}) => ({ id, description: 'Atualizar a playlist', status: 'pending', fallbackSteps: [], ...over }) as any;
    const execucoes = (id: string) => goalStore.getById(id)!.attempts.map(a => a.execucoes ?? null);

    // Passo direto, que dá certo e que falha.
    const direto = makeGoal(goalStore, [passo('p1', { toolName: 'exec_command', toolArgs: { command: GRAVA } }), passo('p2', { toolName: 'exec_command', toolArgs: { command: FALHA } })]);
    for (const p of direto.currentPlan!) await l.executeStep(goalStore.getById(direto.id), p, channelContext, 1, emptyState(direto.id));
    assert(JSON.stringify(execucoes(direto.id)) === JSON.stringify([[`Comando: ${GRAVA}`], [`Comando: ${FALHA} (terminou com código 3)`]]), 'passo direto: gravado na tentativa, no sucesso e na falha', goalStore.getById(direto.id)!.attempts);

    // Etapa do agente: o que as ferramentas dele rodaram vem do rastro. A de um passo anterior não conta de novo.
    const doAgente = async (fim: () => unknown) => {
        const g = makeGoal(goalStore, [passo('a1')]);
        const velho = traceManager.startTrace(g.conversationId, 'passo anterior');
        traceManager.addStep(velho, 'tool_result', resultadoNoRastro('exec_command', { success: true, output: 'ok', execucao: 'Comando: do passo anterior' } as any) as any);
        traceManager.completeTrace(velho, 'completed');
        velho.startTime -= 60_000;
        l.agentLoop.process = async () => {
            const t = traceManager.startTrace(g.conversationId, 'etapa');
            traceManager.addStep(t, 'tool_result', resultadoNoRastro('exec_command', { success: true, output: 'ok', execucao: 'Comando: troca --lista 12' } as any) as any);
            traceManager.addStep(t, 'tool_result', resultadoNoRastro('api_request', { success: false, output: '', error: 'HTTP 500', execucao: 'Chamada: POST https://musica.exemplo (respondeu com erro 500)' } as any) as any);
            traceManager.addStep(t, 'tool_result', resultadoNoRastro('read', { success: true, output: 'ok' } as any) as any);
            traceManager.completeTrace(t, 'completed');
            return fim();
        };
        await l.executeStep(g, g.currentPlan![0], channelContext, 1, emptyState(g.id));
        return g;
    };
    const ESPERADO = JSON.stringify([['Comando: troca --lista 12', 'Chamada: POST https://musica.exemplo (respondeu com erro 500)']]);
    const fins: Array<[string, () => unknown]> = [
        ['etapa que respondeu', () => 'Playlist atualizada com as faixas pedidas.'],
        ['etapa que parou num pedido de aprovação', () => ({ text: 'Preciso de autorização', options: [{ label: 'Aprovar', value: 'auth:approve:txn1' }] })],
        ['etapa que quebrou com erro', () => { throw new Error('o modelo caiu'); }],
        ['etapa em que o modelo ficou fora do ar', () => ({ text: 'sem resposta', providerFailure: { status: 'error', reason: 'fora_do_ar' } })],
        ['etapa com resposta bloqueada pelo verificador', () => ({ text: 'x', groundingBlock: { state: 'UNVALIDATED', unconfirmedClaims: [] } })],
    ];
    for (const [nome, fim] of fins) {
        const g = await doAgente(fim);
        assert(JSON.stringify(execucoes(g.id)) === ESPERADO, `${nome}: o que rodou fica na tentativa`, goalStore.getById(g.id)!.attempts);
    }

    {
        const semRastro = makeGoal(goalStore, [passo('a1')]);
        const velho = traceManager.startTrace(semRastro.conversationId, 'passo anterior');
        traceManager.addStep(velho, 'tool_result', resultadoNoRastro('exec_command', { success: true, output: 'ok', execucao: 'Comando: do passo anterior' } as any) as any);
        traceManager.completeTrace(velho, 'completed');
        velho.startTime -= 60_000;
        l.agentLoop.process = async () => { throw new Error('caiu antes de começar'); };
        await l.executeStep(semRastro, semRastro.currentPlan![0], channelContext, 1, emptyState(semRastro.id));
        assert(execucoes(semRastro.id).flat().filter(Boolean).length === 0, 'etapa que caiu antes de rodar algo: não herda o que o passo anterior rodou', goalStore.getById(semRastro.id)!.attempts);
    }

    console.log('\n=== S575-7 — quando a segunda lista aparece ===');
    const recibo = (id: string, success: boolean, texto?: string): string => l.buildResult(goalStore.getById(id), success, 1, 0, texto).finalOutput;
    const g = makeGoal(goalStore, []);
    const tentativa = { planStepId: 'p', planStepDescription: 'x', toolName: 'exec_command', args: {}, result: 'success', output: 'ok', durationMs: 1, timestamp: Date.now() };
    goalStore.addAttempt(g.id, { ...tentativa, execucoes: ['Comando: python atualiza_playlist.py --lista 12', 'Chamada: POST https://musica.exemplo/rest/updatePlaylist'] } as any);
    // A quebra das linhas é da mesma função que já escrevia o recibo; o que tem "_" sai entre crases (literal no Telegram).
    const soExecucao = recibo(g.id, false, '⏹ O objetivo foi cancelado.');
    assert(soExecucao === `⏹ O objetivo foi cancelado.\n\n${TITULO_SO}\n• \`Comando: python atualiza_playlist.py --lista 12\`\n• Chamada: POST https://musica.exemplo/rest/updatePlaylist`,
        'sem mudança declarada: só a lista do que rodou, sem "também"', soExecucao);
    goalStore.addAttempt(g.id, { ...tentativa, alteracoes: ['Atualizou: "Playlist favorita"'], execucoes: ['Comando: python atualiza_playlist.py --lista 12'] } as any);
    const cancelado = recibo(g.id, false, '⏹ O objetivo foi cancelado.');
    assert(cancelado.includes('📝 O que foi alterado neste objetivo:\n• Atualizou: "Playlist favorita"\n\n' + TITULO) && cancelado.includes('--lista 12 (2 vezes)'), 'cancelado: as duas listas, e o repetido vira "2 vezes"', cancelado);
    const concluido = recibo(g.id, true, 'Playlist atualizada.');
    assert(!concluido.includes('⚙️') && concluido.includes('📝'), 'concluído: o recibo fica como era', concluido);
    for (const [nome, patch] of [['aprovação', { status: 'blocked', pendingTxnId: 'txn-9' }], ['resposta', { status: 'blocked', perguntaPendente: 'Qual lista?' }]] as Array<[string, any]>) {
        goalStore.update(g.id, patch);
        assert(!recibo(g.id, false, 'Preciso de você.').includes('⚙️'), `parado à espera de uma ${nome}: ainda não terminou, sem a lista`);
        goalStore.update(g.id, { status: 'executing', pendingTxnId: undefined, perguntaPendente: undefined } as any);
    }
    goalStore.update(g.id, { status: 'blocked' } as any);
    assert(recibo(g.id, false, 'Não consegui.').includes(TITULO), 'encerrado por bloqueio, sem nada a esperar da pessoa: a lista aparece');

    const muitas = AgentLoop.reciboDoObjetivo('Parou.', [{ execucoes: Array.from({ length: 13 }, (_, i) => `Comando: passo ${i + 1}`) }], true);
    assert(muitas.includes('• …e mais 3 antes destas\n• Comando: passo 4\n') && muitas.trimEnd().endsWith('• Comando: passo 13') && !muitas.includes('passo 3\n'), 'muitas: as 10 últimas, dizendo quantas ficaram de fora', muitas);
    assert(AgentLoop.reciboDoObjetivo('Parou.', [{}], true) === 'Parou.', 'nada rodou: nenhuma lista');
    const deNovo = AgentLoop.reciboDoObjetivo('Parou.', [{ execucoes: ['Comando: troca', ...Array.from({ length: 10 }, (_, i) => `Comando: passo ${i + 1}`), 'Comando: troca'] }], true);
    assert(deNovo.trimEnd().endsWith('• Comando: passo 10\n• Comando: troca (2 vezes)') && deNovo.includes('• …e mais 1 antes destas\n• Comando: passo 2\n'), 'o que rodou no começo e de novo no fim aparece como o último', deNovo);

    console.log('\n=== S575-8 — ação aprovada, e cancelar no botão ===');
    const motor = new WorkflowEngine(new (require('better-sqlite3'))(':memory:'));
    for (const [command, fimEsperado] of [[GRAVA, ''], [FALHA, ' (terminou com código 3)']]) {
        const txn: any = motor.createTransaction('conv-s575', 'exec_command', { command }, {} as any);
        const r = await motor.resume(typeof txn === 'string' ? txn : txn.id, 'approved', n => ToolRegistry.get(n));
        assert(r?.acao?.execucao === `Comando: ${command}${fimEsperado}`, `ação aprovada${fimEsperado}: o que rodou volta para o objetivo`, r);
    }
    // Do motor de volta ao objetivo: passo de ferramenta, etapa do agente e ação aprovada que falhou.
    l.runLoop = async () => ({});
    l.handleFailedOutcome = l.handleBlockedOutcome = async () => ({ earlyReturn: true, result: {} });
    const acao = { tool: 'exec_command', args: { command: GRAVA }, execucao: 'Comando: aprovado' };
    for (const [nome, over, falha] of [
        ['passo de ferramenta', { toolName: 'exec_command', toolArgs: { command: GRAVA } }, undefined],
        ['etapa do agente', {}, undefined],
        ['ação aprovada que falhou', { toolName: 'exec_command', toolArgs: { command: GRAVA } }, { error: 'terminou com código 3' }],
    ] as Array<[string, object, any]>) {
        const parado = makeGoal(goalStore, [passo('b1', over)], { status: 'blocked', pendingTxnId: 'txn-b' } as any);
        await l.resumeGoal(goalStore.getById(parado.id), channelContext, 'ok', undefined, undefined, undefined, falha, acao);
        assert(JSON.stringify(execucoes(parado.id)) === '[["Comando: aprovado"]]', `${nome}: a ação aprovada fica na tentativa, uma vez só`, goalStore.getById(parado.id)!.attempts);
    }

    const orq = Object.create(GoalOrchestrator.prototype);
    orq.goalStore = { getByTxnId: () => goalStore.getById(g.id), update: () => {} };
    const recusado = await orq.abortGoalFromAuth('txn-9') as string;
    assert(recusado.startsWith('❌ Ação cancelada.') && recusado.includes(TITULO), 'cancelar no botão de aprovação: o que já tinha rodado aparece', recusado);

    console.log('\n=== S575-9 — cancelar com o objetivo parado, e pedido novo por cima dele ===');
    // Parado à espera da pessoa, nenhum laço vai escrever a mensagem final: antes, "/cancelar" respondia sem recibo nenhum.
    const parar = (over: Record<string, unknown>, rodando = false) => {
        const alvo = makeGoal(goalStore, [], { sessionKey: 'teste:u575' } as any);
        goalStore.addAttempt(alvo.id, { ...tentativa, alteracoes: ['Atualizou: "Playlist favorita"'], execucoes: ['Comando: troca --lista 12'] } as any);
        goalStore.update(alvo.id, over as any);
        const o = Object.assign(Object.create(GoalOrchestrator.prototype), {
            goalStore, turnosAtivos: new Map(), aprovacoesEmAndamento: new Map(), complementosAntesDoGoal: new Map(), executionLoop: { estaExecutando: () => rodando },
        });
        return { o, alvo };
    };
    let registrado: ((m: any) => Promise<string>) | undefined;
    const responder = async (o: unknown): Promise<string> => {
        const { registerCommands } = require('../../core/agentControllerCommands');
        registerCommands({ registerPriorityCommand: (c: string, h: any) => { if (c === '/cancelar') registrado = h; }, registerCommand: () => {} },
            {}, {}, {}, {}, { telegramAllowedUserIds: [] }, { cancel: () => {} }, o);
        return registrado!({ channel: 'teste', userId: 'u575' });
    };
    const LISTAS = '\n\n📝 O que foi alterado neste objetivo:\n• Atualizou: "Playlist favorita"\n\n' + TITULO + '\n• Comando: troca --lista 12';
    for (const [nome, over] of [['uma aprovação', { status: 'blocked', pendingTxnId: 'txn-c' }], ['uma resposta', { status: 'blocked', perguntaPendente: 'Qual lista?' }]] as Array<[string, any]>) {
        const { o, alvo } = parar(over);
        const resposta = await responder(o);
        assert(resposta === `⏹ Operação cancelada.${LISTAS}` && goalStore.getById(alvo.id)!.status === 'abandoned', `/cancelar à espera de ${nome}: a resposta traz o recibo`, resposta);
        assert(await responder(o) === '⏹ Nada em andamento para cancelar.', 'cancelar de novo: nada em andamento');
    }
    const rodando = await responder(parar({ status: 'executing' }, true).o);
    assert(rodando === '⏹ Operação cancelada.', 'objetivo rodando: o recibo vem na mensagem final do laço, não duas vezes', rodando);

    // Achado no teste real (26/12): a ação aprovada pelo botão ainda rodava, e o "/cancelar" não dizia.
    for (const comObjetivo of [true, false]) {
        const motor = new WorkflowEngine();
        const txn = motor.createTransaction(comObjetivo ? 'canal-575' : 'u575', 'exec_command', { command: 'troca --lista 12' }, { workflow: 'teste' } as any);
        const { o } = parar(comObjetivo ? { status: 'blocked', pendingTxnId: txn.id } : { status: 'completed' });
        o.workflowEngine = motor;
        let durante = '';
        await motor.resume(txn.id, 'approved', () => ({ name: 'exec_command', description: '', parameters: { type: 'object', properties: { command: { type: 'string' } } },
            execute: async () => { durante = await responder(o); return { success: true, output: 'ok' }; } }) as any);
        assert(comObjetivo ? durante === `${MENSAGEM_TAREFA_CANCELADA}${LISTAS}` : durante === MENSAGEM_ACAO_APROVADA_RODANDO, `ação aprovada rodando, ${comObjetivo ? 'de um' : 'fora de um'} objetivo: a resposta diz`, durante);
        assert(await responder(o) === '⏹ Nada em andamento para cancelar.', 'depois que ela termina: nada em andamento');
    }

    // Aprovada por texto e cancelada no meio: quando ela para, o objetivo já não existe, e o recibo do /cancelar já saiu sem ela.
    const semObjetivo = Object.assign(Object.create(GoalOrchestrator.prototype), { goalStore: { getByTxnId: () => null } });
    const orfa = await semObjetivo.resumeFromAuth('txn-e', '', undefined, undefined, { error: 'interrompido' }, { tool: 'exec_command', args: {}, execucao: 'Comando: troca --lista 12 (interrompido antes do fim)' });
    assert(orfa.startsWith('⏹ A ação aprovada parou') && orfa.endsWith(`${TITULO_SO}\n• Comando: troca --lista 12 (interrompido antes do fim)`), 'ação que termina depois do cancelamento: a resposta diz o que rodou', orfa);
    const orfaMemoria = await semObjetivo.resumeFromAuth('txn-e', 'ok', undefined, 'Apagou: "Nota"', undefined, { tool: 'memory_write', args: {} });
    assert(orfaMemoria.includes('📝 O que foi alterado no pedido anterior:\n• Apagou: "Nota"') && !orfaMemoria.includes('⚙️'), 'e o que ela alterou na memória', orfaMemoria);

    const aviso = (over: Record<string, unknown>, acaoRodando?: boolean): string => (GoalOrchestrator as any).avisoDoObjetivoEncerrado({ status: 'blocked', attempts: [], ...over }, acaoRodando);
    const FEITO = [{ alteracoes: ['Atualizou: "Playlist favorita"'], execucoes: ['Comando: troca --lista 12'] }];
    const comAprovacao = aviso({ pendingTxnId: 'txn-d', attempts: FEITO });
    assert(/^⚠️ \*Atenção:\* havia uma solicitação pendente de autorização/.test(comAprovacao) && comAprovacao.includes('no pedido anterior:') && comAprovacao.includes('• Comando: troca --lista 12'),
        'pedido novo encerra o que esperava aprovação: o aviso diz o que ele já tinha rodado', comAprovacao);
    assert(!aviso({ pendingTxnId: 'txn-d' }).includes('⚙️') && aviso({ pendingTxnId: 'txn-d' }).startsWith('⚠️'), 'sem nada rodado: o aviso de sempre');
    assert(aviso({ perguntaPendente: 'Qual?', attempts: FEITO }).includes('esperava uma resposta sua') && aviso({ perguntaPendente: 'Qual?' }) === '', 'esperava uma resposta: avisa só se algo rodou');
    const comRodando = aviso({ pendingTxnId: 'txn-d', attempts: FEITO }, true);
    assert(!comRodando.includes('cancelada') && comRodando.includes('já tinha começado e pode ir até o fim') && comRodando.includes('• Comando: troca --lista 12'), 'a ação aprovada está rodando: o aviso não diz que foi cancelada', comRodando);
    assert(aviso({ status: 'completed', attempts: FEITO }) === '' && (GoalOrchestrator as any).avisoDoObjetivoEncerrado(null) === '', 'objetivo que não estava parado: sem aviso');
    const orqSrc = fs.readFileSync(path.join(__dirname, '../../loop/GoalOrchestrator.ts'), 'utf8');
    const depoisDoAviso = orqSrc.slice(orqSrc.indexOf('const comAviso ='), orqSrc.indexOf('private static avisoDoObjetivoEncerrado'));
    const saidas = depoisDoAviso.match(/\breturn\b[^\n]*/g) ?? [];
    assert(saidas.length === 8 && saidas.every(s => s.startsWith('return comAviso(')), 'depois de encerrar o objetivo anterior, nenhuma saída deixa o aviso para trás', saidas);
    assert(/avisoDoObjetivoEncerrado\(currentActiveGoal, acaoDoAnteriorRodando\)/.test(orqSrc), 'o aviso recebe se a ação aprovada está rodando');

    assert(execucoesFromTrace([{ type: 'tool_call', data: { execucao: 'x' } }, { type: 'tool_result', data: {} }, { type: 'tool_result' }]).length === 0, 'rastro sem execução: lista vazia');
}

async function main(): Promise<void> {
    await comandos();
    await remotos();
    await servico();
    await arquivosEPagina();
    linha();
    await doPassoAoRecibo();
    console.log(`\nS575: ${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
