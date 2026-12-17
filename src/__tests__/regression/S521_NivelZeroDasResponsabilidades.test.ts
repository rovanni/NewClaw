/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S521 (13/12/2026)
 *
 * Nível 0 das responsabilidades delegadas (ADR-056, sprint RD-2). Cada fonte tem uma tarefa no agendador. A rodada
 * consulta a fonte sem modelo, compara com o último visto, avalia as regras e grava ocorrências.
 *
 * REGRESSÃO SE:
 * - o cron da fonte deixar de bater com o intervalo pedido, ou fontes com o mesmo intervalo deixarem de ter
 *   deslocamento;
 * - duas responsabilidades na mesma fonte fizerem duas consultas;
 * - a primeira rodada avisar, em vez de só gravar;
 * - uma mudança real deixar de abrir ocorrência, ou a repetição abrir outra;
 * - a volta da condição deixar de encerrar o episódio;
 * - uma falha da consulta mexer no último visto ou encerrar ocorrência ("falha não é nada mudou");
 * - a fonte rodar sem aprovação quando o modo atual pede aprovação;
 * - a fonte sem responsabilidade ativa continuar consultando;
 * - o reinício perder o último visto ou duplicar a tarefa da fonte;
 * - a `api_request` deixar de devolver o status HTTP como campo.
 *
 * Execução: npx ts-node src/__tests__/regression/S521_NivelZeroDasResponsabilidades.test.ts
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { SchedulerService, proximoDisparo } from '../../services/SchedulerService';
import {
    ResponsabilidadesStore, EspecificacaoDaResponsabilidade, DefinicaoDaFonte, RegraDaResponsabilidade, INTERVALOS_ACEITOS_S, validarEspecificacao,
} from '../../services/ResponsabilidadesStore';
import {
    VigiaDasFontes, cronDaFonte, itensDaSaida, chamadaDaFonte, TIPO_DA_TAREFA_DA_FONTE, CONVERSA_DA_TAREFA_DA_FONTE,
} from '../../services/VigiaDasFontes';
import { ApiRequestTool } from '../../tools/api_request';
import { ToolResult } from '../../loop/agentLoopTypes';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}

const FONTE: DefinicaoDaFonte = { tipo: 'ferramenta', ferramenta: 'api_request', argumentos: { method: 'GET', url: 'http://servico.exemplo/estado' }, campoChave: 'nome', caminhoDosItens: 'servicos' };

function regra(fonteId: number, extra: Partial<RegraDaResponsabilidade> = {}): RegraDaResponsabilidade {
    return { id: 'R1', fonteId, condicao: { tipo: 'comparar', campo: 'status', operador: '!=', valor: 200 }, prioridade: 'ALTO', ...extra };
}
function spec(fonteId: number, intervalo: number, regras?: RegraDaResponsabilidade[]): EspecificacaoDaResponsabilidade {
    return {
        fontes: [{ fonteId, intervaloSegundos: intervalo }], regras: regras ?? [regra(fonteId)], escopo: { tipo: 'avisar' },
        encerramento: { tipo: 'ate_cancelar' }, entrega: { avisarVoltaAoNormal: true },
    };
}

/** Instalação com SQLite real em arquivo, agendador real e uma ferramenta simulada cuja resposta o teste controla. */
function instalacao(arquivo: string) {
    const db = new Database(arquivo);
    const agendador = new SchedulerService(arquivo, db);
    const estado = {
        resposta: { success: true, output: '{"servicos":[]}', statusHttp: 200 } as ToolResult,
        chamadas: [] as Array<{ nome: string; argumentos: Record<string, unknown> }>,
        precisa: false,
        atraso: 0,
    };
    let vigia: VigiaDasFontes;
    const store = new ResponsabilidadesStore(db, { aoMudarFontes: ids => ids.forEach(id => vigia.sincronizarFonte(id)) });
    vigia = new VigiaDasFontes({
        store, agendador,
        executarFerramenta: async (nome, argumentos) => {
            estado.chamadas.push({ nome, argumentos });
            if (estado.atraso) await new Promise(r => setTimeout(r, estado.atraso));
            return estado.resposta;
        },
        precisaDeAprovacao: () => estado.precisa,
    });
    const servicos = (lista: unknown[]) => { estado.resposta = { success: true, output: JSON.stringify({ servicos: lista }), statusHttp: 200 }; };
    return { db, agendador, store, vigia, estado, servicos };
}

