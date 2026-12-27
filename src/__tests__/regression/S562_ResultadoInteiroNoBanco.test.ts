/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S562 (ADR-061)
 * O resultado inteiro de uma ferramenta fica no banco, com uma referência, e pode ser lido e procurado depois.
 *
 * ORIGEM (24/12/2026, medição de 1.047 traces): o corte da ferramenta e o registro do objetivo guardavam só um trecho. Para ver
 * o resto, o agente repetia o comando; depois de uma pausa para aprovação, o texto mandava "o resto não está disponível".
 *
 * REGRESSÃO SE: o meio de uma saída cortada ficar inalcançável; a pausa ou o reinício perder um resultado; uma conversa ler o de
 * outra; um segredo chegar ao banco; a limpeza contar dia sem uso, ou apagar o resultado de um objetivo vivo; ou uma falha do
 * banco derrubar a ferramenta.
 *
 * Execução: npx ts-node src/__tests__/regression/S562_ResultadoInteiroNoBanco.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { openDatabase } from '../../core/agentControllerSetup';
import { AgentController } from '../../core/AgentController';
import { registerCommands } from '../../core/agentControllerCommands';
import { ToolRegistry } from '../../core/ToolRegistry';
import { MessageBus, MENSAGEM_JA_GRAVADA } from '../../channels/MessageBus';
import { DashboardMemoryRepository } from '../../dashboard/DashboardMemoryRepository';
import { GoalExecutionLoop, subToolHistoryFromTrace } from '../../loop/GoalExecutionLoop';
import { GoalOrchestrator } from '../../loop/GoalOrchestrator';
import { StepSemanticValidator } from '../../loop/StepSemanticValidator';
import { GoalStore } from '../../loop/GoalStore';
import { motivoDaFalhaParaOModelo, avisoDoTrecho, textoDaAcaoJaExecutada, type ToolResult } from '../../loop/agentLoopTypes';
import { blocoDosResultadosGuardados, ResultadosDeFerramenta, TAMANHO_MAXIMO_GUARDADO, usarResultadosDeFerramenta } from '../../memory/ResultadosDeFerramenta';
import { linhasDoFiltro } from '../../shared/orcamentoDeTexto';
import { guardarSegredo, ocultarCredenciais, protegerEntrada } from '../../shared/segredos';
import { executarNaConversa } from '../../shared/turnCancellation';
import { ExecCommandTool } from '../../tools/exec_command';
import { BrowserTool } from '../../tools/browser';
import { ReadDocumentTool } from '../../tools/read_document';
import { inflateRawSync } from 'zlib';
import { WebNavigateTool } from '../../tools/web_navigate';
import { buildAttemptFactsBlock, GoalPlanner } from '../../loop/GoalPlanner';
import { MemoryManager } from '../../memory/MemoryManager';
import { SessionContext } from '../../session/SessionContext';
import { SessionManager } from '../../session/SessionManager';
import { channelContext, fakeProviderFactory, makeGoal } from './_fixtures/goalLoopHarness';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const PASTA = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s562-'));
const ARQUIVO = path.join(PASTA, 'teste.db');
const ANA = 'telegram:ana', BIA = 'telegram:bia';
const SENHA = 'Falsa-Do-Cofre-7731';
let db: Database.Database;
let hoje = new Date(2026, 0, 1, 12);
const abrir = (): ResultadosDeFerramenta => { db = openDatabase(ARQUIVO); const r = new ResultadosDeFerramenta(db, () => hoje); usarResultadosDeFerramenta(r); return r; };
const usar = (conversa: string, tool: string, args: Record<string, unknown>) => executarNaConversa(conversa, () => ToolRegistry.get(tool)!.execute(args) as Promise<ToolResult>);
const linhas = (): Array<{ id: string; texto: string; conversa: string }> =>
    (db.prepare('SELECT * FROM resultados_de_ferramenta ORDER BY rowid').all() as any[]).map(l => ({ ...l, texto: inflateRawSync(l.texto).toString('utf8') }));

/** Uma ferramenta de teste que devolve o que mandarem. */
let devolve: ToolResult = { success: true, output: '' };
const falsa = (name: string) => ({ name, description: 'teste', parameters: { type: 'object', properties: {} }, execute: async () => devolve });

const goal = (attempts: unknown[], currentPlan: unknown[] = []) => ({ id: 'g1', sessionKey: ANA, conversationId: 'ana', userIntent: 'x', objective: 'x', status: 'executing', planGeneration: 0, attempts, currentPlan }) as never;
const tentativa = (extra: Record<string, unknown>) => ({ id: 'a', planStepId: 'step_1', toolName: 'exec_command', args: { command: 'listar' }, result: 'success', durationMs: 1, executedAt: 1, planGeneration: 0, ...extra });
const secao = (g: never, passo: unknown): string => GoalExecutionLoop.secaoDoPlanoParaEtapa(g, passo as never, { saidasCompletas: new Map() } as never, 60_000);

