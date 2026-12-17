/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S522 (13/12/2026)
 *
 * Falha da fonte das responsabilidades delegadas (ADR-056, seção 8; sprint RD-3; valores da D4: 3 falhas abrem,
 * 2 sucessos fecham, HTTP 15 s, comando 30 s, espera = intervalo do agendador).
 *
 * REGRESSÃO SE:
 * - uma ou duas falhas abrirem o disjuntor, ou a terceira não abrir (A1);
 * - a rodada com falha mexer no último visto, avaliar regra ou encerrar ocorrência (A2);
 * - um sucesso depois de aberto declarar a volta, ou dois não declararem; falha no meio abrir ocorrência nova (A3);
 * - o que mudou durante a falha não aparecer na volta (A4);
 * - HTTP 401 repetir a consulta, ou a fonte voltar sem o dono liberar (A5);
 * - credencial ou indeterminada tentarem de novo na rodada, ou a transitória não tentar (A6);
 * - o disjuntor, as falhas ou o "cega desde" se perderem no reinício (A7);
 * - a observação declarada contar como falha, ou deixar de virar item e regra (A8);
 * - prazo esgotado deixar de ser transitório por sinal estruturado (A9);
 * - o `CircuitBreaker` dos provedores, a `api_request` ou o `exec_command` sem `timeout` mudarem (A10);
 * - "bloqueada pelo modo" contar como falha da fonte (A11);
 * - a chave de uma fonte criada antes da RD-3 mudar, ou o banco da RD-2 não migrar.
 *
 * Execução: npx ts-node src/__tests__/regression/S522_FalhaDaFonte.test.ts
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { SchedulerService } from '../../services/SchedulerService';
import {
    ResponsabilidadesStore, EspecificacaoDaResponsabilidade, DefinicaoDaFonte, RegraDaResponsabilidade, chaveDaFonte,
} from '../../services/ResponsabilidadesStore';
import {
    VigiaDasFontes, classificarFalha, observacaoDeclarada, itensDaSaida, chamadaDaFonte, maiorPrioridadeDaFonte,
    chaveDaFalhaDaFonte, LIMITES_D4,
} from '../../services/VigiaDasFontes';
import { hashEstavel } from '../../services/avaliadorDaCondicao';
import { CircuitBreaker } from '../../core/CircuitBreaker';
import { esperaDeRetentativaMs } from '../../loop/ProactiveRecovery';
import { ApiRequestTool } from '../../tools/api_request';
import { ExecCommandTool } from '../../tools/exec_command';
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
function spec(fonteId: number, regras?: RegraDaResponsabilidade[]): EspecificacaoDaResponsabilidade {
    return {
        fontes: [{ fonteId, intervaloSegundos: 60 }], regras: regras ?? [regra(fonteId)], escopo: { tipo: 'avisar' },
        encerramento: { tipo: 'ate_cancelar' }, entrega: { avisarVoltaAoNormal: true },
    };
}

const OK = (lista: unknown[]): ToolResult => ({ success: true, output: JSON.stringify({ servicos: lista }), statusHttp: 200 });
const HTTP = (status: number): ToolResult => ({ success: false, output: '', error: `HTTP Error ${status}: x`, statusHttp: status });

/** SQLite real em arquivo, agendador real, ferramenta simulada com uma fila de respostas que o teste controla. */
function instalacao(arquivo: string) {
    const db = new Database(arquivo);
    const agendador = new SchedulerService(arquivo, db);
    const estado = {
        fila: [] as ToolResult[],
        padrao: OK([]) as ToolResult,
        chamadas: [] as Array<{ nome: string; argumentos: Record<string, unknown> }>,
        esperas: [] as number[],
        precisa: false,
        atraso: 0,
        auditoria: [] as string[],
    };
    let vigia: VigiaDasFontes;
    const store = new ResponsabilidadesStore(db, {
        aoMudarFontes: ids => ids.forEach(id => vigia.sincronizarFonte(id)),
        auditar: valor => { estado.auditoria.push(valor); },
    });
    vigia = new VigiaDasFontes({
        store, agendador,
        executarFerramenta: async (nome, argumentos) => {
            estado.chamadas.push({ nome, argumentos });
            if (estado.atraso) await new Promise(r => setTimeout(r, estado.atraso));
            return estado.fila.length ? estado.fila.shift()! : estado.padrao;
        },
        precisaDeAprovacao: () => estado.precisa,
        esperar: async ms => { estado.esperas.push(ms); },
    });
    return { db, agendador, store, vigia, estado };
}