(async () => {
    console.log('\n=== S521.1 — cron da fonte: bate com o intervalo e tem deslocamento ===');
    {
        for (const s of INTERVALOS_ACEITOS_S) {
            const cron = cronDaFonte(s, 'ferramenta:api_request:abc')!;
            const base = new Date(2026, 11, 14, 0, 0, 0, 0);
            const a = proximoDisparo(cron, base)!;
            const b = proximoDisparo(cron, a)!;
            const c = proximoDisparo(cron, b)!;
            const ok = !!a && b.getTime() - a.getTime() === s * 1000 && c.getTime() - b.getTime() === s * 1000;
            assert(ok, `${s} s → "${cron}": disparos a cada ${s} s`, { a, b, c });
        }
        assert(cronDaFonte(420, 'x') === null && cronDaFonte(0, 'x') === null, 'intervalo fora da lista não vira cron');
        const minutos = new Set(Array.from({ length: 40 }, (_, i) => cronDaFonte(300, `fonte-${i}`)!.split(' ')[0]));
        assert(minutos.size > 1, 'fontes diferentes com o mesmo intervalo ganham deslocamentos diferentes', [...minutos]);
        assert(cronDaFonte(300, 'mesma') === cronDaFonte(300, 'mesma'), 'o deslocamento é fixo para a mesma chave');
    }

    console.log('\n=== S521.2 — saída da ferramenta vira itens; o resto é falha com o fato ===');
    {
        const obj = itensDaSaida({ ...FONTE, caminhoDosItens: undefined }, { success: true, output: '{"nome":"web","status":200}', statusHttp: 200 });
        assert(obj.ok && obj.itens.length === 1 && (obj.itens[0]._fonte as { statusHttp: number }).statusHttp === 200, 'objeto único vira um item, com _fonte.statusHttp', obj);
        const lista = itensDaSaida(FONTE, { success: true, output: '{"servicos":[{"nome":"a"},3,{"nome":"b"}]}' });
        assert(lista.ok && lista.itens.length === 2 && lista.naoObjeto === 1 && !('_fonte' in lista.itens[0]), 'caminho dos itens; entrada que não é objeto é contada; sem status, sem _fonte', lista);
        const cmd = itensDaSaida({ tipo: 'comando', comando: 'x', campoChave: 'm' }, { success: true, output: '[{"m":"/"}]', exitCode: 0 });
        assert(cmd.ok && (cmd.itens[0]._fonte as { codigoDeSaida: number }).codigoDeSaida === 0, 'comando: código de saída vira _fonte.codigoDeSaida');
        const semCaminho = itensDaSaida(FONTE, { success: true, output: '{"outra":[]}' });
        assert(!semCaminho.ok && /caminho "servicos" não existe/.test(semCaminho.motivo), 'caminho ausente é falha', semCaminho);
        const naoJson = itensDaSaida(FONTE, { success: true, output: '<html>erro</html>' });
        assert(!naoJson.ok && /não é JSON/.test(naoJson.motivo), 'saída que não é JSON é falha, não lista vazia', naoJson);
        const http503 = itensDaSaida(FONTE, { success: false, output: '', error: 'HTTP Error 503: fora', statusHttp: 503 });
        assert(!http503.ok && /HTTP 503/.test(http503.motivo), 'falha da ferramenta é falha, com o status', http503);
        const andamento = itensDaSaida(FONTE, { success: true, output: '', processoEmAndamento: 7 });
        assert(!andamento.ok && /não terminou/.test(andamento.motivo), 'comando que não terminou é falha');
        const escalar = itensDaSaida({ ...FONTE, caminhoDosItens: undefined }, { success: true, output: '42' });
        assert(!escalar.ok, 'número solto não é item');
        const ssh = chamadaDaFonte({ tipo: 'comando', comando: 'df -h --output=pcent /', host: 'servidor1', campoChave: 'm' });
        assert(ssh.nome === 'exec_command' && ssh.argumentos.command === 'ssh://servidor1/df -h --output=pcent /', 'comando com host vira ssh:// do exec_command', ssh);
    }

    console.log('\n=== S521.3 — validação: intervalo do relógio e ferramentas de fonte ===');
    {
        assert(/420 não é aceito/.test(validarEspecificacao(spec(1, 420)) || ''), 'intervalo que o cron não representa é recusado, com a lista');
        const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), 's521v-'));
        const db = new Database(path.join(dir0, 'v.db'));
        const store = new ResponsabilidadesStore(db);
        const erro = (def: DefinicaoDaFonte) => { try { store.obterOuCriarFonte(def); return ''; } catch (e) { return (e as Error).message; } };
        assert(/só GET/.test(erro({ ...FONTE, argumentos: { method: 'POST', url: 'http://x' } })), 'api_request POST não serve de fonte');
        assert(/não serve de fonte/.test(erro({ tipo: 'ferramenta', ferramenta: 'write', argumentos: {}, campoChave: 'x' })), 'ferramenta fora da lista não serve de fonte');
        db.close();
        fs.rmSync(dir0, { recursive: true, force: true });
    }

    console.log('\n=== S521.4 — rodadas: relógio, primeira rodada, ocorrências, falha, permissão ===');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's521-'));
    const arquivo = path.join(dir, 'newclaw.db');
    let fonteId = 0;
    let respA = 0;
    {
        const { db, agendador, store, vigia, estado, servicos } = instalacao(arquivo);
        const fonte = store.obterOuCriarFonte(FONTE);
        fonteId = fonte.id;
        const a = store.criarResponsabilidade({ titulo: 'A', objetivo: 'avise se cair', conversaOrigem: 'c', canalOrigem: 'web', modoNaCriacao: 'god', especificacao: spec(fonte.id, 300), origem: 't' });
        respA = a.id;
        assert(store.obterFonte(fonte.id)!.tarefaDoAgendadorId === null, 'proposta não agenda a fonte');
        store.transicionar(a.id, 'ativar', { modo: 'god', origem: 't' });
        const t1 = agendador.getTask(store.obterFonte(fonte.id)!.tarefaDoAgendadorId!)!;
        assert(!!t1 && t1.active && t1.cron_expr === cronDaFonte(300, fonte.chave) && t1.action_type === TIPO_DA_TAREFA_DA_FONTE
            && t1.chat_id === CONVERSA_DA_TAREFA_DA_FONTE && JSON.parse(t1.action_params).fonteId === fonte.id, 'ativar agenda a fonte: uma tarefa, cron do intervalo', t1);

        const regraNovo = regra(fonte.id, { id: 'R2', condicao: { tipo: 'item_novo' }, prioridade: 'BAIXO' });
        const b = store.criarResponsabilidade({ titulo: 'B', objetivo: 'avise', conversaOrigem: 'c', canalOrigem: 'web', modoNaCriacao: 'god', especificacao: spec(fonte.id, 60, [regra(fonte.id), regraNovo]), origem: 't' });
        store.transicionar(b.id, 'ativar', { modo: 'god', origem: 't' });
        const t2 = agendador.getTask(store.obterFonte(fonte.id)!.tarefaDoAgendadorId!)!;
        assert(t2.cron_expr === '* * * * *' && !agendador.getTask(t1.id), 'intervalo menor de outra responsabilidade troca a tarefa (e a antiga sai)', t2);
        assert(agendador.listTasks().filter(t => t.action_type === TIPO_DA_TAREFA_DA_FONTE).length === 1, 'uma tarefa só para a fonte');

        servicos([{ nome: 'web', status: 200 }, { nome: 'db', status: 200 }]);
        const r1 = await vigia.executarRodada(fonte.id);
        assert(r1.situacao === 'primeira' && store.listarOcorrencias().length === 0 && store.obterFonte(fonte.id)!.jaObservada, 'primeira rodada só grava', r1);
        assert(estado.chamadas.length === 1 && estado.chamadas[0].nome === 'api_request' && estado.chamadas[0].argumentos.url === 'http://servico.exemplo/estado', 'uma consulta para as duas responsabilidades');

        const r2 = await vigia.executarRodada(fonte.id);
        assert(r2.situacao === 'ok' && r2.iguais === 2 && r2.abertas.length === 0 && estado.chamadas.length === 2, 'nada mudou: zero ocorrência', r2);

        servicos([{ nome: 'web', status: 200 }, { nome: 'db', status: 500 }]);
        const r3 = await vigia.executarRodada(fonte.id);
        assert(r3.mudados === 1 && r3.abertas.length === 2, 'mudança real: uma ocorrência por responsabilidade cuja regra pegou', r3);
        const oc = store.obterOcorrencia(r3.abertas[0])!;
        const comp = (oc.comparacoes as Array<{ observado: unknown }>)[0];
        assert(oc.resultado === 'pendente' && oc.chaveDoItem === 'db' && oc.chave === 'R1:db' && comp.observado === 500 && oc.prioridade === 'ALTO'
            && (oc.camposObservados as { status: number }).status === 500 && oc.versaoDaEspecificacao === 1, 'a ocorrência guarda item, regra, comparação e prioridade', oc);

        const r4 = await vigia.executarRodada(fonte.id);
        assert(r4.abertas.length === 0 && r4.repetidas === 2, 'repetição não abre outra', r4);

        const vistosAntes = JSON.stringify(store.obterFonte(fonte.id)!.vistos);
        estado.resposta = { success: false, output: '', error: 'HTTP Error 503: fora do ar', statusHttp: 503 };
        const r5 = await vigia.executarRodada(fonte.id);
        assert(r5.situacao === 'falha' && /HTTP 503/.test(r5.motivo || ''), 'falha da consulta é falha, com o fato', r5);
        assert(JSON.stringify(store.obterFonte(fonte.id)!.vistos) === vistosAntes && store.ocorrenciasAbertas(a.id).length === 1, 'falha não toca no último visto nem encerra ocorrência');

        servicos([{ nome: 'web', status: 200 }, { nome: 'db', status: 200 }, { nome: 'fila', status: 200 }]);
        const r6 = await vigia.executarRodada(fonte.id);
        assert(r6.encerradas.length === 2 && store.ocorrenciasAbertas(a.id).length === 0, 'a condição deixou de valer: episódio encerrado', r6);
        assert(r6.abertas.length === 1 && store.obterOcorrencia(r6.abertas[0])!.chave === 'R2:fila' && store.obterOcorrencia(r6.abertas[0])!.prioridade === 'BAIXO', 'item novo abre pela regra item_novo, com a prioridade dela', r6);
        const r7 = await vigia.executarRodada(fonte.id);
        assert(r7.encerradas.length === 1 && r7.abertas.length === 0, 'item novo deixa de ser novo na rodada seguinte: encerra', r7);

        servicos([{ nome: 'web', status: 200 }, { nome: 'db', status: 500 }, { nome: 'fila', status: 200 }]);
        const r8 = await vigia.executarRodada(fonte.id);
        assert(r8.abertas.length === 2, 'a mesma condição de novo abre um episódio novo', r8);

        servicos([{ nome: 'web', status: 200 }, { nome: 'db', status: 500 }, { nome: 'fila' }]);
        const r9 = await vigia.executarRodada(fonte.id);
        assert(r9.indeterminadas === 2 && r9.abertas.length === 0 && r9.encerradas.length === 0, 'campo ausente é indeterminado: nada abre nem encerra', r9);

        estado.atraso = 50;
        const [x, y] = await Promise.all([vigia.executarRodada(fonte.id), vigia.executarRodada(fonte.id)]);
        assert([x.situacao, y.situacao].includes('em_andamento'), 'duas rodadas da mesma fonte ao mesmo tempo: a segunda é pulada', [x.situacao, y.situacao]);
        estado.atraso = 0;

        console.log('\n=== S521.5 — permissão do modo (D1; ADR seção 10) ===');
        estado.precisa = true;
        const antes = estado.chamadas.length;
        const r10 = await vigia.executarRodada(fonte.id);
        assert(r10.situacao === 'bloqueada' && estado.chamadas.length === antes, 'modo pede aprovação e ninguém aprovou: não consulta', r10);
        const c = store.criarResponsabilidade({ titulo: 'C', objetivo: 'avise', conversaOrigem: 'c', canalOrigem: 'web', modoNaCriacao: 'safe', especificacao: spec(fonte.id, 300), origem: 't' });
        store.transicionar(c.id, 'ativar', { modo: 'safe', aprovadoPeloDono: true, origem: 't' });
        const r11 = await vigia.executarRodada(fonte.id);
        assert(r11.situacao === 'ok' && estado.chamadas.length === antes + 1, 'com a versão aprovada pelo dono, consulta', r11);
        store.atualizarEspecificacao(c.id, spec(fonte.id, 300, [regra(fonte.id, { prioridade: 'MEDIO' })]), 't');
        const r12 = await vigia.executarRodada(fonte.id);
        assert(r12.situacao === 'bloqueada', 'especificação nova sem aprovação nova: bloqueia de novo', r12);
        estado.precisa = false;
        store.transicionar(c.id, 'cancelar', { modo: 'god', origem: 't' });

        console.log('\n=== S521.6 — sem responsabilidade ativa, a fonte para ===');
        store.transicionar(a.id, 'pausar', { modo: 'god', origem: 't' });
        assert(agendador.getTask(store.obterFonte(fonte.id)!.tarefaDoAgendadorId!)!.cron_expr === '* * * * *', 'pausar A: B ainda pede 60 s');
        store.transicionar(b.id, 'pausar', { modo: 'god', origem: 't' });
        const tarefa = agendador.getTask(store.obterFonte(fonte.id)!.tarefaDoAgendadorId!)!;
        assert(!tarefa.active, 'pausar todas: tarefa da fonte desligada', tarefa);
        const antes2 = estado.chamadas.length;
        const r13 = await vigia.executarRodada(fonte.id);
        assert(r13.situacao === 'sem_responsabilidade' && estado.chamadas.length === antes2, 'disparo sem responsabilidade ativa não consulta', r13);
        store.transicionar(a.id, 'retomar', { modo: 'god', origem: 't' });
        const retomada = agendador.getTask(store.obterFonte(fonte.id)!.tarefaDoAgendadorId!)!;
        assert(retomada.active && retomada.cron_expr === cronDaFonte(300, fonte.chave), 'retomar A: a fonte volta no intervalo de A', retomada);

        assert(await vigia.tratarDisparo({ id: 1, action_type: 'reminder', action_params: '{}' }) === false, 'disparo de outra tarefa não é da vigia');
        const antes3 = estado.chamadas.length;
        assert(await vigia.tratarDisparo({ id: retomada.id, action_type: TIPO_DA_TAREFA_DA_FONTE, action_params: retomada.action_params }) === true && estado.chamadas.length === antes3 + 1, 'disparo da tarefa da fonte roda a rodada');
        agendador.stopAll();
        db.close();
    }

    console.log('\n=== S521.7 — reinício ===');
    {
        const { db, agendador, store, vigia, estado, servicos } = instalacao(arquivo);
        vigia.sincronizarTodas();
        const tarefas = agendador.listTasks().filter(t => t.action_type === TIPO_DA_TAREFA_DA_FONTE);
        assert(tarefas.length === 1 && tarefas[0].id === store.obterFonte(fonteId)!.tarefaDoAgendadorId && tarefas[0].active, 'depois de reiniciar: a mesma tarefa, sem duplicar', tarefas);
        servicos([{ nome: 'web', status: 200 }, { nome: 'db', status: 500 }, { nome: 'fila', status: 200 }]);
        const r = await vigia.executarRodada(fonteId);
        assert(r.situacao === 'ok' && r.repetidas >= 1 && r.abertas.length === 0, 'depois de reiniciar: sem "primeira rodada" e sem reabrir o que estava aberto', r);
        assert(store.ocorrenciasAbertas(respA).length === 1 && estado.chamadas.length === 1, 'episódio aberto antes do reinício continua o mesmo');
        agendador.stopAll();
        db.close();
    }
    fs.rmSync(dir, { recursive: true, force: true });

    console.log('\n=== S521.8 — ponta a ponta com a api_request real contra um servidor HTTP local ===');
    {
        let corpo = { servicos: [{ nome: 'web', status: 200 }] };
        let codigo = 200;
        const servidor = http.createServer((_req, res) => { res.writeHead(codigo, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(corpo)); });
        await new Promise<void>(r => servidor.listen(0, '127.0.0.1', () => r()));
        const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/estado`;
        const direta = await new ApiRequestTool().execute({ method: 'GET', url });
        assert(direta.success && direta.statusHttp === 200, 'api_request devolve statusHttp', direta);

        const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 's521e-'));
        const db = new Database(path.join(dir2, 'e.db'));
        const agendador = new SchedulerService('', db);
        let vigia: VigiaDasFontes;
        const store = new ResponsabilidadesStore(db, { aoMudarFontes: ids => ids.forEach(id => vigia.sincronizarFonte(id)) });
        const api = new ApiRequestTool();
        vigia = new VigiaDasFontes({ store, agendador, executarFerramenta: (_n, a) => api.execute(a), precisaDeAprovacao: () => false });
        const f = store.obterOuCriarFonte({ ...FONTE, argumentos: { method: 'GET', url } });
        const r = store.criarResponsabilidade({ titulo: 'E', objetivo: 'avise', conversaOrigem: 'c', canalOrigem: 'web', modoNaCriacao: 'god', especificacao: spec(f.id, 60, [regra(f.id), regra(f.id, { id: 'R3', condicao: { tipo: 'comparar', campo: '_fonte.statusHttp', operador: '!=', valor: 200 }, prioridade: 'BAIXO' })]), origem: 't' });
        store.transicionar(r.id, 'ativar', { modo: 'god', origem: 't' });
        const e1 = await vigia.executarRodada(f.id);
        corpo = { servicos: [{ nome: 'web', status: 503 }] };
        const e2 = await vigia.executarRodada(f.id);
        assert(e1.situacao === 'primeira' && e2.abertas.length === 1 && store.obterOcorrencia(e2.abertas[0])!.chave === 'R1:web', 'HTTP real: o campo mudou e abriu ocorrência', [e1, e2]);
        assert(e2.indeterminadas === 0 && store.listarOcorrencias({ responsabilidadeId: r.id }).length === 1, 'R3 compara _fonte.statusHttp (200, não indeterminado) e não abre');
        codigo = 503;
        const e3 = await vigia.executarRodada(f.id);
        assert(e3.situacao === 'falha' && /HTTP 503/.test(e3.motivo || '') && store.ocorrenciasAbertas(r.id).length === 1, 'HTTP 503 real é falha, sem mexer nas ocorrências', e3);
        agendador.stopAll();
        db.close();
        servidor.close();
        fs.rmSync(dir2, { recursive: true, force: true });
    }

    console.log(`\n${passed} passaram, ${failed} falharam\n`);
    process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
