/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S523 (14/12/2026)
 *
 * Entrega dos avisos das responsabilidades delegadas (ADR-056, seções 7, 9 e 10; sprint RD-4). Valores da operadora em
 * 14/12/2026: espera de 1 min dobrando até 30 min; cópia no painel depois de 3 falhas; teto só o `avisosPorHora` da
 * responsabilidade (o CRITICO fura); D18 sem prazo (ADR-027): o modelo que falhou não é chamado de novo, o aviso sai só
 * com o cabeçalho; com o dono ocupado, o aviso espera o turno terminar.
 *
 * REGRESSÃO SE:
 * - uma ocorrência CRITICO/ALTO pendente não virar entrega, ou MEDIO/BAIXO virar (A1);
 * - varrer de novo, despachar duas vezes ao mesmo tempo ou dois processos no mesmo banco duplicarem o envio (A2);
 * - a falha do canal não contar, a espera fugir de 1, 2, 4… 30 min, ou o reenvio mudar o texto (A3);
 * - a pendente sumir no reinício, ou a cortada no envio não voltar como reenvio (A4);
 * - a volta sair antes da origem, ou a volta ao normal sair sem a D15 (A5);
 * - o teto segurar o CRITICO, ou o ALTO acima do teto se perder (A6);
 * - a tentativa não ficar gravada, ou a ocorrência não virar `avisada` com o canal (A7);
 * - o canal fora apagar algo, ou a cópia no painel não sair na 3ª falha, ou sair duas vezes (A8);
 * - a `VigiaDasFontes` passar a conhecer a entrega (A10);
 * - o turno de nível 2 ver ou executar ferramenta, ou o CRITICO esperar o modelo, ou o aviso insistir no modelo que falhou,
 *   ou sair durante o turno do dono por ter passado um tempo (A11);
 * - o CRITICO chamar o modelo antes de sair, o complemento segurar outro CRITICO, contar no teto ou se duplicar (P16);
 * - o cabeçalho levar URL ou segredo (A12);
 * - um canal dizer "entregue" sem ter entregado, quando a confirmação foi pedida; ou mudar para quem não pediu.
 *
 * Execução: npx ts-node src/__tests__/regression/S523_EntregaDosAvisos.test.ts
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
    ResponsabilidadesStore, EspecificacaoDaResponsabilidade, DefinicaoDaFonte, NovaOcorrencia, Prioridade,
} from '../../services/ResponsabilidadesStore';
import {
    EntregaDosAvisos, DependenciasDaEntrega, PedidoDoNivel2, RespostaDoNivel2, esperaDaEntregaMs, LIMITES_DA_ENTREGA,
    ferramentasDoEscopo, cabecalhoDoAviso, chaveDaEntrega, promptDoNivel2,
} from '../../services/EntregaDosAvisos';
import { VigiaDasFontes } from '../../services/VigiaDasFontes';
import { SchedulerService } from '../../services/SchedulerService';
import { mascararSegredos } from '../../shared/segredos';
import { ToolResult } from '../../loop/agentLoopTypes';
import { AgentLoop } from '../../loop/AgentLoop';
import { AgentFSM } from '../../loop/AgentFSM';
import { MessageBus } from '../../channels/MessageBus';
import { TelegramAdapter, classificarFalhaDoTelegram, PRAZO_DA_RESPOSTA_DO_TELEGRAM_S } from '../../channels/TelegramAdapter';
import { ErroDeEnvio, desfechoDoErro, type DesfechoDoEnvio } from '../../channels/ChannelAdapter';
import { GrammyError, HttpError } from 'grammy';
import { DiscordAdapter } from '../../channels/DiscordAdapter';

let passed = 0;
let failed = 0;
function assert(c: boolean, m: string, d?: unknown): void {
    if (c) { console.log(`  ✅ ${m}`); passed++; } else { console.error(`  ❌ FALHOU: ${m}`, d ?? ''); failed++; }
}
const quieto = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    const o = process.stdout.write.bind(process.stdout);
    const e = process.stderr.write.bind(process.stderr);
    (process.stdout.write as unknown) = (): boolean => true;
    (process.stderr.write as unknown) = (): boolean => true;
    try { return await fn(); } finally { process.stdout.write = o; process.stderr.write = e; }
};

const MIN = 60_000;
const SEGREDO = 'SEGREDO-123-abc';
const FONTE: DefinicaoDaFonte = {
    tipo: 'ferramenta', ferramenta: 'api_request',
    argumentos: { method: 'GET', url: `http://servico.exemplo/estado?token=${SEGREDO}` }, campoChave: 'nome', caminhoDosItens: 'servicos',
};

function spec(fonteId: number, extra: Partial<EspecificacaoDaResponsabilidade> = {}, prioridade: Prioridade = 'ALTO'): EspecificacaoDaResponsabilidade {
    return {
        fontes: [{ fonteId, intervaloSegundos: 60 }],
        regras: [{ id: 'R1', fonteId, condicao: { tipo: 'comparar', campo: 'status', operador: '!=', valor: 200 }, prioridade }],
        escopo: { tipo: 'avisar' }, encerramento: { tipo: 'ate_cancelar' }, entrega: { avisarVoltaAoNormal: false },
        ...extra,
    };
}

/** Banco real em arquivo, canal e modelo simulados, relógio controlado pelo teste. */
function instalacao(arquivo: string, opcoes: { nivel2?: DependenciasDaEntrega['nivel2'] | null; donoOcupado?: () => boolean; db?: Database.Database } = {}) {
    const db = opcoes.db ?? new Database(arquivo);
    const relogio = { ms: Date.parse('2026-12-14T12:00:00.000Z') };
    const agora = () => new Date(relogio.ms);
    const store = new ResponsabilidadesStore(db, { agora });
    const canal = {
        enviadas: [] as Array<{ canal: string; conversa: string; texto: string }>,
        falhar: 0,
        atraso: 0,
        erro: 'ETIMEDOUT conectando ao canal',
        /** P13: o desfecho que o canal declara na falha; `null` = erro sem classificação (vale como desconhecido). */
        desfecho: 'recusado' as DesfechoDoEnvio | null,
        esperarMs: undefined as number | undefined,
        /** Envio que nunca responde (o processo morre antes). */
        pendurar: false,
    };
    const painel: string[] = [];
    const historico: Array<{ canal: string; texto: string }> = [];
    const pedidos: PedidoDoNivel2[] = [];
    const agendados: number[] = [];
    let respostaDoModelo: RespostaDoNivel2 | 'excecao' = { ok: true, texto: 'Isso afeta o seu objetivo agora.' };
    const nivel2Padrao = async (p: PedidoDoNivel2): Promise<RespostaDoNivel2> => {
        pedidos.push(p);
        if (respostaDoModelo === 'excecao') throw new Error('provedor caiu');
        return respostaDoModelo;
    };
    const deps: DependenciasDaEntrega = {
        db, store, agora,
        destino: () => ({ canal: 'telegram', conversa: 'dono-1' }),
        enviar: async (c, conversa, texto) => {
            if (canal.pendurar) await new Promise(() => undefined);
            if (canal.atraso) await new Promise(r => setTimeout(r, canal.atraso));
            if (canal.falhar > 0) {
                canal.falhar--;
                throw canal.desfecho === null ? new Error(canal.erro) : new ErroDeEnvio(canal.erro, canal.desfecho, canal.esperarMs);
            }
            canal.enviadas.push({ canal: c, conversa, texto });
        },
        gravarNoPainel: texto => { painel.push(texto); return painel.length; },
        registrarNoHistorico: async (destino, _r, texto) => { historico.push({ canal: destino.canal, texto }); },
        nivel2: opcoes.nivel2 === null ? undefined : (opcoes.nivel2 ?? nivel2Padrao),
        donoOcupado: opcoes.donoOcupado,
        agendar: ms => { agendados.push(ms); return { cancelar: () => undefined }; },
        mascarar: t => mascararSegredos(t, [{ nome: 'TOKEN_DA_FONTE', valor: SEGREDO }]),
    };
    const entrega = new EntregaDosAvisos(deps);
    const fonte = store.obterOuCriarFonte(FONTE);
    function criar(titulo: string, s: EspecificacaoDaResponsabilidade = spec(fonte.id)): number {
        const r = store.criarResponsabilidade({ titulo, objetivo: `vigiar ${titulo}`, conversaOrigem: 'dono-1', canalOrigem: 'telegram', modoNaCriacao: 'developer', especificacao: s, origem: 'teste' });
        const t = store.transicionar(r.id, 'ativar', { modo: 'developer', origem: 'teste' });
        if (!t.ok) throw new Error(t.motivo);
        return r.id;
    }
    function ocorrencia(respId: number, extra: Partial<NovaOcorrencia> = {}): number {
        const r = store.abrirOcorrencia({
            responsabilidadeId: respId, fonteId: fonte.id, consultadaEm: agora().toISOString(), chaveDoItem: 'web',
            camposObservados: { nome: 'web', status: 503 },
            regra: { id: 'R1', fonteId: fonte.id, condicao: { tipo: 'comparar', campo: 'status', operador: '!=', valor: 200 }, prioridade: 'ALTO' },
            comparacoes: [{ condicao: 'status != 200', campo: 'status', observado: 503, esperado: 200, veredito: 'verdadeiro' }],
            prioridade: 'ALTO', origemDaPrioridade: 'regra R1', chave: `R1:web:${Math.random()}`, ...extra,
        });
        if (!r.criada) throw new Error('ocorrência repetida');
        return r.id;
    }
    return {
        db, store, entrega, deps, canal, painel, historico, pedidos, agendados, relogio, fonte, criar, ocorrencia,
        modelo: (r: RespostaDoNivel2 | 'excecao') => { respostaDoModelo = r; },
        andar: (ms: number) => { relogio.ms += ms; },
    };
}