function criar(store: ResponsabilidadesStore, titulo: string, s: EspecificacaoDaResponsabilidade): number {
    const r = store.criarResponsabilidade({ titulo, objetivo: titulo, conversaOrigem: 'c1', canalOrigem: 'telegram', modoNaCriacao: 'developer', especificacao: s, origem: 'teste' });
    const t = store.transicionar(r.id, 'ativar', { modo: 'developer', origem: 'teste' });
    if (!t.ok) throw new Error(`ativar: ${t.motivo}`);
    return r.id;
}

(async () => {
    const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 's522-'));

    console.log('\n=== S522.1 — classificação por sinal estruturado (ADR seção 8, item 3) ===');
    {
        assert(classificarFalha(FONTE, HTTP(401)) === 'credencial' && classificarFalha(FONTE, HTTP(403)) === 'credencial', '401 e 403 são credencial');
        assert(classificarFalha({ ...FONTE, credencial: { statusHttp: [407] } }, HTTP(407)) === 'credencial', 'status declarado como credencial');
        const cmd: DefinicaoDaFonte = { tipo: 'comando', comando: 'x', campoChave: 'k', credencial: { codigosDeSaida: [77] } };
        assert(classificarFalha(cmd, { success: false, output: 'negado', exitCode: 77 }) === 'credencial', 'código de saída declarado como credencial');
        for (const st of [500, 502, 503, 504, 429]) assert(classificarFalha(FONTE, HTTP(st)) === 'transitoria', `HTTP ${st} é transitória`);
        assert(classificarFalha(FONTE, HTTP(404)) === 'indeterminada' && classificarFalha(FONTE, HTTP(400)) === 'indeterminada', '404 e 400 são indeterminadas');
        assert(classificarFalha(FONTE, { success: false, output: '', error: 'qualquer texto', prazoEsgotado: true }) === 'transitoria', 'prazo esgotado é transitória pelo sinal, não pelo texto (A9)');
        assert(classificarFalha(FONTE, { success: false, output: '', error: 'Network Error: fetch failed', erroDeRede: 'ECONNREFUSED' }) === 'transitoria', 'erro de rede é transitória');
        assert(classificarFalha(cmd, { success: false, output: 'Error: connect ETIMEDOUT 192.0.2.1:22', exitCode: 1 }) === 'transitoria', 'comando sem sinal estruturado: padrão compartilhado no texto (ETIMEDOUT)');
        // Limite conhecido, registrado: o texto do ssh não casa os padrões compartilhados; fica indeterminada (sem retentativa,
        // mas conta no disjuntor igual). Ampliar a lista é decisão de projeto, não desta sprint.
        assert(classificarFalha(cmd, { success: false, output: 'ssh: connect to host x port 22: Connection timed out', exitCode: 255 }) === 'indeterminada', 'ssh "Connection timed out": indeterminada (limite registrado)');
        assert(classificarFalha(cmd, { success: false, output: 'erro de sintaxe', exitCode: 2 }) === 'indeterminada', 'o resto é indeterminada, sem adivinhar');
        const naoJson = itensDaSaida(FONTE, { success: true, output: '<html>', statusHttp: 200 });
        assert(!naoJson.ok && naoJson.classe === 'indeterminada', 'formato errado é falha indeterminada');
        const andamento = itensDaSaida(FONTE, { success: true, output: '', processoEmAndamento: 3 });
        assert(!andamento.ok && andamento.classe === 'indeterminada', 'comando que não terminou é indeterminada');
    }

    console.log('\n=== S522.2 — prazo da D4 na chamada; a chave das fontes antigas não muda ===');
    {
        assert(LIMITES_D4.falhasParaAbrir === 3 && LIMITES_D4.sucessosParaFechar === 2 && LIMITES_D4.prazoHttpMs === 15000 && LIMITES_D4.prazoComandoMs === 30000, 'valores da D4', LIMITES_D4);
        const http1 = chamadaDaFonte(FONTE);
        assert(http1.argumentos.timeout === 15000 && http1.argumentos.method === 'GET', 'api_request recebe timeout de 15 s', http1);
        assert(!('timeout' in FONTE.argumentos), 'a definição gravada não muda (o teto não entra na chave)');
        const cmd = chamadaDaFonte({ tipo: 'comando', comando: 'df', campoChave: 'm' });
        assert(cmd.nome === 'exec_command' && cmd.argumentos.timeout === 30000, 'comando recebe timeout de 30 s', cmd);
        const antiga = `ferramenta:api_request:${hashEstavel({ argumentos: FONTE.argumentos, campoChave: FONTE.campoChave, caminhoDosItens: FONTE.caminhoDosItens })}`;
        assert(chaveDaFonte(FONTE) === antiga, 'fonte sem os campos novos mantém a chave da RD-2', { atual: chaveDaFonte(FONTE), antiga });
        const comObs: DefinicaoDaFonte = { ...FONTE, camposFixos: { nome: 'x' }, observacao: { statusHttp: [503] } };
        assert(chaveDaFonte(comObs) !== antiga, 'ler 503 como observação é outra fonte (outra leitura do mesmo resultado)');
        assert(esperaDeRetentativaMs(1) === 400 && esperaDeRetentativaMs(2) === 800 && esperaDeRetentativaMs(9) === 2000, 'espera da ProactiveRecovery exportada, a mesma fórmula');
    }

    console.log('\n=== S522.3 — validação de observação e credencial ===');
    {
        const arq = path.join(pasta, 'valida.db');
        const { store } = instalacao(arq);
        const tenta = (d: DefinicaoDaFonte) => { try { store.obterOuCriarFonte(d); return null; } catch (e) { return (e as Error).message; } };
        assert(/campo-chave "nome"/.test(tenta({ ...FONTE, observacao: { statusHttp: [503] } }) ?? ''), 'observação exige o campo-chave nos campos fixos');
        assert(/pelo menos um/.test(tenta({ ...FONTE, camposFixos: { nome: 'a' }, observacao: {} }) ?? ''), 'observação vazia é recusada');
        assert(/ao mesmo tempo/.test(tenta({ ...FONTE, camposFixos: { nome: 'a' }, observacao: { statusHttp: [401] } }) ?? ''), '401 não pode ser observação e credencial ao mesmo tempo');
        assert(/lista de inteiros/.test(tenta({ ...FONTE, credencial: { statusHttp: ['x' as unknown as number] } }) ?? ''), 'credencial com código que não é inteiro é recusada');
        assert(tenta({ ...FONTE, camposFixos: { nome: 'db' }, observacao: { statusHttp: [502, 503], semResposta: true } }) === null, 'observação bem formada é aceita');
    }

    console.log('\n=== S522.4 — disjuntor: 3 falhas abrem; falha não mexe em nada; 2 sucessos voltam (A1–A4, A6) ===');
    {
        const arq = path.join(pasta, 'disjuntor.db');
        const { store, vigia, estado, agendador } = instalacao(arq);
        const fonte = store.obterOuCriarFonte(FONTE);
        const a = criar(store, 'A', spec(fonte.id, [regra(fonte.id, { prioridade: 'ALTO' })]));
        const b = criar(store, 'B', spec(fonte.id, [regra(fonte.id, { prioridade: 'CRITICO' })]));
        estado.padrao = OK([{ nome: 'db', status: 200 }, { nome: 'web', status: 200 }]);
        const r0 = await vigia.executarRodada(fonte.id);
        assert(r0.situacao === 'primeira', 'primeira rodada só grava', r0);
        const antes = store.obterFonte(fonte.id)!;

        estado.padrao = HTTP(503);
        const chamadasAntes = estado.chamadas.length;
        const r1 = await vigia.executarRodada(fonte.id);
        assert(r1.situacao === 'falha' && r1.classe === 'transitoria' && r1.tentativas === 2 && estado.chamadas.length - chamadasAntes === 2, '503: transitória, tenta de novo uma vez (A6)', r1);
        assert(estado.esperas.length === 1 && estado.esperas[0] === 400, 'a retentativa espera o mesmo que a ProactiveRecovery', estado.esperas);
        const f1 = store.obterFonte(fonte.id)!;
        assert(f1.estadoDoDisjuntor === 'CLOSED' && f1.falhasSeguidas === 1 && r1.abertas.length === 0, '1 falha: disjuntor fechado, nenhuma ocorrência (A1)', f1);
        assert(JSON.stringify(f1.vistos) === JSON.stringify(antes.vistos) && JSON.stringify(f1.ultimaObservacao) === JSON.stringify(antes.ultimaObservacao) && f1.ultimoSucesso === antes.ultimoSucesso, 'falha não mexe no último visto (A2)');
        const cegaA = store.obter(a)!.cegaDesde;
        assert(!!cegaA && store.obter(b)!.cegaDesde === cegaA && f1.falhaAtual?.desde === cegaA, '"cega desde" marcado nas duas responsabilidades', { cegaA, falha: f1.falhaAtual });

        const r2 = await vigia.executarRodada(fonte.id);
        assert(r2.disjuntor === 'CLOSED' && store.obterFonte(fonte.id)!.falhasSeguidas === 2 && r2.abertas.length === 0, '2 falhas: ainda fechado, nenhuma ocorrência (A1)', r2);
        assert(store.obter(a)!.cegaDesde === cegaA, 'a cegueira começa na primeira falha (não é sobrescrita)');

        const r3 = await vigia.executarRodada(fonte.id);
        const falhas = store.ocorrenciasAbertasDaFonte(fonte.id, chaveDaFalhaDaFonte(fonte.id));
        assert(r3.disjuntor === 'OPEN' && falhas.length === 2 && r3.abertas.length === 2, '3ª falha abre o disjuntor e uma ocorrência de falha por responsabilidade (A1)', { r3, falhas });
        assert(falhas.every(o => o.tipo === 'falha_da_fonte' && o.prioridade === 'CRITICO' && o.regra === null && o.resultado === 'pendente'), 'falha com a maior prioridade das regras da fonte (CRITICO), pendente para a RD-4', falhas);
        assert(maiorPrioridadeDaFonte([store.obter(a)!], fonte.id) === 'ALTO', 'maior prioridade é calculada pelas regras da fonte');
        assert(store.listarOcorrencias({ resultados: ['pendente'] }).filter(o => o.tipo === 'condicao').length === 0, 'nenhuma regra avaliada nas rodadas com falha (A2)');

        // Durante a falha, a fonte mudou de verdade: web caiu, cache entrou.
        estado.padrao = HTTP(503);
        const chamadas4 = estado.chamadas.length;
        const r4 = await vigia.executarRodada(fonte.id);
        assert(r4.tentativas === 1 && estado.chamadas.length - chamadas4 === 1, 'disjuntor aberto: a rodada é o teste, sem retentativa', r4);
        assert(r4.disjuntor === 'OPEN' && r4.abertas.length === 0 && r4.repetidas === 2, 'falha com o disjuntor aberto não abre outra ocorrência', r4);

        estado.padrao = OK([{ nome: 'db', status: 200 }, { nome: 'web', status: 500 }, { nome: 'cache', status: 200 }]);
        const r5 = await vigia.executarRodada(fonte.id);
        assert(r5.disjuntor === 'HALF_OPEN' && !r5.voltou, '1 sucesso depois de aberto: meio-aberto, sem volta (A3)', r5);
        assert(r5.mudados === 1 && r5.novos === 1 && r5.abertas.length === 2, 'o que mudou durante a falha aparece, comparado com o último sucesso (A4)', r5);
        assert(store.ocorrenciasAbertasDaFonte(fonte.id, chaveDaFalhaDaFonte(fonte.id)).length === 2 && !!store.obter(a)!.cegaDesde, 'a falha continua aberta e a cegueira também até fechar');

        estado.padrao = HTTP(502);
        const r6 = await vigia.executarRodada(fonte.id);
        assert(r6.disjuntor === 'OPEN' && r6.abertas.length === 0 && r6.repetidas === 2, 'falha no meio-aberto volta a abrir sem ocorrência nova (A3)', r6);

        estado.padrao = OK([{ nome: 'db', status: 200 }, { nome: 'web', status: 500 }, { nome: 'cache', status: 200 }]);
        const r7 = await vigia.executarRodada(fonte.id);
        assert(r7.disjuntor === 'HALF_OPEN' && !r7.voltou, 'de novo: 1 sucesso não basta');
        const r8 = await vigia.executarRodada(fonte.id);
        assert(r8.disjuntor === 'CLOSED' && r8.voltou === true && r8.voltas?.length === 2 && r8.abertas.length === 0, '2 sucessos seguidos: a fonte voltou; as voltas não contam como abertas (A3)', r8);
        assert(store.ocorrenciasAbertasDaFonte(fonte.id, chaveDaFalhaDaFonte(fonte.id)).length === 0, 'ocorrências de falha encerradas');
        const voltas = store.listarOcorrencias({}).filter(o => o.tipo === 'volta_da_fonte');
        assert(voltas.length === 2 && voltas.every(v => v.encerradaEm !== null && v.resultado === 'pendente' && (v.camposObservados as { falhas: number }).falhas === 5 && (v.camposObservados as { cegaDesde: string }).cegaDesde === cegaA), 'uma ocorrência de volta por responsabilidade, com cega desde e 5 rodadas com falha', voltas.map(v => v.camposObservados));
        assert(store.obter(a)!.cegaDesde === null && store.obter(b)!.cegaDesde === null && store.obterFonte(fonte.id)!.falhaAtual === null, 'cegueira e falha em curso limpas');

        // Fechado: uma falha e um sucesso não geram nada.
        estado.padrao = HTTP(500);
        await vigia.executarRodada(fonte.id);
        assert(!!store.obter(a)!.cegaDesde, 'falha isolada marca a cegueira');
        estado.padrao = OK([{ nome: 'db', status: 200 }, { nome: 'web', status: 500 }, { nome: 'cache', status: 200 }]);
        const r10 = await vigia.executarRodada(fonte.id);
        assert(r10.disjuntor === 'CLOSED' && !r10.voltou && store.obter(a)!.cegaDesde === null && store.obterFonte(fonte.id)!.falhasSeguidas === 0, 'fechado, um sucesso zera e limpa a cegueira, sem ocorrência de volta', r10);
        assert(store.listarOcorrencias({}).filter(o => o.tipo === 'volta_da_fonte').length === 2, 'nenhuma volta a mais');

        // Indeterminada: não tenta de novo, conta como falha.
        estado.padrao = { success: true, output: 'não é json', statusHttp: 200 };
        const r11 = await vigia.executarRodada(fonte.id);
        assert(r11.classe === 'indeterminada' && r11.tentativas === 1 && store.obterFonte(fonte.id)!.falhasSeguidas === 1, 'indeterminada: sem retentativa e conta no disjuntor (A6)', r11);
        assert(agendador.listTasks().filter(t => t.action_type === 'vigia_fonte' && t.active).length === 1, 'a fonte continua agendada');
    }

    console.log('\n=== S522.5 — credencial para na primeira e só volta quando o dono libera (A5) ===');
    {
        const arq = path.join(pasta, 'credencial.db');
        const { store, vigia, estado, agendador } = instalacao(arq);
        const fonte = store.obterOuCriarFonte(FONTE);
        const a = criar(store, 'A', spec(fonte.id));
        estado.padrao = OK([{ nome: 'db', status: 200 }]);
        await vigia.executarRodada(fonte.id);
        estado.padrao = HTTP(401);
        const n = estado.chamadas.length;
        const r = await vigia.executarRodada(fonte.id);
        assert(r.classe === 'credencial' && r.tentativas === 1 && estado.chamadas.length - n === 1, '401: credencial, sem retentativa', r);
        assert(r.disjuntor === 'credencial_invalida' && r.abertas.length === 1, 'ocorrência de falha já na primeira', r);
        const tarefa = agendador.getTask(store.obterFonte(fonte.id)!.tarefaDoAgendadorId!)!;
        assert(!tarefa.active, 'a tarefa da fonte foi pausada', tarefa);
        const r2 = await vigia.executarRodada(fonte.id);
        assert(r2.situacao === 'credencial_pendente' && estado.chamadas.length - n === 1, 'disparo mesmo assim (ex.: atrasado) não consulta', r2);
        vigia.sincronizarTodas();
        assert(!agendador.getTask(tarefa.id)!.active, 'o boot não religa a fonte parada por credencial');
        assert(store.liberarCredencialDaFonte(999, 't').ok === false, 'liberar fonte inexistente é recusado');
        const lib = store.liberarCredencialDaFonte(fonte.id, 'teste:dono');
        assert(lib.ok && !!agendador.getTask(tarefa.id)!.active && store.obterFonte(fonte.id)!.estadoDoDisjuntor === 'HALF_OPEN', 'o dono libera: a tarefa volta, meio-aberto', lib);
        assert(estado.auditoria.some(v => v.includes('credencial_liberada')), 'liberação auditada');
        assert(store.liberarCredencialDaFonte(fonte.id, 't').ok === false, 'liberar de novo, sem estar parada, é recusado');
        estado.padrao = OK([{ nome: 'db', status: 200 }]);
        const s1 = await vigia.executarRodada(fonte.id);
        const s2 = await vigia.executarRodada(fonte.id);
        assert(s1.disjuntor === 'HALF_OPEN' && s2.disjuntor === 'CLOSED' && s2.voltou === true, 'volta pela regra dos 2 sucessos', { s1, s2 });
        assert(store.obter(a)!.cegaDesde === null, 'cegueira limpa');
    }

    console.log('\n=== S522.6 — reinício: disjuntor, falhas e cegueira sobrevivem (A7) ===');
    {
        const arq = path.join(pasta, 'reinicio.db');
        let i = instalacao(arq);
        const fonte = i.store.obterOuCriarFonte(FONTE);
        const a = criar(i.store, 'A', spec(fonte.id));
        i.estado.padrao = OK([{ nome: 'db', status: 200 }]);
        await i.vigia.executarRodada(fonte.id);
        i.estado.padrao = HTTP(503);
        for (let k = 0; k < 3; k++) await i.vigia.executarRodada(fonte.id);
        const cega = i.store.obter(a)!.cegaDesde;
        i.agendador.stopAll();
        i.db.close();
        i = instalacao(arq);
        i.vigia.sincronizarTodas();
        const f = i.store.obterFonte(fonte.id)!;
        assert(f.estadoDoDisjuntor === 'OPEN' && f.falhasSeguidas === 3 && f.falhaAtual?.falhas === 3 && i.store.obter(a)!.cegaDesde === cega, 'depois do reinício: aberto, 3 falhas, mesma cegueira', f);
        assert(i.agendador.listTasks().filter(t => t.action_type === 'vigia_fonte').length === 1, 'sem tarefa duplicada');
        i.estado.padrao = OK([{ nome: 'db', status: 200 }]);
        const s1 = await i.vigia.executarRodada(fonte.id);
        assert(s1.disjuntor === 'HALF_OPEN' && !s1.voltou, 'um sucesso depois do reinício não basta: o estado salvo valeu', s1);
        const s2 = await i.vigia.executarRodada(fonte.id);
        assert(s2.voltou === true, 'segundo sucesso: volta');
        i.agendador.stopAll();
        i.db.close();
    }

    console.log('\n=== S522.7 — "bloqueada pelo modo" não é falha da fonte (A11) ===');
    {
        const arq = path.join(pasta, 'modo.db');
        const { store, vigia, estado } = instalacao(arq);
        const fonte = store.obterOuCriarFonte({ tipo: 'comando', comando: 'echo [] ', campoChave: 'k' });
        criar(store, 'A', spec(fonte.id, [regra(fonte.id)]));
        estado.precisa = true;
        const n = estado.chamadas.length;
        const r = await vigia.executarRodada(fonte.id);
        const f = store.obterFonte(fonte.id)!;
        assert(r.situacao === 'bloqueada' && estado.chamadas.length === n, 'sem aprovação no modo atual: nada executado', r);
        assert(f.falhasSeguidas === 0 && f.estadoDoDisjuntor === 'CLOSED' && f.falhaAtual === null, 'o bloqueio não conta no disjuntor', f);
    }

    console.log('\n=== S522.8 — observação declarada vira item e regra, não falha (A8) ===');
    {
        const arq = path.join(pasta, 'observacao.db');
        const { store, vigia, estado } = instalacao(arq);
        const def: DefinicaoDaFonte = {
            tipo: 'ferramenta', ferramenta: 'api_request', argumentos: { method: 'GET', url: 'http://servico.exemplo/saude' },
            campoChave: 'servico', camposFixos: { servico: 'db' }, observacao: { statusHttp: [502, 503], semResposta: true },
        };
        const fonte = store.obterOuCriarFonte(def);
        const r503: RegraDaResponsabilidade = { id: 'R503', fonteId: fonte.id, condicao: { tipo: 'em_lista', campo: '_fonte.statusHttp', valores: [502, 503] }, prioridade: 'CRITICO' };
        const rMudo: RegraDaResponsabilidade = { id: 'RMUDO', fonteId: fonte.id, condicao: { tipo: 'comparar', campo: '_fonte.semResposta', operador: '==', valor: true }, prioridade: 'CRITICO' };
        criar(store, 'Saúde do db', spec(fonte.id, [r503, rMudo]));
        estado.padrao = { success: true, output: '{"status":"ok"}', statusHttp: 200 };
        await vigia.executarRodada(fonte.id);
        const visto = store.obterFonte(fonte.id)!.vistos;
        assert(Object.keys(visto).length === 1 && Object.keys(visto)[0] === 'db', 'os campos fixos identificam o item da resposta', visto);

        estado.padrao = HTTP(503);
        const o1 = await vigia.executarRodada(fonte.id);
        const f1 = store.obterFonte(fonte.id)!;
        assert(o1.situacao === 'ok' && o1.abertas.length === 1 && f1.falhasSeguidas === 0 && f1.falhaAtual === null && o1.tentativas === 1, '503 declarado: observação; abre a regra, não conta como falha, sem retentativa', { o1, f1 });

        estado.padrao = { success: false, output: '', error: 'Network Error: fetch failed (ECONNREFUSED)', erroDeRede: 'ECONNREFUSED' };
        const o2 = await vigia.executarRodada(fonte.id);
        assert(o2.situacao === 'ok' && o2.abertas.length === 1 && store.obterFonte(fonte.id)!.falhasSeguidas === 0, 'sem resposta declarada: abre a regra "sem resposta", não é falha', o2);

        estado.padrao = { success: true, output: '{"status":"ok"}', statusHttp: 200 };
        const o3 = await vigia.executarRodada(fonte.id);
        assert(o3.encerradas.length === 2 && o3.indeterminadas === 0, 'resposta 200 encerra os dois episódios (semResposta=false é fato, não ausência)', o3);

        estado.padrao = HTTP(500);
        const o4 = await vigia.executarRodada(fonte.id);
        assert(o4.situacao === 'falha' && o4.classe === 'transitoria', 'o que não foi declarado continua sendo falha', o4);
        assert(observacaoDeclarada(def, HTTP(500)) === null && observacaoDeclarada(def, HTTP(503)) === 'HTTP 503', 'observacaoDeclarada só casa o declarado');
    }

    console.log('\n=== S522.9 — concorrência: rodada em andamento não conta falha duas vezes ===');
    {
        const arq = path.join(pasta, 'concorrencia.db');
        const { store, vigia, estado } = instalacao(arq);
        const fonte = store.obterOuCriarFonte(FONTE);
        criar(store, 'A', spec(fonte.id));
        estado.padrao = OK([{ nome: 'db', status: 200 }]);
        await vigia.executarRodada(fonte.id);
        estado.padrao = HTTP(404);
        estado.atraso = 150;
        const [x, y] = await Promise.all([vigia.executarRodada(fonte.id), vigia.executarRodada(fonte.id)]);
        assert([x.situacao, y.situacao].sort().join(',') === 'em_andamento,falha' && store.obterFonte(fonte.id)!.falhasSeguidas === 1, 'uma rodada só por vez', { x: x.situacao, y: y.situacao });
    }

    console.log('\n=== S522.10 — banco da RD-2 migra; CircuitBreaker dos provedores não muda (A10) ===');
    {
        const arq = path.join(pasta, 'migra.db');
        let db = new Database(arq);
        let store = new ResponsabilidadesStore(db);
        const fonte = store.obterOuCriarFonte(FONTE);
        db.exec('ALTER TABLE vigia_fontes DROP COLUMN sucessos_seguidos; ALTER TABLE vigia_fontes DROP COLUMN falha_atual; ALTER TABLE vigia_ocorrencias DROP COLUMN tipo;');
        db.close();
        db = new Database(arq);
        store = new ResponsabilidadesStore(db);
        const f = store.obterFonte(fonte.id)!;
        assert(f.sucessosSeguidos === 0 && f.falhaAtual === null && f.estadoDoDisjuntor === 'CLOSED', 'colunas novas criadas num banco antigo, com os padrões', f);
        db.close();

        const cb = new CircuitBreaker({ name: 's522-provedor' });
        for (let k = 0; k < 4; k++) cb.recordFailure('x');
        assert(cb.getState() === 'CLOSED', 'padrão do provedor: 4 falhas não abrem');
        cb.recordFailure('x');
        assert(cb.getState() === 'OPEN', 'padrão do provedor: a 5ª abre');
        const salvo = cb.exportarEstado();
        const outro = new CircuitBreaker({ name: 's522-copia', resetTimeoutMs: 60_000 });
        outro.restaurarEstado(salvo);
        assert(outro.getState() === 'OPEN' && outro.getFailureCount() === 5 && outro.canExecute() === false, 'restaurado: mesmo estado, mesma espera', outro.exportarEstado());
        let recusou = false;
        try { outro.restaurarEstado({ estado: 'QUEBRADO', falhasSeguidas: 0, sucessosSeguidos: 0 }); } catch { recusou = true; }
        assert(recusou && outro.getState() === 'OPEN', 'estado desconhecido é recusado, sem adivinhar');
    }

    console.log('\n=== S522.11 — ponta a ponta com a api_request e o exec_command reais (A9, A10) ===');
    {
        let pedidos = 0;
        const servidor = http.createServer((req, res) => {
            pedidos++;
            if (req.url === '/lento') { setTimeout(() => { res.writeHead(200); res.end('{"servicos":[]}'); }, 1200); return; }
            if (req.url === '/negado') { res.writeHead(401); res.end('nao'); return; }
            res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"servicos":[{"nome":"db","status":200}]}');
        });
        await new Promise<void>(r => servidor.listen(0, '127.0.0.1', () => r()));
        const porta = (servidor.address() as AddressInfo).port;
        const api = new ApiRequestTool();

        const lento = await api.execute({ method: 'GET', url: `http://127.0.0.1:${porta}/lento`, timeout: 300 });
        assert(!lento.success && lento.prazoEsgotado === true && classificarFalha(FONTE, lento) === 'transitoria', 'api_request real: teto estourado vira prazoEsgotado, transitória (A9)', lento);
        const semTeto = await api.execute({ method: 'GET', url: `http://127.0.0.1:${porta}/lento` });
        assert(semTeto.success && semTeto.prazoEsgotado === undefined, 'api_request sem timeout: sem teto, como antes (A10)', semTeto);
        const negado = await api.execute({ method: 'GET', url: `http://127.0.0.1:${porta}/negado` });
        assert(negado.statusHttp === 401 && classificarFalha(FONTE, negado) === 'credencial', 'api_request real: 401 é credencial', negado);
        const fechado = http.createServer();
        await new Promise<void>(r => fechado.listen(0, '127.0.0.1', () => r()));
        const portaFechada = (fechado.address() as AddressInfo).port;
        await new Promise<void>(r => fechado.close(() => r()));
        const recusado = await api.execute({ method: 'GET', url: `http://127.0.0.1:${portaFechada}/x` });
        assert(!recusado.success && recusado.erroDeRede === 'ECONNREFUSED' && classificarFalha(FONTE, recusado) === 'transitoria', 'api_request real: conexão recusada traz o código de rede', recusado);

        // A vigia com a ferramenta real e prazo curto: retentativa real, duas requisições.
        const arq = path.join(pasta, 'real.db');
        const db = new Database(arq);
        const agendador = new SchedulerService(arq, db);
        const store = new ResponsabilidadesStore(db);
        const vigia = new VigiaDasFontes({
            store, agendador, precisaDeAprovacao: () => false, limites: { prazoHttpMs: 300 },
            executarFerramenta: (nome, args) => nome === 'api_request' ? api.execute(args) : Promise.reject(new Error(nome)),
        });
        const fonte = store.obterOuCriarFonte({ ...FONTE, argumentos: { method: 'GET', url: `http://127.0.0.1:${porta}/lento` } });
        criar(store, 'Real', spec(fonte.id));
        const antes = pedidos;
        const r = await vigia.executarRodada(fonte.id);
        assert(r.situacao === 'falha' && r.classe === 'transitoria' && r.tentativas === 2 && pedidos - antes === 2, 'rodada real: prazo da fonte, transitória, uma retentativa com espera real', { r, pedidos: pedidos - antes });
        agendador.stopAll();
        db.close();
        await new Promise<void>(res => servidor.close(() => res()));

        const exec = new ExecCommandTool();
        const t0 = Date.now();
        const preso = await exec.execute({ command: `node -e "setInterval(()=>process.stdout.write('.'),200)"`, timeout: 1500 });
        assert(!preso.success && preso.prazoEsgotado === true && classificarFalha({ tipo: 'comando', comando: 'x', campoChave: 'k' }, preso) === 'transitoria', 'exec_command real: teto estourado vira prazoEsgotado (A9)', { preso, ms: Date.now() - t0 });
        const normal = await exec.execute({ command: 'node -e "process.exit(3)"' });
        assert(!normal.success && normal.exitCode === 3 && normal.prazoEsgotado === undefined, 'exec_command sem timeout: código de saída como antes, sem prazoEsgotado (A10)', normal);
    }

    try { fs.rmSync(pasta, { recursive: true, force: true }); } catch { /* arquivos ainda abertos no Windows */ }
    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