async function main(): Promise<void> {
    guardarSegredo('teste562', SENHA, path.join(PASTA, '.env'));
    let r = abrir();
    new GoalStore(db);
    ToolRegistry.register(new ExecCommandTool());
    ToolRegistry.register(new ReadDocumentTool());
    ToolRegistry.register(falsa('falsa562') as never);
    ToolRegistry.register(falsa('send_document') as never);

    console.log('\n=== S562-1 — comando com 20 mil linhas: a linha do meio é achada sem repetir o comando ===');
    const script = path.join(PASTA, 'listar.js');
    fs.writeFileSync(script, `for (let i = 1; i <= 20000; i++) console.log('registro ' + i + ' codigo C' + (i * 7));`);
    const saida = await usar(ANA, 'exec_command', { command: `node "${script}"` });
    const id = saida.resultado?.id ?? '';
    assert(saida.success && saida.output.length < 17_000 && !saida.output.includes('registro 10000 '), 'o agente vê só a prévia', saida.output.length);
    assert(!!id && saida.output.includes(`filename="${id}"`) && /só \d+ de \d+ caracteres; o que ficou de fora você ainda não viu.*O resultado inteiro está guardado/.test(saida.output), 'a prévia diz quanto faltou ver e onde está o inteiro', saida.output.slice(-300));
    assert(saida.textoInteiro === undefined, 'o texto inteiro não segue para o contexto');
    const achou = await usar(ANA, 'read_document', { filename: id, procurar: 'Registro 10000 ' });
    assert(achou.output.includes('registro 10000 codigo C70000') && achou.output.includes('linha 10000,') && achou.output.length < 1000, 'procurar devolve a linha, o número e a posição', achou.output);
    const posicao = Number(/caractere (\d+)\]/.exec(achou.output)?.[1]);
    const meio = await usar(ANA, 'read_document', { filename: id, start_char: posicao });
    assert(/^registro 10000 /m.test(meio.output) && /start_char=\d+/.test(meio.output), 'a posição achada abre o texto ali e diz como continuar', meio.output.slice(0, 200));
    const guardado = r.ler(id, ANA);
    assert(guardado.situacao === 'achado' && guardado.resultado.completo && guardado.resultado.texto.split('\n').length === 20000, 'o banco tem as 20 mil linhas');

    const linha = db.prepare('SELECT mostrado, tamanho FROM resultados_de_ferramenta WHERE id = ?').get(id) as { mostrado: number; tamanho: number };
    assert(linha.mostrado <= 16_000 && linha.tamanho > 500_000, 'o banco sabe quanto o agente viu e quanto existe', linha);
    const doComeco = await usar(ANA, 'read_document', { filename: id });
    assert(/start_char=1\d{4}; para ir direto às linhas que interessam, use procurar ou sem\. O que ficou de fora você ainda não viu/.test(doComeco.output) && !/resultado inteiro está guardado/.test(doComeco.output), 'lido do começo: diz como continuar, uma vez só', doComeco.output.slice(-300));
    assert(linhas().filter(l => l.texto.length > 100_000).length === 1, 'reler guarda só a página lida, nunca o resultado inteiro outra vez');

    console.log('\n=== S562-2 — cada conversa só lê o seu, e o reinício não perde nada ===');
    const alheio = await usar(BIA, 'read_document', { filename: id });
    assert(!alheio.success && /não existe nesta conversa/.test(alheio.error ?? '') && !/registro/.test(alheio.error ?? ''), 'outra conversa não lê, nem fica sabendo que existe', alheio.error);
    const semConversa = await ToolRegistry.get('read_document')!.execute({ filename: id }) as ToolResult;
    assert(!semConversa.success, 'fora de uma conversa, nada é lido');
    db.close();
    r = abrir();
    assert((await usar(ANA, 'read_document', { filename: id, procurar: 'registro 19999 ' })).output.includes('C139993'), 'depois de reabrir o banco, a referência continua válida');

    console.log('\n=== S562-3 — o que é guardado, e o que não é ===');
    assert((db.prepare('SELECT MAX(length(texto)) AS n FROM resultados_de_ferramenta').get() as { n: number }).n < 573_023 / 3, 'o texto vai comprimido: menos escrita, menos espera do disco');
    const antes = linhas().length;
    devolve = { success: true, output: 'curto' };
    assert((await usar(ANA, 'falsa562', {})).resultado === undefined && linhas().length === antes, 'saída que cabe no registro do objetivo não vai para o banco');
    devolve = { success: true, output: 'andamento '.repeat(100), processoEmAndamento: { id: 'p1' } as never };
    await usar(ANA, 'falsa562', {});
    devolve = { success: true, output: 'conteudo entregue '.repeat(100) };
    await usar(ANA, 'send_document', {});
    await (ToolRegistry.get('falsa562')!.execute({}));
    assert(linhas().length === antes, 'estado de comando em andamento, entrega e chamada fora de conversa também não');
    const inteira = await usar(ANA, 'falsa562', {});
    assert(!!inteira.resultado && inteira.output === devolve.output, 'saída que não foi cortada é guardada, sem nota no texto');
    devolve = { success: false, output: '', error: `comeco ${'x'.repeat(4000)} FIM-DO-ERRO` };
    const erro = await usar(ANA, 'falsa562', {});
    const motivo = motivoDaFalhaParaOModelo(erro);
    assert(motivo.includes('comeco') && motivo.includes('FIM-DO-ERRO') && motivo.includes(erro.resultado?.id ?? '?') && motivo.length < 2000, 'erro longo: começo, fim e onde está o inteiro', motivo.slice(-300));

    console.log('\n=== S562-4 — senhas e credenciais não chegam ao banco ===');
    const chave = 'sk-FalsaFalsaFalsaFalsa1234', portador = 'abcDEF1234567890falso';
    devolve = { success: true, output: 'ok', textoInteiro: { texto: `${'linha comum\n'.repeat(60)}senha ${SENHA}\nchave ${chave}\nAuthorization: Bearer ${portador}\nSet-Cookie: sid=valorfalso99; Path=/\nDB_PASSWORD=Outra-Falsa-88\n<apiKey>XmlFalsa-55</apiKey>\n` } };
    const comCredencial = await usar(ANA, 'falsa562', {});
    const noBanco = linhas().at(-1)!.texto;
    assert(![SENHA, chave, portador, 'valorfalso99', 'Outra-Falsa-88', 'XmlFalsa-55'].some(v => noBanco.includes(v)), 'nenhum dos seis valores foi gravado', noBanco.slice(-300));
    assert(noBanco.includes('<SEGREDO:teste562>') && noBanco.includes('linha comum'), 'a senha do cofre vira o marcador, e o resto do texto fica');
    const lida = await usar(ANA, 'read_document', { filename: comCredencial.resultado!.id });
    assert(/5 trecho\(s\) com cara de credencial/.test(lida.output), 'a leitura diz quantos trechos foram ocultados', lida.output.slice(0, 300));
    const navegador = new BrowserTool();
    const DIGITADO = 'Girassol2026x';
    Object.assign(navegador, { executarAcao: async () => {
        (navegador as unknown as { paginas: Map<string, unknown> }).paginas.set(':ana', { digitados: new Set([DIGITADO]) });
        return { success: true, output: `URL: https://exemplo.com/?q=${DIGITADO}`, textoInteiro: { texto: `URL: https://exemplo.com/?q=${DIGITADO}\n${'linha da pagina\n'.repeat(100)}` } };
    } });
    navegador.setContext('ana', '');
    ToolRegistry.register(navegador);
    const digitou = await usar(ANA, 'browser', { action: 'type', selector: '#senha', value: DIGITADO, submit: true });
    const gravado = db.prepare('SELECT * FROM resultados_de_ferramenta WHERE id = ?').get(digitou.resultado?.id) as { texto: Buffer; pedido: string };
    assert(inflateRawSync(gravado.texto).toString('utf8').includes('?q=[digitado]') && !inflateRawSync(gravado.texto).toString('utf8').includes(DIGITADO), 'o que se digita numa página não fica no texto guardado');
    assert(gravado.pedido.includes('#senha') && gravado.pedido.includes('[13 caracteres não guardados · ') && !gravado.pedido.includes(DIGITADO), 'nem no pedido', gravado.pedido);
    for (const comum of ['author: Fulano.Silva99', 'total_tokens=123456', 'token = getToken()', 'password: process.env.DB_PASSWORD', 'WHATSAPP_AUTH_DIR=./data/auth1', 'isso sera bem dito aqui']) {
        assert(ocultarCredenciais(comum).ocultadas === 0, `texto comum passa: ${comum}`, ocultarCredenciais(comum).texto);
    }
    for (const m of ['usa a senha <SEGREDO:teste562> no site', 'senha: <SEGREDO:teste562>', 'a chave é <SEGREDO:teste562>']) {
        assert(ocultarCredenciais(m).texto === m && protegerEntrada(m, path.join(PASTA, '.env')).texto === m, `o marcador do cofre não é tomado por uma senha: ${m}`, protegerEntrada(m, path.join(PASTA, '.env')));
    }
    for (const s of [SENHA, chave]) {
        r.guardar({ ferramenta: 'agentloop', pedido: 'p', texto: `${'y '.repeat((TAMANHO_MAXIMO_GUARDADO - 10) / 2)}${s} fim`, conversa: ANA });
        assert(!linhas().at(-1)!.texto.includes(s.slice(0, 5)), 'a credencial partida pelo limite de tamanho não deixa a ponta no banco');
    }
    const hostis: Record<string, string> = {
        begins: '-----BEGIN PRIVATE KEY-----'.repeat(38_000), abcd: 'abcd '.repeat(200_000), espacos: `senha${' '.repeat(1_000_000)}`, cookies: `cookie: ${'a'.repeat(199)}`.repeat(5000), chaves: 'eyJaaaaaaaaaa.'.repeat(70_000),
    };
    for (const [nome, texto] of Object.entries(hostis)) {
        const t = Date.now();
        ocultarCredenciais(texto);
        assert(Date.now() - t < 3000, `1 MB feito para travar a busca (${nome}) termina logo`, Date.now() - t);
    }

    console.log('\n=== S562-5 — incompleto, vencido e falha do banco são ditos ===');
    devolve = { success: true, output: 'ok', textoInteiro: { texto: 'z'.repeat(TAMANHO_MAXIMO_GUARDADO + 10) } };
    const grande = await usar(ANA, 'falsa562', {});
    assert(grande.resultado?.completo === false && /INCOMPLETO/.test(grande.output), 'acima de 1 MB: guardado como incompleto, e a prévia diz', grande.output);
    assert(/INCOMPLETO/.test((await usar(ANA, 'read_document', { filename: grande.resultado!.id })).output), 'a leitura também diz');
    guardarSegredo('nome_bem_maior_que_o_segredo_562', 'Curta-9162', path.join(PASTA, '.env'));
    const curtoNoLimite = r.guardar({ ferramenta: 'x', pedido: 'p', conversa: ANA, texto: `${'y '.repeat((TAMANHO_MAXIMO_GUARDADO - 60) / 2)}Curta-9162 Curta-9162 fim` })!;
    assert(!curtoNoLimite.completo && !linhas().at(-1)!.texto.endsWith('fim'), 'coube antes de ocultar o segredo e não coube depois: incompleto', curtoNoLimite);
    db.exec('ALTER TABLE resultados_de_ferramenta RENAME TO fora_do_ar');
    devolve = { success: true, output: 'previa', textoInteiro: { texto: 'w'.repeat(5000) } };
    const semBanco = await usar(ANA, 'falsa562', {});
    assert(semBanco.success && semBanco.output.startsWith('previa') && /não conseguiu guardar/.test(semBanco.output) && !semBanco.resultado, 'banco recusou: a ferramenta funciona e a falta da cópia é declarada', semBanco.output);
    db.exec('ALTER TABLE fora_do_ar RENAME TO resultados_de_ferramenta');

    console.log('\n=== S562-6 — sete dias de USO: dia parado, reinício e repetição no dia não contam ===');
    db.exec('DELETE FROM resultados_de_ferramenta');
    const texto = 'dado de teste '.repeat(50);
    const dia = (n: number) => { hoje = new Date(2026, 1, n, 12); };
    dia(1);
    const velho = r.guardar({ ferramenta: 'x', pedido: 'p', texto, conversa: ANA })!;
    const doObjetivo = r.guardar({ ferramenta: 'x', pedido: 'p', texto, conversa: ANA, objetivo: 'g-vivo' })!;
    db.prepare(`INSERT INTO goals (id, session_key, conversation_id, user_intent, objective, status, created_at, updated_at, expires_at) VALUES ('g-vivo', ?, 'ana', 'x', 'x', 'blocked', 1, 1, 1)`).run(ANA);
    r.registrarDiaDeUso(); r.registrarDiaDeUso(); r.registrarDiaDeUso();
    dia(28);
    assert(r.limpar().resultados === 0, '27 dias parados: nada sai');
    for (let n = 2; n <= 7; n++) { dia(n); r.registrarDiaDeUso(); }
    assert(r.limpar().resultados === 0 && r.ler(velho.id, ANA).situacao === 'achado', 'no sétimo dia de uso, ainda em curso, fica');
    dia(9);
    const novo = r.guardar({ ferramenta: 'x', pedido: 'p', texto, conversa: ANA })!;
    const saiu = r.limpar();
    assert(saiu.resultados === 1 && saiu.caracteres === texto.length, 'com sete dias de uso completos, sai — e a limpeza diz quanto', saiu);
    assert(r.ler(novo.id, ANA).situacao === 'achado', 'o mais novo fica');
    assert(r.ler(doObjetivo.id, ANA).situacao === 'achado', 'o do objetivo que espera aprovação fica, mesmo vencido');
    const vencido = await usar(ANA, 'read_document', { filename: velho.id });
    assert(!vencido.success && /venceu.*01\/02\/2026.*7 dias de uso/.test(vencido.error ?? ''), 'a referência vencida diz que venceu', vencido.error);
    db.prepare(`UPDATE goals SET status = 'completed' WHERE id = 'g-vivo'`).run();
    assert(r.limpar().resultados === 1, 'terminado o objetivo, o dele também sai');
    hoje = new Date(2026, 2, 1, 12);

    console.log('\n=== S562-7 — quem conta como uso: mensagem de pessoa e resposta a aprovação ===');
    db.exec('DELETE FROM dias_de_uso');
    const nDias = () => (db.prepare('SELECT COUNT(*) AS n FROM dias_de_uso').get() as { n: number }).n;
    const bus = new MessageBus({ process: async () => 'ok' } as never, { recordUserMessage: async () => {}, recordAssistantMessage: async () => {}, getTranscript: () => undefined } as never);
    const msg = (messageId: string, metadata: Record<string, unknown>) => ({ messageId, channel: 'telegram', userId: 'ana', userName: 'A', type: 'text', text: 'oi', rawContext: {}, chatId: 'ana', metadata }) as never;
    await bus.processMessage(msg('m1', { [MENSAGEM_JA_GRAVADA]: true }));
    assert(nDias() === 0, 'o que o sistema reenvia depois de um reinício não conta');
    await bus.processMessage(msg('m2', {}));
    assert(nDias() === 1, 'a mensagem de uma pessoa conta');
    db.exec('DELETE FROM dias_de_uso');
    devolve = { success: true, output: 'previa', textoInteiro: { texto } };
    let daAprovacao: ToolResult | undefined;
    const controlador = {
        sessionManager: { withMutex: (_: string, f: () => Promise<void>) => f(), recordAssistantMessage: async () => {} },
        workflowEngine: { getTransaction: () => undefined, resume: async () => { daAprovacao = await ToolRegistry.get('falsa562')!.execute({}) as ToolResult; return { success: true, output: daAprovacao.output, decision: 'approved' }; } },
        agentLoop: { esquecerAutorizacao: () => {}, resumeFromWorkflow: async () => 'feito' }, goalOrchestrator: { executarAprovacao: executarNaConversa, getGoalStore: () => ({ getByTxnId: () => null }) },
    };
    const retomar = (AgentController.prototype as unknown as { createWorkflowCallback: (...a: unknown[]) => (...a: unknown[]) => Promise<void> }).createWorkflowCallback.call(controlador, { send: async () => ({}) }, 'telegram');
    await retomar('ana', 'txn1', 'approved', {});
    assert(nDias() === 1, 'responder a um pedido de aprovação conta');
    assert(!!daAprovacao?.resultado && r.ler(daAprovacao.resultado.id, ANA).situacao === 'achado', 'a ação aprovada é guardada para a conversa de quem aprovou');

    controlador.goalOrchestrator = { executarAprovacao: executarNaConversa, getGoalStore: () => ({ getByTxnId: (t: string) => (t === 'txn-g' ? { id: 'g-do-botao' } : null) }), resumeFromAuth: async () => 'feito' } as never;
    const objetivoDe = (x?: ToolResult) => (db.prepare('SELECT objetivo FROM resultados_de_ferramenta WHERE id = ?').get(x?.resultado?.id) as { objetivo: string | null } | undefined)?.objetivo;
    assert(objetivoDe(daAprovacao) === null, 'ação aprovada fora de um objetivo: sem dono');
    await retomar('ana', 'txn-g', 'approved', {});
    assert(objetivoDe(daAprovacao) === 'g-do-botao', 'aprovada pelo botão: é do objetivo que a pediu, e a limpeza o protege', objetivoDe(daAprovacao));
    const porTexto = Object.assign(Object.create(GoalOrchestrator.prototype), {
        goalStore: { expireStale: () => 0, getActiveBySession: () => ({ id: 'g-do-texto', status: 'blocked', pendingTxnId: 'txn-t', attempts: [] }), getByTxnId: () => ({ id: 'g-do-texto' }) },
        executionLoop: { estaExecutando: () => false }, pendingClarifications: new Map(), goalAguardandoResposta: () => undefined,
        workflowEngine: controlador.workflowEngine, resumeFromAuth: async () => 'feito',
    });
    await executarNaConversa(ANA, () => porTexto.processarTurno('ana', 'sim', 'ana', { channel: 'telegram', chatId: 'ana', userId: 'ana' }, [], undefined, new AbortController().signal));
    assert(objetivoDe(daAprovacao) === 'g-do-texto', 'aprovada por texto: também', objetivoDe(daAprovacao));

    console.log('\n=== S562-8 — o objetivo retomado lê o resultado de antes da pausa ===');
    const longo = Array.from({ length: 900 }, (_, i) => `item ${i + 1} valor ${i * 3}`).join('\n');
    const ref = r.guardar({ ferramenta: 'exec_command', pedido: 'p', texto: longo, conversa: ANA, objetivo: 'g1' })!;
    const plano = [{ id: 'step_1', description: 'listar', toolName: 'exec_command', status: 'completed' }, { id: 'step_2', description: 'responder', status: 'pending' }];
    const daPausa = secao(goal([tentativa({ output: longo.slice(0, 300), resultado: ref })], plano), plano[1]);
    assert(daPausa.includes('item 450 valor') && !/não está disponível|cortado para caber/.test(daPausa), 'a etapa seguinte recebe o resultado inteiro', daPausa.slice(0, 500));
    const semCopia = secao(goal([tentativa({ output: longo.slice(0, 300) })], plano), plano[1]);
    assert(/só os primeiros 300 caracteres ficaram guardados/.test(semCopia), 'sem cópia no banco, a perda continua declarada');
    const enorme = Array.from({ length: 5000 }, (_, i) => `item ${i + 1} valor ${i * 3}`).join('\n');
    const refEnorme = r.guardar({ ferramenta: 'exec_command', pedido: 'p', texto: enorme, conversa: ANA, objetivo: 'g1', mostrado: 16_000 })!;
    const doEnorme = secao(goal([tentativa({ output: enorme.slice(0, 300), resultado: refEnorme })], plano), plano[1]);
    assert(doEnorme.length < 20_000 && doEnorme.includes(refEnorme.id) && doEnorme.includes('item 5000 '), 'resultado que já era cortado volta do mesmo tamanho, com a referência', doEnorme.length);
    const avisoDepois = (texto: string, fimDoTrecho: string) => new RegExp(`${fimDoTrecho}[^\\n]*\\n\\[acima há só \\d+ de ${enorme.length} caracteres; o que ficou de fora você ainda não viu.*${refEnorme.id}`).test(texto);
    assert(avisoDepois(doEnorme, 'item 5000 '), 'o aviso do que falta ver vem DEPOIS do trecho', doEnorme.slice(-900));
    const aprovadaEnorme = secao(goal([tentativa({ planStepId: 'step_2', acaoAprovada: true, output: enorme.slice(0, 8000), resultado: refEnorme })], plano), plano[1]);
    assert(avisoDepois(aprovadaEnorme, 'item 5000 '), 'também na ação aprovada', aprovadaEnorme.slice(-900));
    assert(!/acima há só/.test(secao(goal([tentativa({ output: longo.slice(0, 300), resultado: ref })], plano), plano[1])), 'resultado que coube inteiro: sem aviso');
    const parou = tentativa({ toolName: 'agentloop', args: {}, planStepId: 'step_2', result: 'failure', subToolHistory: [{ seq: 1, tool: 'web_search', inputKey: 'web_search:{"query":"y"}', status: 'ok', resultado: ref }] });
    const aprovada = tentativa({ planStepId: 'step_2', acaoAprovada: true, output: longo.slice(0, 8000), resultado: ref });
    const retomada = secao(goal([parou, aprovada], plano), plano[1]);
    assert(retomada.includes('item 899 ') && !/não está disponível/.test(retomada), 'a ação aprovada volta inteira, além dos 8 mil caracteres do registro');
    assert(retomada.includes('web_search:{"query":"y"}') && retomada.includes(`filename="${ref.id}"`), 'o que a etapa já tinha consultado antes de parar aparece, com onde ler');
    const jaFeita = GoalExecutionLoop.acoesJaAprovadasNaEtapa(goal([tentativa({ planStepId: 'step_2', acaoAprovada: true, output: enorme.slice(0, 8000), resultado: refEnorme })], plano), 'step_2')[0];
    assert(jaFeita.soTrecho && textoDaAcaoJaExecutada(jaFeita).includes(refEnorme.id), 'a chamada repetida recebe o resultado que já tem, com onde ler o resto');
    assert(textoDaAcaoJaExecutada(jaFeita).endsWith('start_char=<posição>]') && textoDaAcaoJaExecutada(jaFeita).indexOf(jaFeita.output) < textoDaAcaoJaExecutada(jaFeita).indexOf('acima há só'), 'com o aviso depois do trecho');
    const refParou = r.guardar({ ferramenta: 'exec_command', pedido: 'p', texto: longo, conversa: ANA, objetivo: 'g1', incompleto: true })!;
    const doQueParou = secao(goal([tentativa({ output: longo.slice(0, 300), resultado: refParou })], plano), plano[1]);
    assert(/\n\[o resultado acima está INCOMPLETO: a ferramenta foi interrompida/.test(doQueParou) && !/acima há só/.test(doQueParou), 'comando interrompido, com tudo o que há à mostra: diz que está incompleto, sem mandar ler o que não existe', doQueParou.slice(-500));
    const encurtado = avisoDoTrecho(16_000, { id: 'resultado:x', tamanho: 15_900, completo: true });
    assert(/^\[acima há só um trecho; /.test(encurtado) && /resultado:x/.test(encurtado), 'credencial ocultada encurtou o guardado: sem números que se contradizem', encurtado);
    const paraOJuiz = GoalExecutionLoop.resultadosParaOJuiz(goal([tentativa({ output: longo.slice(0, 300), resultado: ref })], plano), { saidasCompletas: new Map() } as never, 60_000).ferramentas;
    assert(paraOJuiz.includes('item 450 valor') && !/não está disponível/.test(paraOJuiz), 'o juiz do objetivo também lê o resultado inteiro');
    const resposta = 'Parágrafo da resposta final. '.repeat(400);
    const refResposta = r.guardar({ ferramenta: 'agentloop', pedido: 'p', texto: resposta, conversa: ANA, objetivo: 'g1' })!;
    const entregue = GoalExecutionLoop.respostaDoObjetivo(goal([tentativa({ toolName: 'agentloop', args: {}, planStepId: 'step_2', output: resposta.slice(0, 8000), resultado: refResposta, respostaAoUsuario: true })], plano));
    assert(entregue === resposta, 'a resposta longa escrita antes do reinício é entregue inteira', entregue?.slice(-200));
    const historico = subToolHistoryFromTrace([{ type: 'tool_call', data: { tool: 'exec_command', input: { command: 'a' } } }, { type: 'tool_result', data: { tool: 'exec_command', success: true, output: 'x', resultado: ref } }]);
    assert(historico[0].resultado?.id === ref.id, 'a chamada feita dentro da etapa guarda a referência');

    console.log('\n=== S562-17 — os juízes veem o que a etapa do agente consultou por dentro ===');
    // Caso real (24/12/2026): a busca achou a linha, em 120 caracteres; o juiz só via "agentloop" e reprovou por falta de consulta.
    const passoDeTrace = (tool: string, input: unknown, resultado: Record<string, unknown>) => [{ type: 'tool_call', data: { tool, input } }, { type: 'tool_result', data: { tool, success: true, ...resultado } }];
    const doTrace = subToolHistoryFromTrace([
        ...passoDeTrace('read_document', { filename: 'f', sem: 'normal' }, { output: '[1 trecho] bloco 6288: lacre rompido' }),
        ...passoDeTrace('exec_command', { command: 'conta' }, { output: 'senha: Abc12345xyz' + ' z'.repeat(300), exitCode: 0 }),
        ...passoDeTrace('web_search', { query: 'a'.repeat(400) }, { output: 'começo', resultado: ref }),
        ...passoDeTrace('list_workspace', {}, { success: false, error: 'pasta inexistente' }),
        ...passoDeTrace('read_document', { filename: 'f', sem: 'normal' }, { output: '[1 trecho] bloco 6288: lacre rompido, relido' }),
    ]);
    assert(doTrace[0].saida === '[1 trecho] bloco 6288: lacre rompido' && doTrace[2].saida === undefined, 'o resultado curto fica no registro; o que está no banco, só a referência', doTrace);
    assert(!JSON.stringify(doTrace).includes('Abc12345xyz') && /só o começo: \d+ caracteres ao todo/.test(doTrace[1].saida ?? ''), 'sem credencial, e com o corte dito', doTrace[1]);
    const comConsultas = goal([tentativa({ toolName: 'agentloop', args: {}, output: 'Só o bloco 6288 fugiu do comum.', subToolHistory: doTrace })], plano);
    const visto = GoalExecutionLoop.resultadosParaOJuiz(comConsultas, { saidasCompletas: new Map() } as never, 30_000).ferramentas;
    assert(/dentro desta etapa: read_document \{[^\n]*"sem":"normal"[^\n]*lacre rompido, relido/.test(visto) && visto.split('lacre rompido').length === 2, 'o juiz do objetivo lê a consulta e o que voltou, uma vez por chamada', visto.slice(0, 900));
    assert(/dentro desta etapa: list_workspace [^\n]*falhou[^\n]*pasta inexistente/.test(visto) && /exec_command [^\n]*exit code: 0/.test(visto), 'com a falha e o fim do comando');
    assert(/dentro desta etapa: web_search p[^\n]*:/.test(visto) && visto.includes('item 450 valor') && !/web_search:h:/.test(visto), 'e o resultado que está no banco, com o pedido legível', visto.slice(-600));
    const apertado = GoalExecutionLoop.resultadosParaOJuiz(comConsultas, { saidasCompletas: new Map() } as never, 1500).ferramentas;
    assert(apertado.includes('Só o bloco 6288 fugiu do comum.') && apertado.length <= 1700 && /mostrando \d+ de \d+ caracteres/.test(apertado), 'sem espaço, a resposta vai inteira e o corte das consultas é dito', apertado);
    const duzentas = subToolHistoryFromTrace(Array.from({ length: 200 }, (_, i) => passoDeTrace('read', { path: `arquivo${i}` }, { output: 'x'.repeat(200) })).flat());
    const listaVista = GoalExecutionLoop.resultadosParaOJuiz(goal([tentativa({ toolName: 'agentloop', args: {}, output: 'R', subToolHistory: duzentas })], plano), { saidasCompletas: new Map() } as never, 6000).ferramentas;
    assert(listaVista.length <= 6200 && /\d+ chamada\(s\) anterior\(es\) não couberam/.test(listaVista) && listaVista.includes('arquivo199'), 'dezenas de chamadas: as mais novas, dentro do espaço, e quantas ficaram de fora', listaVista.length);
    const comLonga = GoalExecutionLoop.resultadosParaOJuiz(goal([tentativa({ toolName: 'agentloop', args: {}, output: 'L'.repeat(5000), subToolHistory: doTrace })], plano), { saidasCompletas: new Map() } as never, 7000).ferramentas;
    assert(comLonga.length <= 7200 && comLonga.includes('L'.repeat(5000)), 'as consultas usam só o que a resposta deixou livre', comLonga.length);
    const respondeu = tentativa({ toolName: 'agentloop', args: {}, planStepId: 'step_2', output: 'Só o bloco 6288.', subToolCalls: [], subToolFailures: [] });
    const comBusca = tentativa({ toolName: 'agentloop', args: {}, output: 'achei', subToolHistory: doTrace });
    const fatos = GoalExecutionLoop.fatosDaEtapa(goal([comBusca, respondeu], plano), respondeu as never);
    assert((fatos.obtidoAntes ?? []).some(x => x.includes('lacre rompido, relido')) && !(fatos.obtidoAntes ?? []).some(x => x.includes('achei')), 'o juiz da etapa que só responde vê o que as outras obtiveram, não o texto delas', fatos);
    assert((fatos.obtidoAntes ?? []).join('\n').length < 7000, 'no espaço previsto', (fatos.obtidoAntes ?? []).join('\n').length);
    const deDireta = GoalExecutionLoop.fatosDaEtapa(goal([tentativa({ output: longo.slice(0, 300), resultado: ref }), respondeu], plano), respondeu as never).obtidoAntes ?? [];
    assert(deDireta.length === 1 && /exec_command .*listar.*só um trecho/.test(deDireta[0]) && deDireta[0].length < 4000, 'também o passo que chamou a ferramenta direto, com o corte dito', deDireta.map(x => x.slice(0, 200)));
    assert(GoalExecutionLoop.fatosDaEtapa(goal([{ ...comBusca, planStepId: 'step_2' }, respondeu], plano), respondeu as never).obtidoAntes === undefined, 'a tentativa anterior da própria etapa não passa por "outra etapa"');
    const consultou = { ...respondeu, subToolCalls: ['read'] };
    assert(GoalExecutionLoop.fatosDaEtapa(goal([comBusca, consultou], plano), consultou as never).obtidoAntes === undefined, 'a etapa que consultou algo é julgada pelos fatos dela, sem gastar mais');
    let pedidoAoJuiz = '';
    const juiz = new StepSemanticValidator({ getBudgetAuxiliar: () => ({ timeoutMs: 45_000, origem: 'padrao', latenciaTipicaMs: null }), chatWithFallback: async (m: Array<{ content: string }>) => { pedidoAoJuiz = m.map(x => x.content).join('\n'); return { status: 'success', content: '{}', attempts: [] }; } } as never);
    await juiz.validate({ id: 'step_2', description: 'responder à pergunta' } as never, 'Só o bloco 6288 fugiu do comum.', 'qual bloco?', fatos);
    assert(/Obtido por outras etapas deste objetivo[^\n]*\n[^]*lacre rompido, relido/.test(pedidoAoJuiz), 'e isso chega ao pedido do juiz', pedidoAoJuiz.slice(0, 500));

    console.log('\n=== S562-9 — a página da web inteira fica disponível ===');
    const web = new WebNavigateTool();
    const pagina = `<html><title>T</title><body>${Array.from({ length: 300 }, (_, i) => `<p>Paragrafo numero ${i + 1} do texto ficticio desta pagina de teste.</p>`).join('')}</body></html>`;
    // Sem navegador em texto (o comum no Windows) e com ele (o comum no Linux). O nome é conferido: simulado com um nome errado,
    // o teste passava no Windows e abria o endereço de verdade no Linux.
    assert(typeof (web as unknown as Record<string, unknown>).dumpUrlWithTextBrowser === 'function', 'o método simulado existe');
    Object.assign(web, { fetchHtml: async () => pagina, dumpUrlWithTextBrowser: async () => null });
    ToolRegistry.register(web);
    const aberta = await usar(ANA, 'web_navigate', { action: 'open', url: 'https://exemplo.com/longa' });
    assert(aberta.success && !aberta.output.includes('numero 250 ') && !!aberta.resultado, 'o agente vê o corte', aberta.output.slice(-300));
    assert((await usar(ANA, 'read_document', { filename: aberta.resultado?.id ?? '', procurar: 'numero 250 ' })).output.includes('Paragrafo numero 250'), 'e acha o parágrafo 250 sem abrir a página de novo');
    const doNavegador = Array.from({ length: 900 }, (_, i) => `Linha ${i + 1} vinda do navegador em texto.`).join('\n');
    Object.assign(web, { dumpUrlWithTextBrowser: async (_url: string, max: number) => ({ mode: 'text-browser', browser: 'x', content: doNavegador.slice(0, max), inteiro: doNavegador }) });
    const peloNavegador = await usar(ANA, 'web_navigate', { action: 'open', url: 'https://exemplo.com/longa' });
    assert(!peloNavegador.output.includes('Linha 850 ') && (await usar(ANA, 'read_document', { filename: peloNavegador.resultado?.id ?? '', procurar: 'linha 850 ' })).output.includes('Linha 850 vinda'), 'com navegador em texto também', peloNavegador.output.slice(-300));

    console.log('\n=== S562-11 — a execução do objetivo grava a referência em cada tentativa ===');
    const respostaLonga = 'Resposta escrita pela etapa. '.repeat(500);
    const loop = new GoalExecutionLoop(
        { process: async () => respostaLonga } as never, new GoalStore(db),
        { getAvailableSkills: () => [], setSkillContext: () => {}, setModel: () => {}, replan: async () => ({ steps: [], strategy: 'n/a' }) } as never,
        { record: () => {}, buildContextHint: () => '', findHardConstraints: () => [], findToolFailures: () => '' } as never,
        ToolRegistry, fakeProviderFactory({ achieved: true, summary: 'ok' }, { formatoDoMotor: true }),
        { getDatabase: () => db, semanticSearch: async () => [] } as never,
        { findApplicableCasesShadow: async () => [], backfillMissingEmbeddings: async () => {}, captureIfEligible: () => {}, findSimilarShadow: () => [] } as never,
    );
    const store = new GoalStore(db);
    const real = makeGoal(store, [{ id: 'step_1', description: 'Consultar e responder ao usuário', status: 'pending', fallbackSteps: [] }, { id: 'step_2', toolName: 'falsa562', toolArgs: {}, description: 'Conferir', status: 'pending', fallbackSteps: [] }] as never, { sessionKey: ANA } as never);
    devolve = { success: true, output: longo };
    await executarNaConversa(ANA, () => loop.resumeGoal(real, channelContext, longo, undefined, undefined, undefined, undefined, { tool: 'exec_command', args: { command: 'listar' }, resultado: ref }));
    const feitas = store.getById(real.id)!.attempts;
    const da = (tool: string) => feitas.find(a => a.toolName === tool && a.result !== 'failure');
    const lidoDe = (tool: string) => { const x = da(tool)?.resultado; const l = x ? r.ler(x.id, real.sessionKey) : undefined; return l?.situacao === 'achado' ? l.resultado.texto : undefined; };
    assert(da('exec_command')?.resultado?.id === ref.id, 'a ação aprovada', feitas);
    assert(objetivoDe(da('falsa562') as never) === real.id, 'o resultado do passo direto é do objetivo', objetivoDe(da('falsa562') as never));
    assert(lidoDe('agentloop') === respostaLonga, 'o texto da etapa do agente que não cabe no registro', da('agentloop')?.resultado);
    assert(lidoDe('falsa562') === longo, 'o passo que chama a ferramenta direto', da('falsa562'));
    const direto = makeGoal(store, [{ id: 'step_1', toolName: 'exec_command', toolArgs: { command: 'listar' }, description: 'Listar', status: 'pending', fallbackSteps: [] }] as never, { sessionKey: ANA } as never);
    await executarNaConversa(ANA, () => loop.resumeGoal(direto, channelContext, longo, undefined, undefined, undefined, undefined, { tool: 'exec_command', args: { command: 'listar' }, resultado: ref, exitCode: 0 }));
    const aprovadaDireta = store.getById(direto.id)!.attempts.find(a => a.toolName === 'exec_command' && a.result === 'success');
    assert(aprovadaDireta?.resultado?.id === ref.id && aprovadaDireta.exitCode === 0, 'a ação aprovada que é o próprio passo', aprovadaDireta);

    console.log('\n=== S562-12 — quem usa o resultado como dado recebe o inteiro, não os 300 caracteres do registro ===');
    const arquivoGrande = `COMECO ${'linha comum do arquivo\n'.repeat(1500)}FIM-DE-VERDADE`;
    const refArquivo = r.guardar({ ferramenta: 'exec_command', pedido: 'p', texto: arquivoGrande, conversa: ANA, mostrado: 16_000 })!;
    const comRef = (resultado: unknown, output = arquivoGrande.slice(0, 300), toolName = 'exec_command') => ({ ...real, planGeneration: 0, attempts: [{ id: 'z1', planStepId: 'step_1', toolName, args: {}, result: 'success', output, durationMs: 1, executedAt: Date.now(), planGeneration: 0, ...(resultado ? { resultado } : {}) }] });
    const resolver = (g: unknown, saidas?: Map<string, string>) => (loop as any).resolveStepRefs({ content: 'A:{{step_1.output}}' }, g, saidas).content as string;
    assert(resolver(comRef(refArquivo)) === `A:${arquivoGrande}`, 'o arquivo gravado a partir de outro passo sai inteiro');
    assert(resolver(comRef(refArquivo), new Map([['0:step_1', `${arquivoGrande.slice(0, 15_000)}\n[corte do sistema]`]])) === `A:${arquivoGrande}`, 'e não com o corte que o agente viu');
    assert(resolver(comRef(undefined), new Map([['0:step_1', arquivoGrande]])) === `A:${arquivoGrande}`, 'sem banco: vale a saída desta execução');
    const criterio = (check: string, value: string, g: any) => (loop as any).evaluateCriteria({ ...g, successCriteria: [{ id: 'c1', description: 'x', check, value, status: 'pending' }] }).updated[0];
    const noFim = criterio('output_contains', 'FIM-DE-VERDADE', comRef(refArquivo));
    assert(noFim.status === 'met' && noFim.evidence.includes('FIM-DE-VERDADE'), 'critério "contém": achado no fim, com o trecho como prova', noFim);
    assert(criterio('output_not_contains', 'FIM-DE-VERDADE', comRef(refArquivo)).status !== 'met', 'critério "não contém": o valor está no fim, não passa');
    assert(criterio('output_not_contains', 'AUSENTE', comRef(refArquivo)).status === 'met', 'critério "não contém": ausente do texto inteiro, passa');
    assert(criterio('output_not_contains', 'AUSENTE', comRef(undefined)).status !== 'met', 'critério "não contém": o resto se perdeu, não se afirma a ausência');
    assert(((await executarNaConversa(ANA, async () => buildAttemptFactsBlock(comRef(refArquivo).attempts as never))) as string).includes('FIM-DE-VERDADE'), 'os fatos do replanejamento e da revisão de risco mostram o fim de verdade');
    assert(!((await executarNaConversa('web:outra', async () => buildAttemptFactsBlock(comRef(refArquivo).attempts as never))) as string).includes('FIM-DE-VERDADE'), 'e só na conversa dona');

    console.log('\n=== S562-13 — sem o banco, a execução usa a saída que tem na memória ===');
    usarResultadosDeFerramenta(undefined);
    let recebido = '';
    ToolRegistry.register({ name: 'recebe562', description: '', parameters: { type: 'object', properties: { content: { type: 'string' } } }, execute: async (a: Record<string, unknown>) => { recebido = String(a.content); return { success: true, output: 'ok' }; } });
    const objSemBanco = makeGoal(store, [{ id: 'step_1', toolName: 'falsa562', toolArgs: {}, description: 'Consultar', status: 'pending', fallbackSteps: [] }, { id: 'step_2', toolName: 'recebe562', toolArgs: { content: '{{step_1.output}}' }, description: 'Gravar', status: 'pending', fallbackSteps: [] }] as never,
        { sessionKey: ANA, successCriteria: [{ id: 'c1', description: 'sem o valor', check: 'output_not_contains', tool: 'falsa562', value: 'AUSENTE', status: 'pending' }] } as never);
    const conferidos: string[] = [];
    const conferir = (loop as any).evaluateCriteria.bind(loop);
    (loop as any).evaluateCriteria = (...a: unknown[]) => { const x = conferir(...a); conferidos.push(x.updated.find((c: any) => c.id === 'c1')?.status); return x; };
    devolve = { success: true, output: arquivoGrande };
    await executarNaConversa(ANA, () => (loop as any).runLoop(objSemBanco, channelContext, undefined, 0, 0));
    assert(recebido === arquivoGrande, 'o passo seguinte recebe o texto inteiro', recebido.length);
    const doUltimo = (id: string) => store.getById(id)!.attempts.find(a => a.planStepId === 'step_2')!;
    assert(doUltimo(objSemBanco.id).entradaAlterada === undefined, 'texto usado como era: sem aviso', doUltimo(objSemBanco.id));
    assert(conferidos.includes('met'), 'o critério é conferido no texto inteiro', conferidos);
    usarResultadosDeFerramenta(r);
    const comSenha = makeGoal(store, objSemBanco.currentPlan.map(s => ({ ...s, status: 'pending' })) as never, { sessionKey: ANA } as never);
    devolve = { success: true, output: 'previa', textoInteiro: { texto: `DB_PASSWORD=Outra-Falsa-88\n${arquivoGrande}` } };
    await executarNaConversa(ANA, () => (loop as any).runLoop(comSenha, channelContext, undefined, 0, 0));
    assert(recebido.includes('<CREDENCIAL_OCULTADA>') && recebido.includes('FIM-DE-VERDADE'), 'o que se usa é a cópia guardada, sem a credencial', recebido.slice(0, 80));
    const doFato = 'este passo usou um texto diferente do original: no resultado de step_1, 1 credencial(is) trocada(s) por <CREDENCIAL_OCULTADA>';
    const comFato = doUltimo(comSenha.id), gravadoComFato = store.getById(comSenha.id)!;
    assert(comFato.entradaAlterada === doFato, 'e a tentativa registra isso', comFato);
    assert(comFato.output === 'ok' && (loop as any).resolveStepRefs({ content: '{{step_2.output}}' }, gravadoComFato).content === 'ok', 'fora do texto: o passo seguinte recebe só o dado', comFato.output);
    assert(GoalExecutionLoop.resultadosParaOJuiz(gravadoComFato, { saidasCompletas: new Map() } as never, 60_000).ferramentas.includes(doFato) && buildAttemptFactsBlock(gravadoComFato.attempts).includes(doFato), 'o juiz do objetivo e o replanejamento ficam sabendo');
    assert(secao({ ...gravadoComFato, currentPlan: gravadoComFato.currentPlan.map(s => ({ ...s, status: 'completed' })) } as never, { id: 'step_3', description: 'responder', status: 'pending' }).includes(doFato), 'e a etapa seguinte também');
    const avisos: string[] = [];
    (loop as any).resolveStepRefs({ a: '{{step_1.output}} {{step_1.output}}' }, comRef(undefined), undefined, avisos);
    assert(avisos.length === 1 && /só há 300 caracteres dele, e o resto não está disponível/.test(avisos[0]), 'o que se perdeu também é dito, uma vez', avisos);

    console.log('\n=== S562-10 — procurar em arquivo, e apagar as conversas do painel ===');
    const arquivo = path.join(PASTA, 'doc.txt');
    fs.writeFileSync(arquivo, 'alfa\nbeta (x) [y]\ngama');
    assert((await usar(ANA, 'read_document', { filename: arquivo, procurar: '(X) [y]' })).output.includes('[linha 2, caractere 10] beta (x) [y]'), 'procurar vale para arquivo, e o texto não é lido como regex');
    assert(/nenhuma linha com "zeta"/.test((await usar(ANA, 'read_document', { filename: arquivo, procurar: 'zeta' })).output), 'não achou: diz que não achou');
    const muitas = linhasDoFiltro('achado aqui\n'.repeat(1000), { com: 'achado' }, 500);
    const continua = Number(/start_char=(\d+)/.exec(muitas)?.[1]);
    assert(/^\[1000 trecho/.test(muitas) && muitas.length < 700 && continua % 12 === 0 && continua > 0, 'achados demais: diz quantos são e de onde continuar', muitas.slice(0, 200));
    const relato = `${Array.from({ length: 400 }, (_, i) => i === 217 ? 'bloco 217: lacre rompido' : `bloco ${i}: conferido, nada a relatar`).join('\n')}\n\nfim: total 400`;
    const filtrar = (com?: string, sem?: string, max = 8000, de = 0) => linhasDoFiltro(relato, { com, sem }, max, de);
    assert(/^\[1 trecho\(s\) com "falha" ou "lacre", num texto de 402 linha\(s\)\]\n\[linha 218, caractere \d+\] bloco 217: lacre rompido$/.test(filtrar('falha|lacre')), 'vários textos separados por |: basta um', filtrar('falha|lacre'));
    assert(/nenhuma linha com "falha" ou "erro"/.test(filtrar('falha | erro|')), 'e a resposta vazia diz o que foi procurado, um a um', filtrar('falha | erro|'));
    assert(/use sem=/.test(filtrar('falha')) && !/use sem=/.test(filtrar('falha', 'erro')) && !/use sem=/.test(filtrar('lacre')), 'busca vazia não é "nada fora do comum": diz como achar o que foge', filtrar('falha'));
    assert(filtrar(undefined, 'Nada a Relatar').replace(/caractere \d+/g, 'c') === '[2 trecho(s) sem "Nada a Relatar", num texto de 402 linha(s)]\n[linha 218, c] bloco 217: lacre rompido\n[linha 402, c] fim: total 400', 'sem: só o que foge do comum, a frase inteira conta como um texto, linha vazia não entra', filtrar(undefined, 'Nada a Relatar'));
    assert(/^\[1 trecho\(s\) com "bloco" e sem "nada" nem "xyz", num texto de 402 linha\(s\)\]\n\[linha 218, /.test(filtrar('bloco', 'nada|xyz')), 'os dois juntos', filtrar('bloco', 'nada|xyz'));
    const parte1 = filtrar(undefined, 'lacre', 200), seguinte = Number(/start_char=(\d+)/.exec(parte1)?.[1]);
    assert(filtrar(undefined, 'lacre', 200, seguinte).split('\n')[1].endsWith(relato.slice(seguinte).split('\n')[0]), 'sem: continua exatamente da linha seguinte', { parte1, seguinte });
    assert((await usar(ANA, 'read_document', { filename: arquivo, sem: 'alfa|beta' })).output.includes('sem "alfa" nem "beta", num texto de 3 linha(s)]\n[linha 3, caractere 18] gama'), 'a ferramenta aceita sem');
    assert(linhasDoFiltro('a\nb\n', { com: 'a' }, 8000).startsWith('[1 trecho(s) com "a", num texto de 2 linha(s)]'), 'a quebra no fim do texto não conta como linha');
    assert(linhasDoFiltro('x\nsol e sol\nsol', { com: 'sol' }, 8000) === '[2 trecho(s) com "sol", num texto de 3 linha(s)]\n[linha 2, caractere 2] sol e sol\n[linha 3, caractere 12] sol', 'o texto duas vezes na linha: a linha aparece uma vez', linhasDoFiltro('x\nsol e sol\nsol', { com: 'sol' }, 8000));
    assert(linhasDoFiltro('x\nsol e sol\nsol', { com: 'sol' }, 8000, 11).endsWith(']\n[linha 3, caractere 12] sol'), 'a posição é a do texto inteiro, também ao continuar');
    const umaLinha = `${'a'.repeat(1_048_000)}b`, t0 = Date.now();
    linhasDoFiltro(umaLinha, { com: 'a' }, 8000); linhasDoFiltro(umaLinha, { sem: 'z' }, 8000); linhasDoFiltro('a\n'.repeat(500_000), { sem: 'z' }, 8000);
    assert(Date.now() - t0 < 3000, 'texto de 1 MB: a busca não trava', Date.now() - t0);
    r.guardar({ ferramenta: 'x', pedido: 'p', texto, conversa: 'web:painel' });
    db.exec('CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, provider TEXT); CREATE TABLE IF NOT EXISTS messages (conversation_id TEXT)');
    const deAna = linhas().filter(l => l.conversa === ANA).length;
    new DashboardMemoryRepository(db).deleteAllWebConversations();
    assert(!linhas().some(l => l.conversa === 'web:painel') && linhas().filter(l => l.conversa === ANA).length === deAna, 'apagar o histórico do painel apaga os resultados dele, e só os dele');

    console.log('\n=== S562-16 — o pedido seguinte sabe o que a conversa já obteve ===');
    const CAIO = 'telegram:caio';
    assert(blocoDosResultadosGuardados(CAIO) === '', 'conversa sem resultado: nada é acrescentado');
    devolve = { success: true, output: longo };
    await usar(CAIO, 'falsa562', { alvo: 'inventario do galpao', senha: SENHA });
    const [doGalpao] = linhas().filter(l => l.conversa === CAIO);
    const lista = blocoDosResultadosGuardados(CAIO);
    assert(lista.includes(doGalpao.id) && lista.includes('falsa562 {"alvo":"inventario do galpao"') && lista.includes(`${longo.length} caracteres`), 'a lista traz o identificador, o que foi pedido e o tamanho', lista);
    assert(!lista.includes(SENHA) && !db.prepare('SELECT pedido FROM resultados_de_ferramenta').all().some((l: any) => l.pedido.includes(SENHA)), 'sem o segredo, na lista e no banco');
    assert(!blocoDosResultadosGuardados(ANA).includes(doGalpao.id), 'e nunca o de outra conversa');
    await usar(CAIO, 'read_document', { filename: doGalpao.id });
    assert(linhas().filter(l => l.conversa === CAIO).length === 2 && blocoDosResultadosGuardados(CAIO) === lista, 'a cópia de uma leitura não entra na lista');
    r.guardar({ ferramenta: 'agentloop', pedido: `etapa ${'z'.repeat(900)}`, texto: longo, conversa: CAIO, objetivo: 'g-atual', incompleto: true });
    assert(blocoDosResultadosGuardados(CAIO, 'g-atual') === lista, 'nem o do objetivo em andamento, que ele já tem');
    assert(/etapa z+… \[\+\d+ caracteres\] \| \d+ caracteres, INCOMPLETO/.test(blocoDosResultadosGuardados(CAIO)), 'pedido longo é cortado dizendo, e o resultado incompleto também', blocoDosResultadosGuardados(CAIO));
    for (let i = 0; i < 6; i++) r.guardar({ ferramenta: 'x', pedido: { n: i }, texto: longo, conversa: CAIO });
    const cheia = blocoDosResultadosGuardados(CAIO);
    assert((cheia.match(/^- resultado:/gm) ?? []).length === 5 && cheia.indexOf('{"n":5}') < cheia.indexOf('{"n":1}') && !cheia.includes('{"n":0}') && cheia.includes('(mais 3 mais antigo(s)'), 'só os 5 mais novos, e quantos ficaram de fora', cheia);
    const todos = await usar(CAIO, 'read_document', { filename: 'resultado:' });
    assert(todos.success && (todos.output.match(/^- resultado:/gm) ?? []).length === 8, 'e o read_document lista todos', todos.output);
    assert((await usar(CAIO, 'read_document', { filename: 'resultado:', procurar: 'galpao' })).output.includes(doGalpao.id), 'com busca');
    assert(!(await usar('telegram:sem-nada', 'read_document', { filename: 'resultado:' })).success, 'conversa sem resultado: diz que não há');

    // Um documento lido só em parte: guardado com os avisos, e como incompleto.
    const leitor = ToolRegistry.get('read_document') as unknown as { noLimite: (t: string, max: number, l: unknown) => ToolResult };
    const emParte = leitor.noLimite('pagina digitalizada\n'.repeat(3000), 40_000, { inicio: 0, avisos: ['[OCR das páginas 1 a 10; o documento continua]'], parcial: true });
    assert(emParte.textoInteiro?.incompleto === true && emParte.textoInteiro.texto.startsWith('[OCR das páginas 1 a 10; o documento continua]\npagina') && emParte.textoInteiro.texto.length > 60_000, 'leitura parcial longa', emParte.textoInteiro?.texto.slice(0, 100));
    const curta = leitor.noLimite('pagina digitalizada\n'.repeat(30), 40_000, { inicio: 0, avisos: ['[OCR das páginas 1 a 10; o documento continua]'], parcial: true });
    assert(curta.textoInteiro?.incompleto === true && curta.textoInteiro.texto === curta.output, 'leitura parcial que coube também');
    assert(leitor.noLimite('pagina\n'.repeat(30), 40_000, { inicio: 0, avisos: [] }).textoInteiro === undefined, 'documento lido inteiro: nada a marcar');

    const prompts: string[] = [];
    const planejador = new GoalPlanner({
        chatWithFallback: async (m: Array<{ content: string }>) => { prompts.push(m.map(x => x.content).join('\n')); return { status: 'success', content: '{"steps":[{"id":"step_1","description":"ler","toolName":"falsa562","toolArgs":{}}],"strategy":"s"}', attempts: [] }; },
        getProviderWithModel: () => ({ chat: async () => ({ content: '' }) }),
    } as never, { findBlockerLessons: () => '', findHardConstraints: () => [], findToolFailures: () => '', buildContextHint: () => '' } as never);
    const doCaio = { ...real, id: 'g-novo', sessionKey: CAIO, attempts: [], currentPlan: [], blockers: [], strategiesTried: [], toolsTried: [], completedSteps: [], failedSteps: [], successCriteria: [], currentFocus: '' } as never;
    await planejador.plan(doCaio, 'memoria '.repeat(400));
    assert(prompts.some(x => x.startsWith('Você é um planejador') && x.includes(cheia)), 'o plano recebe a lista inteira, mesmo com a memória cheia', prompts.map(x => x.slice(0, 80)));
    assert(prompts.some(x => /saída inteira de cada comando já fica guardada[^\n]*read_document/.test(x)), 'e sabe que não precisa gravar a saída em arquivo (o `tee` pedia aprovação à toa)');
    prompts.length = 0;
    await planejador.replan(doCaio, { kind: 'tool_error', description: 'x', step: 'step_1', tool: 'falsa562', detectedAt: 1, suggestedActions: [] } as never, 'memoria '.repeat(400));
    assert(prompts.some(x => x.includes(cheia)), 'o replanejamento também', prompts.map(x => x.slice(0, 80)));

    const memoria = new MemoryManager(new Database(':memory:'));
    const sessoes = new SessionManager({ transcriptDir: path.join(PASTA, 'sessoes') }, memoria);
    const contextoDe = async (usuario: string) => (await new SessionContext(sessoes, memoria).buildLLMMessages({ channel: 'telegram', userId: usuario }, 'P', 'e naquela saida?')).messages.map(m => String(m.content));
    assert((await contextoDe('caio')).includes(cheia) && !(await contextoDe('sem-nada')).some(m => m.includes('RESULTADOS JÁ OBTIDOS')), 'o agente em conversa direta também, só quando há algo');
    const comandos = new Map<string, (m: unknown) => Promise<string>>();
    registerCommands({ registerCommand: (n: string, f: never) => comandos.set(n, f), registerPriorityCommand: () => {} } as never, memoria, {} as never, sessoes, {} as never, { telegramAllowedUserIds: [] } as never, {} as never, {} as never);
    await comandos.get('/clear')!({ channel: 'telegram', userId: 'caio', text: '/clear' });
    assert(blocoDosResultadosGuardados(CAIO) === '' && !(await contextoDe('caio')).some(m => m.includes('RESULTADOS JÁ OBTIDOS')), 'depois do /clear, a sessão nova não recebe os do assunto encerrado');
    assert((await usar(CAIO, 'read_document', { filename: doGalpao.id })).success && (await usar(CAIO, 'read_document', { filename: 'resultado:' })).output.includes(doGalpao.id), 'mas nada foi apagado: quem pede, lê');
    const depoisDoClear = r.guardar({ ferramenta: 'x', pedido: 'novo', texto: longo, conversa: CAIO })!;
    assert((blocoDosResultadosGuardados(CAIO).match(/^- resultado:/gm) ?? []).length === 1 && blocoDosResultadosGuardados(CAIO).includes(depoisDoClear.id), 'e o que vier depois aparece');
    for (const usuario of ['caio', 'sem-nada']) await sessoes.closeSession({ channel: 'telegram', userId: usuario });

    db.close();
}

main().catch(e => { console.error(e); failed++; }).finally(() => {
    usarResultadosDeFerramenta(undefined);
    try { fs.rmSync(PASTA, { recursive: true, force: true }); } catch { /* o Windows pode segurar o arquivo */ }
    console.log(`\nS562: ${passed} passaram, ${failed} falharam`);
    process.exit(failed === 0 ? 0 : 1);
});