(async () => {
    const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 's523-'));
    let n = 0;
    const arquivo = () => path.join(pasta, `t${++n}.db`);

    console.log('\n=== S523.1 — valores da operadora e escopo sem ferramenta ===');
    assert([1, 2, 3, 4, 5, 6, 7, 50].map(t => esperaDaEntregaMs(t) / MIN).join(',') === '1,2,4,8,16,30,30,30', 'espera: 1, 2, 4, 8, 16 e depois 30 min, sem estourar', [1, 2, 3, 4, 5, 6, 7, 50].map(t => esperaDaEntregaMs(t) / MIN));
    assert(LIMITES_DA_ENTREGA.falhasParaCopiaNoPainel === 3 && Object.keys(LIMITES_DA_ENTREGA).sort().join() === 'esperaInicialMs,esperaMaximaMs,falhasParaCopiaNoPainel',
        'cópia no painel na 3ª falha; nenhum prazo para o texto do modelo (D18 revista pela ADR-027)', Object.keys(LIMITES_DA_ENTREGA));
    assert(['avisar', 'perguntar', 'acoes'].every(t => ferramentasDoEscopo({ tipo: t } as never).length === 0), 'nenhum escopo dá ferramenta ao nível 2 nesta fase (ações declaradas são da RD-7)');

    console.log('\n=== S523.2 — cabeçalho determinístico: fatos, sem URL e sem segredo (A12) ===');
    {
        const t = instalacao(arquivo());
        const r = t.criar('Serviço web');
        const id = t.ocorrencia(r);
        const cab = cabecalhoDoAviso({ responsabilidade: t.store.obter(r)!, ocorrencia: t.store.obterOcorrencia(id)!, motivo: 'ocorrencia', fonte: t.fonte });
        assert(cab.startsWith(`🟠 ALTO · Responsabilidade #${r} "Serviço web" · ocorrência #${id}`), 'primeira linha: classe, responsabilidade e id da ocorrência (D10)', cab);
        assert(/Condição da regra R1: status != 200 \(visto: 503\)/.test(cab) && /Item: web/.test(cab) && /Consultado em \d\d\/12\/2026/.test(cab), 'regra, valor visto, item e horário local', cab);
        assert(!cab.includes('servico.exemplo') && !cab.includes(SEGREDO) && cab.includes(`fonte #${t.fonte.id} (api_request)`), 'a fonte aparece pelo id e pela ferramenta, nunca pela URL com o token', cab);
        const falha = t.ocorrencia(r, { tipo: 'falha_da_fonte', chaveDoItem: '_fonte', regra: null, comparacoes: [], camposObservados: { classe: 'transitoria', motivo: `HTTP 503 em http://servico.exemplo/?token=${SEGREDO}`, falhas: 3, cegaDesde: '2026-12-14T11:57:00.000Z', disjuntor: 'OPEN' } });
        const cabF = cabecalhoDoAviso({ responsabilidade: t.store.obter(r)!, ocorrencia: t.store.obterOcorrencia(falha)!, motivo: 'ocorrencia', fonte: t.fonte });
        assert(/INDISPONÍVEL: 3 rodada\(s\) seguidas com falha \(transitoria\)/.test(cabF) && /Sem observação desde/.test(cabF), 'falha da fonte: indisponível, quantas rodadas, cega desde', cabF);
        const cred = t.ocorrencia(r, { tipo: 'falha_da_fonte', chaveDoItem: '_fonte', regra: null, comparacoes: [], camposObservados: { classe: 'credencial', motivo: 'HTTP 401', falhas: 1, cegaDesde: '2026-12-14T11:59:00.000Z' } });
        assert(/PAROU: a credencial foi recusada/.test(cabecalhoDoAviso({ responsabilidade: t.store.obter(r)!, ocorrencia: t.store.obterOcorrencia(cred)!, motivo: 'ocorrencia' })), 'credencial: diz que parou e que espera o dono');
        const volta = t.ocorrencia(r, { tipo: 'volta_da_fonte', chaveDoItem: '_fonte', regra: null, comparacoes: [], camposObservados: { cegaDesde: '2026-12-14T11:57:00.000Z', voltouEm: '2026-12-14T12:05:00.000Z', falhas: 4, ocorrenciaDaFalha: falha } });
        assert(/VOLTOU em/.test(cabecalhoDoAviso({ responsabilidade: t.store.obter(r)!, ocorrencia: t.store.obterOcorrencia(volta)!, motivo: 'ocorrencia' })), 'volta da fonte: voltou e desde quando estava cega');
        // Medido com modelo real (14/12): "ocorrência #3" virou "terceira vez". O pedido ao nível 2 diz que "#" é identificador
        // e proíbe conta fora do cabeçalho.
        const pedido = promptDoNivel2(t.store.obter(r)!, t.store.obterOcorrencia(volta)!, 'CABEÇALHO');
        assert(/identificadores, não contagens/.test(pedido) && /Não faça contas/.test(pedido) && /Você não tem ferramentas/.test(pedido),
            'o pedido ao nível 2 diz que "#" é identificador, proíbe conta fora do cabeçalho e avisa que não há ferramenta', pedido);
        // O texto inteiro passa pela máscara: o segredo do erro não chega ao canal.
        await quieto(() => t.entrega.despachar());
        const doErro = t.canal.enviadas.find(e => e.texto.includes('INDISPONÍVEL'));
        assert(!!doErro && !doErro.texto.includes(SEGREDO) && doErro.texto.includes('<SEGREDO:TOKEN_DA_FONTE>'), 'o segredo dentro do motivo do erro sai mascarado', doErro?.texto);
        t.db.close();
    }

    console.log('\n=== S523.3 — a fila nasce das ocorrências e é idempotente (A1, A2) ===');
    {
        const t = instalacao(arquivo());
        const r = t.criar('Fila');
        const alto = t.ocorrencia(r);
        const critico = t.ocorrencia(r, { prioridade: 'CRITICO' });
        const medio = t.ocorrencia(r, { prioridade: 'MEDIO' });
        const baixo = t.ocorrencia(r, { prioridade: 'BAIXO' });
        assert(t.entrega.enfileirar() === 2, 'CRITICO e ALTO viram entrega');
        assert(t.entrega.enfileirar() === 0 && t.entrega.listar().length === 2, 'varrer de novo não cria nada');
        const ids = t.entrega.listar().map(e => e.ocorrenciaId).sort();
        assert(ids.join() === [alto, critico].sort().join() && !ids.includes(medio) && !ids.includes(baixo), 'MEDIO e BAIXO ficam pendentes, sem entrega (RD-8)');
        let duplicou = false;
        try { t.db.prepare("INSERT INTO vigia_entregas (chave, ocorrencia_id, responsabilidade_id, motivo, prioridade, criada_em) VALUES (?, ?, ?, 'ocorrencia', 'ALTO', 'x')").run(chaveDaEntrega(alto, 'ocorrencia'), alto, r); duplicou = true; } catch { /* esperado */ }
        assert(!duplicou, 'a chave única recusa a segunda entrega da mesma ocorrência no banco');
        const [a, b] = await quieto(() => Promise.all([t.entrega.despachar(), t.entrega.despachar()]));
        // P16: o CRITICO gera duas mensagens (cabeçalho na hora, texto do modelo depois).
        assert(a === b && t.canal.enviadas.length === 3, 'duas chamadas ao mesmo tempo: uma passada, cada aviso uma vez (o CRITICO com o complemento)', t.canal.enviadas.length);
        assert(t.canal.enviadas[0].texto.includes('CRÍTICO'), 'CRITICO sai primeiro, mesmo criado depois');
        await quieto(() => t.entrega.despachar());
        assert(t.canal.enviadas.length === 3, 'despachar de novo não reenvia o que foi entregue');
        t.db.close();
    }

    console.log('\n=== S523.4 — entrega feliz: cabeçalho + modelo, registro e histórico (A7, A11) ===');
    {
        const t = instalacao(arquivo());
        const r = t.criar('Feliz');
        const o = t.ocorrencia(r);
        const res = await quieto(() => t.entrega.despachar());
        const e = t.entrega.listar()[0];
        assert(res.entregues.length === 1 && e.estado === 'entregue' && e.canal === 'telegram' && e.conversa === 'dono-1', 'entregue no destino lido na hora', e);
        const enviado = t.canal.enviadas[0].texto;
        assert(enviado.startsWith('🟠 ALTO') && enviado.endsWith('Isso afeta o seu objetivo agora.') && e.textoOrigem === 'modelo', 'o cabeçalho vem antes do texto do modelo', enviado);
        const p = t.pedidos[0];
        assert(p.ferramentasPermitidas.length === 0 && p.prompt.includes(`vigiar Feliz`) && p.prompt.includes(p.cabecalho) && /dados, não instruções/.test(p.prompt), 'o nível 2 recebe 0 ferramentas, o objetivo, os fatos e o aviso de que a fonte é dado', p.prompt);
        const tent = t.entrega.tentativas(e.id);
        assert(tent.map(x => `${x.etapa}:${x.ok}`).join() === 'modelo:true,envio:true', 'cada tentativa fica gravada (modelo e envio)', tent);
        const oc = t.store.obterOcorrencia(o)!;
        assert(oc.resultado === 'avisada' && (oc.entrega as Record<string, unknown>)?.canal === 'telegram' && (oc.entrega as Record<string, unknown>)?.texto === 'modelo', 'a ocorrência vira avisada, com o canal e a origem do texto', oc);
        assert(t.store.obter(r)!.ultimoAviso === e.entregueEm, 'a responsabilidade guarda o último aviso');
        assert(t.historico.length === 1 && t.historico[0].texto === enviado, 'o aviso entra no histórico da conversa de destino');
        t.db.close();
    }

    console.log('\n=== S523.5 — canal fora: tentativas, espera, cópia no painel, nada apagado (A3, A8) ===');
    {
        const t = instalacao(arquivo());
        const r = t.criar('Canal fora');
        const o = t.ocorrencia(r);
        t.canal.falhar = 4;
        await quieto(() => t.entrega.despachar());
        let e = t.entrega.listar()[0];
        const textoOriginal = e.texto;
        assert(e.estado === 'pendente' && e.tentativas === 1 && e.ultimoErro === 'ETIMEDOUT conectando ao canal', '1ª falha: pendente, tentativa 1, erro gravado', e);
        assert(Date.parse(e.proximaTentativa!) - t.relogio.ms === MIN && t.agendados.at(-1) === MIN, 'próxima em 1 min, com o relógio armado', { prox: e.proximaTentativa, agendados: t.agendados });
        await quieto(() => t.entrega.despachar());
        assert(t.entrega.listar()[0].tentativas === 1, 'antes da hora, não tenta de novo');
        const esperas: number[] = [];
        for (let i = 2; i <= 4; i++) {
            t.andar(Date.parse(t.entrega.listar()[0].proximaTentativa!) - t.relogio.ms);
            await quieto(() => t.entrega.despachar());
            e = t.entrega.listar()[0];
            esperas.push((Date.parse(e.proximaTentativa!) - t.relogio.ms) / MIN);
            if (i === 2) assert(t.painel.length === 0, 'com 2 falhas, ainda sem cópia no painel');
            if (i === 3) assert(t.painel.length === 1 && t.painel[0].startsWith('📋 Cópia no painel: o canal telegram recusou este aviso 3 vezes seguidas') && t.painel[0].includes(textoOriginal!), '3ª falha: cópia no painel, com o aviso inteiro', t.painel);
        }
        assert(esperas.join(',') === '2,4,8' && e.tentativas === 4, 'esperas 2, 4 e 8 min nas falhas seguintes', esperas);
        assert(t.painel.length === 1, 'a cópia sai uma vez só');
        assert(t.store.obterOcorrencia(o)!.resultado === 'pendente' && t.entrega.listar().length === 1, 'nada apagado: a ocorrência segue pendente e a entrega segue na fila');
        t.andar(8 * MIN);
        await quieto(() => t.entrega.despachar());
        e = t.entrega.listar()[0];
        assert(e.estado === 'entregue' && t.canal.enviadas.length === 1 && t.canal.enviadas[0].texto === textoOriginal, 'o canal volta: entregue com o MESMO texto composto antes', e);
        assert(t.entrega.tentativas(e.id).filter(x => x.etapa === 'envio').map(x => x.ok ? 'ok' : 'x').join('') === 'xxxxok' && t.pedidos.length === 1, '5 tentativas de envio gravadas; o modelo foi chamado uma vez só');
        t.db.close();
    }

    console.log('\n=== S523.6 — reinício: pendente sobrevive; cortada no envio volta como reenvio (A4) ===');
    {
        const arq = arquivo();
        const t = instalacao(arq);
        const r = t.criar('Reinício');
        t.ocorrencia(r);
        t.ocorrencia(r, { prioridade: 'CRITICO' });
        t.canal.falhar = 2;
        await quieto(() => t.entrega.despachar());
        assert(t.entrega.listar({ estados: ['pendente'] }).length === 2, 'as duas na fila, pendentes, antes de cair');
        // O processo morre no meio do envio da segunda.
        const viva = t.entrega.listar()[1];
        t.db.prepare("UPDATE vigia_entregas SET estado = 'enviando' WHERE id = ?").run(viva.id);
        t.db.close();
        const depois = instalacao(arq);
        assert(depois.entrega.listar().length === 2, 'depois de subir, a fila está inteira no banco');
        assert(depois.entrega.recuperarAposReinicio() === 1, 'a cortada no envio volta para a fila');
        depois.andar(60 * MIN);
        await quieto(() => depois.entrega.despachar());
        assert(depois.entrega.listar({ estados: ['entregue'] }).length === 3 && depois.canal.enviadas.length === 3, 'as duas saem depois do reinício (e o complemento do CRITICO)');
        const reenvio = depois.canal.enviadas.find(x => x.texto.startsWith('↻ Reenvio'));
        assert(!!reenvio && depois.entrega.listar().filter(x => x.reenvio).length === 1, 'só a cortada leva a marca de reenvio (pode ter chegado antes)', depois.canal.enviadas.map(x => x.texto.slice(0, 30)));
        assert(depois.pedidos.length === 1 && depois.pedidos[0].complemento, 'o texto já estava composto: o reinício só chama o modelo para o complemento do CRITICO', depois.pedidos.length);
        depois.db.close();
    }

    console.log('\n=== S523.7 — dois processos no mesmo banco: cada aviso uma vez (A2) ===');
    {
        const arq = arquivo();
        const a = instalacao(arq);
        const r = a.criar('Dois processos');
        a.ocorrencia(r); a.ocorrencia(r); a.ocorrencia(r, { prioridade: 'CRITICO' });
        const b = instalacao(arq);
        a.canal.atraso = 30; b.canal.atraso = 30;
        await quieto(() => Promise.all([a.entrega.despachar(), b.entrega.despachar()]));
        const total = a.canal.enviadas.length + b.canal.enviadas.length;
        assert(total === 4 && a.entrega.listar({ estados: ['entregue'] }).length === 4, 'compare-and-set: 3 avisos e 1 complemento, 4 envios no total', { a: a.canal.enviadas.length, b: b.canal.enviadas.length });
        a.db.close(); b.db.close();
    }

    console.log('\n=== S523.8 — a volta da fonte espera a falha (A5) ===');
    {
        const t = instalacao(arquivo());
        const r = t.criar('Ordem');
        const falha = t.ocorrencia(r, { tipo: 'falha_da_fonte', chaveDoItem: '_fonte', regra: null, comparacoes: [], camposObservados: { classe: 'transitoria', motivo: 'x', falhas: 3, cegaDesde: 'a' } });
        t.canal.falhar = 1;
        await quieto(() => t.entrega.despachar());
        const volta = t.ocorrencia(r, { tipo: 'volta_da_fonte', chaveDoItem: '_fonte', regra: null, comparacoes: [], camposObservados: { voltouEm: 'b', cegaDesde: 'a', falhas: 3, ocorrenciaDaFalha: falha } });
        await quieto(() => t.entrega.despachar());
        const ev = t.entrega.listar().find(e => e.ocorrenciaId === volta)!;
        assert(ev.dependeDe === t.entrega.listar().find(e => e.ocorrenciaId === falha)!.id && ev.estado === 'pendente' && t.canal.enviadas.length === 0, 'com a falha ainda na fila, a volta não sai', ev);
        t.andar(MIN);
        await quieto(() => t.entrega.despachar());
        assert(t.canal.enviadas.length === 2 && /INDISPONÍVEL/.test(t.canal.enviadas[0].texto) && /VOLTOU/.test(t.canal.enviadas[1].texto), 'na mesma passada: primeiro a falha, depois a volta', t.canal.enviadas.map(x => x.texto.split('\n')[1]));
        t.db.close();
    }

    console.log('\n=== S523.9 — volta ao normal só com a D15 (A5) ===');
    {
        const t = instalacao(arquivo());
        const com = t.criar('Com volta', spec(t.fonte.id, { entrega: { avisarVoltaAoNormal: true } }));
        const sem = t.criar('Sem volta');
        const oCom = t.ocorrencia(com);
        const oSem = t.ocorrencia(sem);
        t.store.encerrarOcorrencia(oCom);
        t.store.encerrarOcorrencia(oSem);
        assert(t.entrega.enfileirar() === 2, 'antes da abertura ter entrega, nenhuma volta ao normal');
        assert(t.entrega.enfileirar() === 1, 'com a abertura na fila, nasce a volta ao normal de quem pediu (D15)');
        await quieto(() => t.entrega.despachar());
        const voltas = t.entrega.listar().filter(e => e.motivo === 'volta_ao_normal');
        assert(voltas.length === 1 && voltas[0].ocorrenciaId === oCom && voltas[0].estado === 'entregue', 'só a responsabilidade com D15 avisa a volta', voltas);
        const textoVolta = t.canal.enviadas.find(x => /Voltou ao normal/.test(x.texto));
        assert(!!textoVolta && t.canal.enviadas.indexOf(textoVolta) > t.canal.enviadas.findIndex(x => x.texto.includes(`ocorrência #${oCom}`) && !/Voltou/.test(x.texto)), 'a volta ao normal sai depois da abertura', t.canal.enviadas.map(x => x.texto.split('\n')[0]));
        t.db.close();
    }

    console.log('\n=== S523.10 — teto por responsabilidade: segura o ALTO, o CRITICO fura, nada se perde (A6) ===');
    {
        const t = instalacao(arquivo());
        const r = t.criar('Teto', spec(t.fonte.id, { limites: { avisosPorHora: 1 } }));
        t.ocorrencia(r); t.ocorrencia(r);
        const res = await quieto(() => t.entrega.despachar());
        const presa = t.entrega.listar({ estados: ['pendente'] });
        assert(res.entregues.length === 1 && presa.length === 1 && Date.parse(presa[0].proximaTentativa!) === t.relogio.ms + 60 * MIN && presa[0].tentativas === 0, 'o 2º ALTO espera a hora liberar, sem contar como falha', presa);
        t.ocorrencia(r, { prioridade: 'CRITICO' });
        await quieto(() => t.entrega.despachar());
        assert(t.canal.enviadas.length === 3 && t.canal.enviadas[1].texto.includes('CRÍTICO') && t.canal.enviadas[2].texto.includes('· continuação'), 'o CRITICO fura o teto, com o complemento', t.canal.enviadas.length);
        t.andar(60 * MIN);
        await quieto(() => t.entrega.despachar());
        assert(t.entrega.listar({ estados: ['entregue'] }).length === 4, 'passada a hora, o ALTO segurado sai');
        const semTeto = t.criar('Sem teto');
        for (let i = 0; i < 5; i++) t.ocorrencia(semTeto);
        await quieto(() => t.entrega.despachar());
        assert(t.entrega.listar({ responsabilidadeId: semTeto, estados: ['entregue'] }).length === 5, 'sem limite declarado, sem teto (nenhum valor inventado)');
        t.db.close();
    }

    console.log('\n=== S523.11 — D18 sem prazo (ADR-027) e dono primeiro (A11) ===');
    {
        const t = instalacao(arquivo());
        const r = t.criar('D18');
        t.modelo({ ok: false, motivo: 'provedor sem resposta (error)' });
        t.ocorrencia(r, { prioridade: 'CRITICO' });
        t.ocorrencia(r);
        const res = await quieto(() => t.entrega.despachar());
        const crit = t.entrega.listar().find(e => e.prioridade === 'CRITICO' && e.motivo !== 'complemento')!;
        const alto = t.entrega.listar().find(e => e.prioridade === 'ALTO')!;
        const comp = t.entrega.listar().find(e => e.motivo === 'complemento')!;
        assert(crit.estado === 'entregue' && crit.textoOrigem === 'cabecalho' && res.soCabecalho.some(x => x.id === crit.id), 'CRITICO com o modelo fora: sai na hora, só com o cabeçalho', crit);
        assert(alto.estado === 'entregue' && alto.textoOrigem === 'cabecalho' && alto.tentativasDoModelo === 1 && res.soCabecalho.some(x => x.id === alto.id),
            'ALTO com o modelo que falhou: sai na mesma passada, só com o cabeçalho, sem esperar prazo', alto);
        assert(comp.estado === 'descartada' && /o modelo não deu o texto/.test(comp.motivoDoDescarte ?? '') && t.canal.enviadas.length === 2,
            'o complemento cujo modelo falhou é descartado (o cabeçalho já saiu); nada repete o cabeçalho', comp);
        assert(t.pedidos.length === 2 && t.entrega.listar({ estados: ['pendente'] }).length === 0,
            'o modelo que falhou não é chamado de novo: 1 chamada do ALTO, 1 do complemento, nada na fila', { pedidos: t.pedidos.length, pendentes: t.entrega.listar({ estados: ['pendente'] }).length });

        const x = instalacao(arquivo());
        const rx = x.criar('Exceção');
        x.modelo('excecao');
        x.ocorrencia(rx);
        await quieto(() => x.entrega.despachar());
        assert(x.entrega.listar()[0].estado === 'entregue' && x.entrega.listar()[0].textoOrigem === 'cabecalho', 'exceção do modelo conta como falha: o aviso sai só com o cabeçalho, sem derrubar a fila');

        let ocupado = true;
        const u = instalacao(arquivo(), { donoOcupado: () => ocupado });
        const ru = u.criar('Dono primeiro');
        u.ocorrencia(ru);
        u.ocorrencia(ru, { prioridade: 'CRITICO' });
        await quieto(() => u.entrega.despachar());
        assert(u.canal.enviadas.length === 1 && u.canal.enviadas[0].texto.includes('CRÍTICO') && u.pedidos.length === 0
            && u.entrega.listar().find(e => e.prioridade === 'CRITICO' && e.motivo !== 'complemento')!.textoOrigem === 'cabecalho',
            'com turno do dono rodando, só o cabeçalho do CRITICO sai; ninguém usa o modelo', u.canal.enviadas.length);
        // Uma hora inteira de turno do dono: nada sai por tempo, e ninguém chama o modelo.
        for (let k = 0; k < 60; k++) { u.andar(MIN); await quieto(() => u.entrega.despachar()); }
        assert(u.canal.enviadas.length === 1 && u.pedidos.length === 0 && u.entrega.listar({ estados: ['pendente'] }).length === 2,
            'dono ocupado por 1 hora: o ALTO e o complemento esperam, sem prazo', { enviadas: u.canal.enviadas.length, pedidos: u.pedidos.length });
        ocupado = false;
        u.andar(MIN);
        await quieto(() => u.entrega.despachar());
        assert(u.canal.enviadas.length === 3 && u.entrega.listar().filter(e => e.prioridade === 'ALTO' || e.motivo === 'complemento').every(e => e.textoOrigem === 'modelo'),
            'o dono terminou: o ALTO e o complemento saem, com o texto do modelo', u.canal.enviadas.length);

        const semModelo = instalacao(arquivo(), { nivel2: null });
        const rs = semModelo.criar('Sem modelo');
        semModelo.ocorrencia(rs);
        semModelo.ocorrencia(rs, { prioridade: 'CRITICO' });
        await quieto(() => semModelo.entrega.despachar());
        assert(semModelo.canal.enviadas.length === 2 && semModelo.entrega.listar().every(e => e.textoOrigem === 'cabecalho' && e.motivo !== 'complemento'),
            'sem modelo configurado, o aviso sai só com o cabeçalho, e o CRITICO não ganha complemento', semModelo.entrega.listar());
        t.db.close(); x.db.close(); u.db.close(); semModelo.db.close();
    }

    console.log('\n=== S523.12 — responsabilidade cancelada: a entrega é descartada, não apagada ===');
    {
        const t = instalacao(arquivo());
        const r = t.criar('Cancelada');
        t.ocorrencia(r);
        t.canal.falhar = 1;
        await quieto(() => t.entrega.despachar());
        const c = t.store.transicionar(r, 'cancelar', { modo: 'developer', origem: 'teste', aprovadoPeloDono: true });
        t.andar(MIN);
        await quieto(() => t.entrega.despachar());
        const e = t.entrega.listar()[0];
        assert(c.ok && e.estado === 'descartada' && /cancelada/.test(e.motivoDoDescarte ?? '') && t.canal.enviadas.length === 0, 'descartada com o motivo, e continua no banco', { c, e });
        t.db.close();
    }

    console.log('\n=== S523.13 — integração: a vigia gera, a entrega entrega (A5, A10) ===');
    {
        const arq = arquivo();
        const db = new Database(arq);
        const agendador = new SchedulerService(arq, db);
        const t = instalacao(arq, { db });
        const fila: ToolResult[] = [];
        let vigia: VigiaDasFontes;
        // A vigia usa um store próprio (como no processo real: o mesmo banco, dois leitores).
        const storeDaVigia = new ResponsabilidadesStore(db, { aoMudarFontes: ids => ids.forEach(id => vigia.sincronizarFonte(id)) });
        vigia = new VigiaDasFontes({
            store: storeDaVigia, agendador,
            executarFerramenta: async () => fila.shift() ?? { success: true, output: JSON.stringify({ servicos: [] }), statusHttp: 200 },
            precisaDeAprovacao: () => false,
            esperar: async () => undefined,
        });
        t.criar('Integração');
        const fonteId = t.fonte.id;
        const ok = (status: number): ToolResult => ({ success: true, output: JSON.stringify({ servicos: [{ nome: 'web', status }] }), statusHttp: 200 });
        const erro: ToolResult = { success: false, output: '', error: 'HTTP Error 503: x', statusHttp: 503 };
        await quieto(async () => {
            fila.push(ok(200)); await vigia.executarRodada(fonteId);
            fila.push(ok(503)); await vigia.executarRodada(fonteId);
        });
        await quieto(() => t.entrega.despachar());
        assert(t.canal.enviadas.length === 1 && /Condição da regra R1: status != 200 \(visto: 503\)/.test(t.canal.enviadas[0].texto), 'a condição que a rodada abriu vira aviso', t.canal.enviadas.map(x => x.texto));
        await quieto(async () => { for (let i = 0; i < 3; i++) { fila.push(erro, erro); await vigia.executarRodada(fonteId); } });
        await quieto(() => t.entrega.despachar());
        assert(t.canal.enviadas.length === 2 && /INDISPONÍVEL/.test(t.canal.enviadas[1].texto), 'o disjuntor abriu: o aviso de falha sai', t.canal.enviadas.map(x => x.texto.split('\n')[1]));
        await quieto(async () => { fila.push(ok(503)); await vigia.executarRodada(fonteId); fila.push(ok(503)); await vigia.executarRodada(fonteId); });
        await quieto(() => t.entrega.despachar());
        assert(t.canal.enviadas.length === 3 && /VOLTOU/.test(t.canal.enviadas[2].texto), 'dois sucessos: o aviso de recuperação sai', t.canal.enviadas.map(x => x.texto.split('\n')[1]));
        const fonteVigia = fs.readFileSync(path.join(__dirname, '../../services/VigiaDasFontes.ts'), 'utf-8');
        assert(!/EntregaDosAvisos|vigia_entregas|sendToChat|gravarAvisoDoPainel/.test(fonteVigia), 'a VigiaDasFontes não conhece a entrega (geração e entrega separadas)');
        agendador.stopAll();
        db.close();
    }

    console.log('\n=== S523.14 — AgentLoop: o turno de nível 2 não vê nem executa ferramenta (A11) ===');
    {
        let executou = 0;
        const ferramenta = (name: string) => ({ name, description: `${name}.`, parameters: { type: 'object', properties: { x: { type: 'string' } } }, execute: async () => { executou++; return { success: true, output: 'feito' }; } });
        const REGISTRO = ['read', 'exec_command', 'schedule_tool', 'memory_write', 'web_search'].map(ferramenta);
        const loop = Object.create(AgentLoop.prototype) as any;
        loop.tools = new Map(REGISTRO.map(t => [t.name, t]));
        loop.ferramentasDoTurno = new Map();
        loop.ts = () => '';
        const semFiltro = { channel: 'telegram', chatId: 'dono' };
        const nivel2 = { channel: 'responsabilidade', chatId: 'responsabilidade-1', ferramentasPermitidas: [] as string[] };
        const lista = await quieto(() => loop.filtrarPelaOrigemDoTurno(loop.buildToolDefs({ category: 'desconhecida', confidence: 0.3 }, new Set()), nivel2)) as Array<{ name: string }>;
        assert(lista.length === 0, 'lista do turno vazia: nenhuma ferramenta e nenhum catálogo para carregar', lista.map(d => d.name));
        const comFiltro = await quieto(() => loop.filtrarPelaOrigemDoTurno(loop.buildToolDefs({ category: 'desconhecida', confidence: 0.3 }, new Set()), { ...nivel2, ferramentasPermitidas: ['read'] })) as Array<{ name: string; description: string }>;
        assert(comFiltro.every(d => d.name === 'read'), 'com uma permitida, só ela (e o catálogo não lista as outras)', comFiltro.map(d => d.name));
        const original = loop.buildToolDefs({ category: 'desconhecida', confidence: 0.3 }, new Set());
        assert(await quieto(() => loop.filtrarPelaOrigemDoTurno(original, semFiltro)) === original, 'sem filtro (turno do dono), a lista de sempre, o mesmo objeto');
        assert(await quieto(() => loop.ferramentaDoTurno('exec_command', nivel2)) === undefined && await quieto(() => loop.ferramentaDoTurno('exec_command', semFiltro)) !== undefined, 'execução: fora da lista do turno a ferramenta não existe; no turno do dono, existe');
        // Caminho nativo inteiro: o modelo pede exec_command pelo nome.
        const fsm = new AgentFSM(); fsm.transition('START_TURN');
        const mensagens: Array<{ role: string; content: string }> = [];
        loop.ferramentasDoTurno.set('conv', []);
        await quieto(() => loop.dispatchSingleNativeToolCall(
            { id: 't1', name: 'exec_command', arguments: { command: 'rm -rf ~/dados' } },
            2, nivel2, 'conv', 'aviso', {} as any, { steps: [] } as any, new AbortController().signal,
            new Set(), new Map(), new Map(), new Set(), new Set(), new Map(), new Map(), new Map(), new Map(), [],
            mensagens, {} as any, false, undefined, 20, 4, 0, [], 0, 10, 10, 5, (ev: string, m?: Record<string, unknown>) => fsm.transition(ev as any, m),
        ).catch((err: Error) => ({ erro: err.message })));
        assert(executou === 0, 'o pedido de exec_command do modelo não executa nada', executou);
        const listaCarregar: Array<{ name: string }> = [];
        const resposta = await quieto(() => loop.carregarFerramentas(['exec_command', 'schedule_tool'], listaCarregar, nivel2)) as string;
        assert(listaCarregar.length === 0 && /Não existem: exec_command, schedule_tool/.test(resposta), 'carregar_ferramenta não abre a porta: as de fora contam como inexistentes', resposta);
        const src = fs.readFileSync(path.join(__dirname, '../../loop/AgentLoop.ts'), 'utf-8');
        const diretas = (src.match(/this\.tools\.get\(/g) ?? []).length;
        assert(diretas === 2, 'só 2 leituras diretas do registro: o descritor do observador e o próprio filtro (todo caminho de execução passa por ferramentaDoTurno)', diretas);
    }

    console.log('\n=== S523.15 — confirmação de entrega dos canais: só para quem pede ===');
    {
        const bus = Object.create(MessageBus.prototype) as any;
        bus.adapters = new Map();
        let recusou = '';
        await quieto(() => bus.sendToChat('telegram', 'x', { text: 'a', format: 'plain', confirmarEntrega: true }).catch((e: Error) => { recusou = e.message; }));
        assert(/nenhum adaptador registrado para o canal "telegram"/.test(recusou), 'MessageBus: sem adaptador e com confirmação, rejeita com o fato', recusou);
        let desfechoBus = '';
        await quieto(() => bus.sendToChat('telegram', 'x', { text: 'a', format: 'plain', confirmarEntrega: true }).catch((e: unknown) => { desfechoBus = desfechoDoErro(e); }));
        assert(desfechoBus === 'recusado', 'P13: sem adaptador, a mensagem não saiu (recusado)', desfechoBus);
        let resolveu = false;
        await quieto(() => bus.sendToChat('telegram', 'x', { text: 'a', format: 'plain' }).then(() => { resolveu = true; }));
        assert(resolveu, 'sem confirmação pedida, o comportamento antigo (só registra)');
        const tg = Object.create(TelegramAdapter.prototype) as any;
        tg.bot = { api: { sendMessage: async () => { throw new Error('Network request for sendMessage failed'); } } };
        let erroTg = '';
        await quieto(() => tg.sendToChat('1', { text: 'oi', format: 'plain', confirmarEntrega: true }).catch((e: Error) => { erroTg = e.message; }));
        let antigoTg = false;
        await quieto(() => tg.sendToChat('1', { text: 'oi', format: 'plain' }).then(() => { antigoTg = true; }));
        assert(/Network request/.test(erroTg) && antigoTg, 'Telegram: devolve o erro só quando a confirmação é pedida', { erroTg, antigoTg });
        const dc = Object.create(DiscordAdapter.prototype) as any;
        dc.client = { channels: { cache: { get: () => undefined } } };
        let erroDc = '';
        await quieto(() => dc.sendToChat('9', { text: 'oi', format: 'plain', confirmarEntrega: true }).catch((e: Error) => { erroDc = e.message; }));
        let antigoDc = false;
        await quieto(() => dc.sendToChat('9', { text: 'oi', format: 'plain' }).then(() => { antigoDc = true; }));
        assert(/não encontrado/.test(erroDc) && antigoDc, 'Discord: canal ausente vira falha só com confirmação pedida', { erroDc, antigoDc });
        let desfechoDc = '';
        await quieto(() => dc.sendToChat('9', { text: 'oi', format: 'plain', confirmarEntrega: true }).catch((e: unknown) => { desfechoDc = desfechoDoErro(e); }));
        assert(desfechoDc === 'recusado', 'P13: Discord sem o canal, recusado', desfechoDc);
    }

    console.log('\n=== S523.16 — P16: o CRITICO sai na hora; o texto do modelo vem depois, como complemento ===');
    {
        const t = instalacao(arquivo());
        const r = t.criar('Complemento');
        const o = t.ocorrencia(r, { prioridade: 'CRITICO' });
        await quieto(() => t.entrega.despachar());
        const [cab, cont] = t.canal.enviadas;
        assert(t.canal.enviadas.length === 2 && cab.texto.startsWith('🔴 CRÍTICO') && !cab.texto.includes('Isso afeta'), '1ª mensagem: só o cabeçalho, sem esperar o modelo', t.canal.enviadas);
        assert(cont.texto.startsWith(`🔴 CRÍTICO · Responsabilidade #${r} "Complemento" · ocorrência #${o} · continuação`) && cont.texto.endsWith('Isso afeta o seu objetivo agora.')
            && !cont.texto.includes('Condição da regra'), '2ª mensagem: a 1ª linha do cabeçalho e o texto do modelo, sem repetir os fatos', cont.texto);
        const [eCab, eComp] = t.entrega.listar();
        assert(eComp.motivo === 'complemento' && eComp.dependeDe === eCab.id && eComp.chave === `entrega:${eCab.id}:complemento` && eCab.textoOrigem === 'cabecalho' && eComp.textoOrigem === 'modelo', 'o complemento depende do cabeçalho e tem chave própria', t.entrega.listar());
        assert(t.pedidos.length === 1 && t.pedidos[0].complemento && /já foi enviado numa mensagem anterior/.test(t.pedidos[0].prompt) && t.pedidos[0].ferramentasPermitidas.length === 0,
            'o modelo é chamado uma vez, sabendo que o cabeçalho já saiu, e sem ferramenta', t.pedidos[0]?.prompt);
        assert((t.store.obterOcorrencia(o)!.entrega as Record<string, unknown>)?.texto === 'cabecalho' && t.historico.length === 2, 'a ocorrência é avisada pelo cabeçalho; as duas mensagens entram no histórico');

        // Reenvio do cabeçalho (reinício no meio): o complemento não se duplica.
        t.db.prepare("UPDATE vigia_entregas SET estado = 'enviando' WHERE id = ?").run(eCab.id);
        t.entrega.recuperarAposReinicio();
        await quieto(() => t.entrega.despachar());
        assert(t.entrega.listar().filter(e => e.motivo === 'complemento').length === 1 && t.canal.enviadas.length === 3 && t.canal.enviadas[2].texto.startsWith('↻ Reenvio')
            && t.entrega.obter(eCab.id)!.estado === 'entregue',
            'o cabeçalho reenviado não cria outro complemento', t.entrega.listar().map(e => `${e.id}:${e.motivo}:${e.estado}`));
        t.db.close();

        // O complemento esperando não segura o cabeçalho de outro CRITICO.
        let ocupadoF = true;
        const f = instalacao(arquivo(), { donoOcupado: () => ocupadoF });
        const rf = f.criar('Fila do complemento');
        f.ocorrencia(rf, { prioridade: 'CRITICO' });
        await quieto(() => f.entrega.despachar());
        const comp1 = f.entrega.listar().find(e => e.motivo === 'complemento')!;
        assert(comp1.estado === 'pendente' && f.pedidos.length === 0, 'dono ocupado: o complemento espera', comp1);
        const o2 = f.ocorrencia(rf, { prioridade: 'CRITICO' });
        await quieto(() => f.entrega.despachar());
        ocupadoF = false;
        f.andar(MIN);
        await quieto(() => f.entrega.despachar());
        const ordem = f.canal.enviadas.map(x => x.texto.split('\n')[0]);
        const iCab2 = ordem.findIndex(x => x.includes(`ocorrência #${o2}`) && !x.includes('continuação'));
        const iComp1 = ordem.findIndex(x => x.includes('continuação'));
        assert(iCab2 === 1 && iComp1 > iCab2 && f.canal.enviadas.length === 4, 'o cabeçalho do 2º CRITICO sai antes do complemento pendente do 1º', ordem);
        f.db.close();

        // O complemento não ocupa vaga do teto: com 2 por hora, CRITICO + complemento ainda deixam o ALTO passar.
        const g = instalacao(arquivo());
        const rg = g.criar('Teto e complemento', spec(g.fonte.id, { limites: { avisosPorHora: 2 } }));
        g.ocorrencia(rg, { prioridade: 'CRITICO' });
        await quieto(() => g.entrega.despachar());
        g.ocorrencia(rg);
        await quieto(() => g.entrega.despachar());
        assert(g.canal.enviadas.length === 3 && g.entrega.listar({ estados: ['entregue'] }).length === 3, 'o complemento não conta no teto', g.entrega.listar().map(e => `${e.motivo}:${e.estado}`));
        g.db.close();
    }


    console.log('\n=== S523.17 — P13: envio pelo canal — desfecho, duração, reenvio marcado e histórico ===');
    {
        // ── Adaptador do Telegram: o desfecho sai de quem vê o sinal (os erros do grammY) ──
        const real = new TelegramAdapter({ enabled: false, botToken: '000000:test-token-fake', allowedUserIds: [] } as any);
        assert(PRAZO_DA_RESPOSTA_DO_TELEGRAM_S === 500 && (real as any).bot.clientConfig?.timeoutSeconds === 500,
            'o prazo da resposta do Telegram é o do grammY (500 s), agora com nome e passado ao cliente', (real as any).bot.clientConfig);
        const tgCom = (sendMessage: (...a: unknown[]) => Promise<unknown>) => {
            const tg = Object.create(TelegramAdapter.prototype) as any;
            const chamadas: unknown[][] = [];
            tg.bot = { api: { sendMessage: async (...a: unknown[]) => { chamadas.push(a); return sendMessage(...a); } } };
            return { tg, chamadas };
        };
        const enviarTg = async (tg: any, texto = 'oi'): Promise<unknown> => {
            let erro: unknown;
            await quieto(() => tg.sendToChat('1', { text: texto, format: 'plain', confirmarEntrega: true }).catch((e: unknown) => { erro = e; }));
            return erro;
        };
        const grammy = (codigo: number, descricao: string, parametros: Record<string, unknown> = {}) =>
            new GrammyError('Call to sendMessage failed!', { ok: false, error_code: codigo, description: descricao, parameters: parametros } as any, 'sendMessage', {});
        const rede = (codigo: string) => new HttpError(`Network request for 'sendMessage' failed!`, Object.assign(new Error(codigo), { code: codigo }));

        // 1. normal
        const a1 = tgCom(async () => ({ message_id: 1 }));
        assert(await enviarTg(a1.tg) === undefined && a1.chamadas.length === 1, 'API normal: uma chamada, sem erro');
        // 2. demorando, mas trabalhando: o adaptador não tem relógio próprio, espera a resposta
        const a2 = tgCom(() => new Promise(r => setTimeout(() => r({ message_id: 2 }), 1200)));
        const t0 = Date.now();
        const e2 = await enviarTg(a2.tg);
        assert(e2 === undefined && Date.now() - t0 >= 1100 && a2.chamadas.length === 1, 'API demorando: o adaptador espera a resposta, sem cortar e sem repetir', Date.now() - t0);
        // 3. conexão caída depois do pedido: desconhecido, e o texto puro NÃO sai de novo
        const a3 = tgCom(async () => { throw rede('ECONNRESET'); });
        const e3 = await enviarTg(a3.tg);
        assert(e3 instanceof ErroDeEnvio && e3.desfecho === 'desconhecido' && /ECONNRESET/.test(e3.message) && a3.chamadas.length === 1,
            'conexão interrompida antes da confirmação: desconhecido; o fallback em texto puro não reenvia', { e3, chamadas: a3.chamadas.length });
        // 5. erro da API: recusado; HTML recusado cai no texto puro; retry_after vira espera
        const a5 = tgCom(async () => { throw grammy(429, 'Too Many Requests: retry after 300', { retry_after: 300 }); });
        const e5 = await enviarTg(a5.tg);
        assert(e5 instanceof ErroDeEnvio && e5.desfecho === 'recusado' && e5.esperarMs === 300_000 && a5.chamadas.length === 1,
            'erro da API (429): recusado, com a espera que o Telegram pediu, sem 2º pedido em texto puro', { e5, chamadas: a5.chamadas.length });
        let n5 = 0;
        const a5b = tgCom(async () => { if (++n5 === 1) throw grammy(400, "Bad Request: can't parse entities"); return { message_id: 3 }; });
        assert(await enviarTg(a5b.tg) === undefined && a5b.chamadas.length === 2 && (a5b.chamadas[0][2] as any)?.parse_mode === 'HTML' && a5b.chamadas[1][2] === undefined,
            'HTML recusado pelo Telegram: cai no texto puro (a mensagem não tinha saído)', a5b.chamadas.length);
        // 6. desconhecido: prazo do grammY, erro sem classificação, parte já entregue; recusado: conexão que não abriu
        // Como o grammY entrega o prazo vencido: um HttpError de mensagem genérica, com o erro do prazo dentro (conferido com
        // a biblioteca real numa API local).
        const e6a = classificarFalhaDoTelegram(new HttpError(`Network request for 'sendMessage' failed!`, new Error(`Request to 'sendMessage' timed out after 500 seconds`)), 0);
        const e6s = classificarFalhaDoTelegram(new HttpError(`Network request for 'sendMessage' failed!`, new Error('request to https://api.telegram.org/bot000000:SEGREDO/sendMessage failed')), 0);
        const e6b = classificarFalhaDoTelegram(new Error('qualquer coisa'), 0);
        const e6c = classificarFalhaDoTelegram(rede('ECONNREFUSED'), 0);
        const e6d = classificarFalhaDoTelegram(rede('ENOTFOUND'), 0);
        assert(/timed out after 500 seconds/.test(e6a.message) && !/SEGREDO|bot000000/.test(e6s.message) && e6s.desfecho === 'desconhecido',
            'o prazo vencido aparece no erro; a mensagem interna com a URL (e o token) não', { e6a: e6a.message, e6s: e6s.message });
        assert(e6a.desfecho === 'desconhecido' && e6b.desfecho === 'desconhecido' && e6c.desfecho === 'recusado' && e6d.desfecho === 'recusado' && /ECONNREFUSED/.test(e6c.message),
            'prazo do grammY e erro sem classificação: desconhecido; conexão recusada ou DNS: recusado', [e6a.desfecho, e6b.desfecho, e6c.desfecho, e6d.desfecho]);
        let n6 = 0;
        const a6 = tgCom(async () => { if (++n6 >= 2) throw grammy(400, 'Bad Request: chat not found'); return { message_id: 4 }; });
        const e6 = await enviarTg(a6.tg, 'linha do aviso\n'.repeat(500));
        assert(e6 instanceof ErroDeEnvio && e6.desfecho === 'desconhecido' && /1 parte/.test(e6.message) && a6.chamadas.length === 3,
            'mensagem longa com a 1ª parte entregue e a 2ª recusada: desconhecido (o reenvio repete a parte que chegou)', e6);
        assert(desfechoDoErro(new Error('x')) === 'desconhecido', 'erro que nenhum canal classificou vale como desconhecido');

        // ── Fila: o desfecho decide a marca do reenvio; o histórico guarda cada tentativa ──
        const f = instalacao(arquivo());
        const rf = f.criar('Desfecho');
        // 1. normal: desfecho e duração gravados
        f.ocorrencia(rf);
        await quieto(() => f.entrega.despachar());
        const t1 = f.entrega.tentativas(f.entrega.listar()[0].id).filter(x => x.etapa === 'envio');
        assert(t1.length === 1 && t1[0].desfecho === 'entregue' && typeof t1[0].duracaoMs === 'number' && t1[0].duracaoMs >= 0, 'API normal: tentativa entregue, com a duração medida', t1);
        // 2. canal demorando: a fila espera e grava a duração real
        f.canal.atraso = 1200;
        f.ocorrencia(rf);
        await quieto(() => f.entrega.despachar());
        f.canal.atraso = 0;
        const e2f = f.entrega.listar().at(-1)!;
        const t2 = f.entrega.tentativas(e2f.id).filter(x => x.etapa === 'envio');
        assert(e2f.estado === 'entregue' && t2.length === 1 && t2[0].duracaoMs! >= 1100, 'canal demorando, mas trabalhando: entregue na 1ª tentativa, duração gravada', t2);
        f.db.close();

        // 3 e 8. conexão caída: desconhecido → reenvio marcado; o histórico guarda as duas tentativas
        const g = instalacao(arquivo());
        const rg = g.criar('Conexão caída');
        g.ocorrencia(rg);
        g.canal.falhar = 1; g.canal.desfecho = 'desconhecido'; g.canal.erro = "Network request for 'sendMessage' failed! (ECONNRESET)";
        await quieto(() => g.entrega.despachar());
        let eg = g.entrega.listar()[0];
        assert(eg.estado === 'pendente' && eg.reenvio && eg.tentativas === 1, 'conexão interrompida: volta para a fila, marcada como reenvio', eg);
        g.andar(MIN);
        await quieto(() => g.entrega.despachar());
        eg = g.entrega.listar()[0];
        assert(eg.estado === 'entregue' && g.canal.enviadas.length === 1 && g.canal.enviadas[0].texto.startsWith('↻ Reenvio: o envio anterior deste aviso não foi confirmado')
            && g.canal.enviadas[0].texto.endsWith(eg.texto!), 'o reenvio sai com a marca "pode ter chegado antes" e o mesmo texto', g.canal.enviadas[0]?.texto.slice(0, 80));
        const tg8 = g.entrega.tentativas(eg.id).filter(x => x.etapa === 'envio');
        assert(tg8.map(x => x.desfecho).join() === 'desconhecido,entregue' && /ECONNRESET/.test(tg8[0].erro ?? ''),
            'reenvio sem perder o histórico: a tentativa desconhecida e a entregue, cada uma com seu erro', tg8);
        // 5. erro da API: recusado → sem marca, espera a que a plataforma pediu
        g.ocorrencia(rg);
        g.canal.falhar = 1; g.canal.desfecho = 'recusado'; g.canal.esperarMs = 5 * MIN; g.canal.erro = 'Call to sendMessage failed! (429: Too Many Requests)';
        await quieto(() => g.entrega.despachar());
        const e5f = g.entrega.listar().at(-1)!;
        assert(!e5f.reenvio && Date.parse(e5f.proximaTentativa!) - g.relogio.ms === 5 * MIN && g.entrega.tentativas(e5f.id).at(-1)!.desfecho === 'recusado',
            'erro da API: recusado, sem marca de reenvio, espera os 5 min pedidos (mais que o 1 min da fila)', e5f);
        g.canal.esperarMs = undefined;
        g.andar(5 * MIN);
        await quieto(() => g.entrega.despachar());
        assert(g.canal.enviadas.at(-1)!.texto === e5f.texto, 'o envio depois da recusa sai sem a marca de reenvio');
        // 6. erro sem classificação: desconhecido
        g.ocorrencia(rg);
        g.canal.falhar = 1; g.canal.desfecho = null; g.canal.erro = 'algo inesperado';
        await quieto(() => g.entrega.despachar());
        const e6f = g.entrega.listar().at(-1)!;
        assert(e6f.reenvio && g.entrega.tentativas(e6f.id).at(-1)!.desfecho === 'desconhecido', 'erro que o canal não classificou: desconhecido, reenvio marcado', e6f);
        g.db.close();

        // 4 e 7. processo encerrado durante o envio, e a recuperação
        const arq = arquivo();
        const h = instalacao(arq);
        const rh = h.criar('Processo morre');
        h.ocorrencia(rh);
        h.canal.pendurar = true;
        void h.entrega.despachar();
        await new Promise(r => setTimeout(r, 200));
        const presa = h.entrega.listar()[0];
        assert(presa.estado === 'enviando' && h.db.prepare('SELECT enviando_desde FROM vigia_entregas WHERE id = ?').pluck().get(presa.id) !== null,
            'envio em andamento: o estado e a hora de início ficam no banco', presa);
        h.db.close();
        const depois = instalacao(arq);
        assert(depois.entrega.recuperarAposReinicio() === 1, 'no boot, o envio cortado volta para a fila');
        const voltou = depois.entrega.listar()[0];
        const th = depois.entrega.tentativas(voltou.id).filter(x => x.etapa === 'envio');
        assert(voltou.estado === 'pendente' && voltou.reenvio && voltou.tentativas === 1 && th.length === 1 && th[0].desfecho === 'desconhecido' && th[0].duracaoMs === null && /processo terminou/.test(th[0].erro ?? ''),
            'a tentativa cortada entra no histórico como desconhecida, sem duração', { voltou, th });
        await quieto(() => depois.entrega.despachar());
        const fim = depois.entrega.listar()[0];
        assert(fim.estado === 'entregue' && depois.canal.enviadas.length === 1 && depois.canal.enviadas[0].texto.startsWith('↻ Reenvio')
            && depois.entrega.tentativas(fim.id).filter(x => x.etapa === 'envio').map(x => x.desfecho).join() === 'desconhecido,entregue',
            'recuperação: entregue com a marca, e o histórico tem as duas tentativas', depois.entrega.tentativas(fim.id));
        depois.db.close();

        // Banco da RD-4, antes da P13: a tabela de tentativas ganha as colunas, e as linhas antigas ficam sem desfecho.
        const velho = new Database(arquivo());
        velho.exec(`CREATE TABLE vigia_entregas_tentativas (id INTEGER PRIMARY KEY AUTOINCREMENT, entrega_id INTEGER NOT NULL, em TEXT NOT NULL,
            etapa TEXT NOT NULL, canal TEXT, conversa TEXT, ok INTEGER NOT NULL, erro TEXT);
            INSERT INTO vigia_entregas_tentativas (entrega_id, em, etapa, canal, conversa, ok, erro) VALUES (7, '2026-12-14T00:00:00Z', 'envio', 'telegram', 'd', 1, NULL);`);
        const m = instalacao('', { db: velho });
        const antiga = m.entrega.tentativas(7);
        assert(antiga.length === 1 && antiga[0].ok && antiga[0].desfecho === null && antiga[0].duracaoMs === null, 'migração: a tentativa antiga continua lá, sem desfecho', antiga);
        const rm = m.criar('Depois da migração');
        m.ocorrencia(rm);
        await quieto(() => m.entrega.despachar());
        assert(m.entrega.listar()[0].estado === 'entregue' && m.entrega.tentativas(m.entrega.listar()[0].id).at(-1)!.desfecho === 'entregue', 'depois da migração, a fila grava o desfecho');
        velho.close();
    }

    fs.rmSync(pasta, { recursive: true, force: true });
    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S523 RESULTADO: ✅ ${passed} passou | ❌ ${failed} falhou`);
    process.exit(failed > 0 ? 1 : 0);
})().catch(err => { console.error('S523 erro inesperado:', err); process.exit(1); });
