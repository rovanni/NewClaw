/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S513 (ADR-050)
 *
 * Achado real (VPS, 10/12/2026 09:02): a atualização automática do sistema reiniciou o PM2 no meio de um pedido por voz no
 * Telegram ("Consegue listar essas peças..."). A mensagem ficou gravada na conversa, sem resposta, e ninguém avisou; a
 * pessoa só soube 26 minutos depois, ao perguntar "Cadê a resposta?". Decisões da dona: avisar sempre que desligar e
 * voltar, pelo canal em que ela conversa, e retomar sozinho o pedido cortado, avisando.
 *
 *  S513-1  o MessageBus real registra o turno enquanto ele roda e tira do registro ao terminar (com resposta e com erro);
 *  S513-2  um turno cortado sobrevive ao "reinício" (outro ReinicioDoProcesso no mesmo banco) e sai uma vez só;
 *  S513-3  o pedido retomado, sem o `ctx` que morreu com o processo, responde pela conversa (sendToChat) — antes o
 *          TelegramAdapter.send recebia undefined e saía calado;
 *  S513-4  ciclos: desligamento normal fica gravado; parada sem desligamento é dita como tal; primeiro boot não avisa;
 *  S513-5  planos: o dono recebe "voltei", a conversa do pedido recebe "continuando", o agente recebe o fato do reinício,
 *          e um pedido que já era retomada não se repete (proteção contra laço);
 *  S513-6  para onde vai o aviso: a escolha do dono (ADR-049); sem escolha, a conversa dele mais recente; sem medida, o painel.
 *  S513-7  a retomada recebe o que o turno já tinha: o complemento mandado no meio, o arquivo pronto e não entregue, o que
 *          já foi entregue (1ª retomada real, VPS, 10/12/2026 19:18: vídeo pronto perdido, pergunta no lugar da entrega);
 *  S513-8  banco criado antes da revisão ganha a coluna dos fatos sem perder o turno.
 *
 * Execução: npx ts-node src/__tests__/regression/S513_ReinicioAvisaERetomaOTurno.test.ts
 */

import * as os from 'os';
import * as path from 'path';
process.env.WORKSPACE_DIR = process.env.WORKSPACE_DIR || path.join(os.tmpdir(), 'newclaw-s513');

import Database from 'better-sqlite3';
import type { NormalizedMessage, ChannelAdapter, NormalizedResponse } from '../../channels/ChannelAdapter';
import { MessageBus, MENSAGEM_JA_GRAVADA } from '../../channels/MessageBus';
import { ReinicioDoProcesso, RETOMADAS, type TurnoEmAndamento } from '../../core/ReinicioDoProcesso';
import { AvisosDoDono, PAINEL } from '../../services/AvisosDoDono';

let passed = 0;
let failed = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
    if (cond) { console.log(`  ✅ ${msg}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${msg}`, detail ?? ''); failed++; }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (!pred() && Date.now() - start < timeoutMs) await sleep(10);
}

/** Adaptador parecido com o TelegramAdapter: `send` só responde com ctx (sem ele, sai calado); `sendToChat` pelo id. */
function adaptadorTelegramFalso() {
    const porCtx: string[] = [];
    const porConversa: Array<{ conversa: string; texto: string }> = [];
    const adapter = {
        channelType: 'telegram', displayName: 'fake S513', isConnected: true,
        start: async () => {}, stop: async () => {}, healthCheck: async () => ({ ok: true }),
        send: async (r: NormalizedResponse, context: unknown) => {
            const ctx = context as { reply?: (t: string) => Promise<void> } | undefined;
            if (!ctx) return;                       // igual ao TelegramAdapter.send
            await ctx.reply!(r.text);
        },
        sendToChat: async (conversa: string, r: NormalizedResponse) => { porConversa.push({ conversa, texto: r.text }); },
        sendTypingIndicator: async () => {},
    };
    return { adapter: adapter as unknown as ChannelAdapter, porCtx, porConversa };
}

const sessaoFalsa = {
    recordUserMessage: async () => 1,
    buildContext: async () => ({ messages: [] as unknown[] }),
    recordAssistantMessage: async () => 2,
} as unknown as import('../../session/SessionManager').SessionManager;

async function main() {
    console.log('\n=== S513-1 — o turno fica registrado enquanto roda e sai do registro ao terminar ===');
    {
        const db = new Database(':memory:');
        const reinicio = new ReinicioDoProcesso(db as never);
        let liberar: (() => void) | null = null;
        let falhar = false;
        const loop = {
            process: async (_u: string, texto: string) => {
                if (texto === 'demorado') await new Promise<void>((r) => { liberar = r; });
                if (falhar) throw new Error('falha de propósito');
                return `resposta a: ${texto}`;
            },
        } as unknown as import('../../loop/AgentLoop').AgentLoop;
        const { adapter } = adaptadorTelegramFalso();
        const bus = new MessageBus(loop, sessaoFalsa);
        bus.registerAdapter(adapter);
        bus.setRegistroDeTurnos(reinicio);
        const ctx = { reply: async () => {} };

        await bus.processMessage({ messageId: 'a1', channel: 'telegram', userId: 'u1', chatId: 'u1', type: 'text', text: 'demorado', rawContext: ctx, metadata: { modalidade: 'fala', cliente: 'ivox' } });
        await waitFor(() => liberar !== null);
        const durante = reinicio.emAndamento();
        assert(durante.length === 1 && durante[0].texto === 'demorado' && durante[0].conversa === 'u1' && durante[0].canal === 'telegram',
            'durante o turno: registrado com canal, conversa e texto', durante);
        assert(durante[0]?.metadata?.modalidade === 'fala' && !('cliente' in (durante[0]?.metadata ?? {})),
            'o registro guarda a modalidade (resposta falada, ADR-048) e não o `cliente` (ADR-033)', durante[0]?.metadata);
        liberar!();
        await waitFor(() => reinicio.emAndamento().length === 0);
        assert(reinicio.emAndamento().length === 0, 'turno respondido: sai do registro');

        falhar = true;
        await bus.processMessage({ messageId: 'a2', channel: 'telegram', userId: 'u1', chatId: 'u1', type: 'text', text: 'com erro', rawContext: ctx });
        await sleep(100);
        assert(reinicio.emAndamento().length === 0, 'turno que falhou (já avisado pelo caminho de erro): também sai do registro');
        db.close();
    }

    console.log('\n=== S513-2 — o turno cortado sobrevive ao reinício e é consumido uma vez só ===');
    {
        const arquivo = path.join(os.tmpdir(), `newclaw-s513-${process.pid}.db`);
        const db1 = new Database(arquivo);
        const r1 = new ReinicioDoProcesso(db1 as never);
        r1.abrir({ correlationId: 'c1', canal: 'telegram', usuario: 'u1', conversa: 'u1', texto: 'lista as peças', metadata: undefined });
        db1.close();                                      // o processo morre com o turno no meio
        const db2 = new Database(arquivo);
        const r2 = new ReinicioDoProcesso(db2 as never);
        const cortados = r2.consumirInterrompidos();
        assert(cortados.length === 1 && cortados[0].texto === 'lista as peças' && cortados[0].retomadas === 0,
            'no boot seguinte: o turno cortado aparece, com zero retomadas', cortados);
        assert(r2.consumirInterrompidos().length === 0, 'consumido uma vez: um segundo boot não o vê de novo');
        db2.close();
        try { require('fs').unlinkSync(arquivo); } catch { /* temporário */ }
    }

    console.log('\n=== S513-3 — o pedido retomado, sem ctx, responde pela conversa ===');
    {
        const loop = { process: async (_u: string, texto: string) => `resposta a: ${texto}` } as unknown as import('../../loop/AgentLoop').AgentLoop;
        const { adapter, porConversa } = adaptadorTelegramFalso();
        const bus = new MessageBus(loop, sessaoFalsa);
        bus.registerAdapter(adapter);
        const retomada: NormalizedMessage = {
            messageId: 'retomada-c1', channel: 'telegram', userId: 'u1', chatId: 'u1', type: 'text',
            text: '[RETOMADA APÓS REINÍCIO: ...] lista as peças', metadata: { [MENSAGEM_JA_GRAVADA]: true, [RETOMADAS]: 1 },
        };
        await bus.processMessage(retomada);
        await waitFor(() => porConversa.length > 0);
        assert(porConversa.some(p => p.conversa === 'u1' && p.texto === 'resposta a: [RETOMADA APÓS REINÍCIO: ...] lista as peças'),
            'a resposta chega pela conversa u1 (antes: send(undefined) no Telegram, resposta perdida)', porConversa);
    }

    console.log('\n=== S513-4 — ciclos do processo ===');
    {
        const db = new Database(':memory:');
        const r = new ReinicioDoProcesso(db as never);
        const t0 = new Date('2026-12-10T12:00:00Z');
        assert(r.registrarInicio(t0) === undefined, 'primeiro boot da instalação: nenhum ciclo anterior');
        r.registrarDesligamento('SIGINT', new Date('2026-12-10T12:02:24Z'));
        const a1 = r.registrarInicio(new Date('2026-12-10T12:02:31Z'));
        assert(a1?.desligadoEm?.toISOString() === '2026-12-10T12:02:24.000Z' && a1?.motivo === 'SIGINT',
            'desligamento normal: hora e sinal gravados', a1);
        const a2 = r.registrarInicio(new Date('2026-12-10T13:00:00Z'));   // o ciclo anterior não gravou desligamento
        assert(a2 !== undefined && a2.desligadoEm === undefined && a2.iniciadoEm.toISOString() === '2026-12-10T12:02:31.000Z',
            'parada sem desligamento: o ciclo anterior aparece sem hora de desligamento', a2);

        // Achado do /code-review (10/12/2026): o turno que termina enquanto os serviços param não sai do registro — o aviso
        // de desligamento prometeu retomá-lo.
        const db2 = new Database(':memory:');
        const r2 = new ReinicioDoProcesso(db2 as never);
        r2.registrarInicio(t0);
        r2.abrir({ correlationId: 'antes', canal: 'telegram', usuario: 'u', conversa: 'u', texto: 'a', metadata: undefined });
        r2.fechar('antes');
        assert(r2.emAndamento().length === 0, 'antes do desligamento, o turno que termina sai do registro');
        r2.abrir({ correlationId: 'no-meio', canal: 'telegram', usuario: 'u', conversa: 'u', texto: 'b', metadata: undefined });
        r2.registrarDesligamento('SIGINT', t0);
        r2.fechar('no-meio');
        assert(r2.emAndamento().map(t => t.correlationId).join() === 'no-meio',
            'depois do aviso de desligamento, o turno citado fica no registro para ser retomado', r2.emAndamento());
        assert(/não ficou registrado/.test(ReinicioDoProcesso.avisoDeVolta(new Date(), a2!)), 'o aviso diz que o desligamento não ficou registrado');
        assert(/pedido para desligar \(sinal SIGINT\)/.test(ReinicioDoProcesso.avisoDeVolta(new Date(), a1!)), 'o aviso diz o sinal recebido');
        db.close();
    }

    console.log('\n=== S513-5 — planos do desligamento e da volta ===');
    {
        const agora = new Date('2026-12-10T12:30:00Z');
        const dono = { canal: 'telegram', conversa: 'dono' };
        const t = (id: string, conversa: string, retomadas = 0): TurnoEmAndamento => ({
            correlationId: id, canal: 'telegram', usuario: conversa, conversa, texto: `pedido ${id}`,
            metadata: { modalidade: 'fala' }, iniciadoEm: new Date('2026-12-10T12:00:10Z'), retomadas,
        });
        const anterior = { iniciadoEm: new Date('2026-12-10T11:00:00Z'), desligadoEm: new Date('2026-12-10T12:02:24Z'), motivo: 'SIGINT' };

        assert(ReinicioDoProcesso.planoDaVolta(agora, dono, undefined, []).avisos.length === 0, 'primeiro boot sem turnos: nenhum aviso');

        const semTurno = ReinicioDoProcesso.planoDaVolta(agora, dono, anterior, []);
        assert(semTurno.avisos.length === 1 && semTurno.avisos[0].destino.conversa === 'dono' && /^▶️ Voltei/.test(semTurno.avisos[0].texto),
            'reinício sem pedido no meio: o dono recebe "voltei" mesmo assim (avisar sempre)', semTurno.avisos);

        const mesmo = ReinicioDoProcesso.planoDaVolta(agora, dono, anterior, [t('c1', 'dono')]);
        assert(mesmo.avisos.length === 1 && /Voltei/.test(mesmo.avisos[0].texto) && /Já estou continuando/.test(mesmo.avisos[0].texto),
            'pedido na conversa do dono: uma mensagem só, com "voltei" e "continuando"', mesmo.avisos);
        assert(mesmo.retomadas.length === 1 && mesmo.retomadas[0].conversa === 'dono' && mesmo.retomadas[0].metadata[RETOMADAS] === 1
            && mesmo.retomadas[0].metadata.modalidade === 'fala',
            'o pedido volta à fila da mesma conversa, contando a retomada e mantendo a resposta falada', mesmo.retomadas);
        assert(/^\[RETOMADA APÓS REINÍCIO: .*SIGINT.*confira o que existe antes de repetir\.\] pedido c1$/.test(mesmo.retomadas[0]?.texto ?? ''),
            'o agente recebe o fato do reinício e o pedido inteiro', mesmo.retomadas[0]?.texto);

        const outra = ReinicioDoProcesso.planoDaVolta(agora, dono, anterior, [t('c2', 'outra')]);
        assert(outra.avisos.length === 2 && outra.avisos.some(a => a.destino.conversa === 'outra' && /continuando/.test(a.texto) && !/Voltei/.test(a.texto)),
            'pedido de outra conversa: o dono recebe "voltei"; a conversa do pedido, "continuando"', outra.avisos);

        // Achado do teste real (instância isolada, 10/12/2026): o aviso de um pedido do painel saía por sendToChat('web'),
        // que só enfileira na memória. Vai para os avisos do painel; com o dono também no painel, uma mensagem só.
        const web: TurnoEmAndamento = { ...t('c5', 'sessao-x'), canal: 'web' };
        const doPainel = ReinicioDoProcesso.planoDaVolta(agora, { canal: PAINEL, conversa: '' }, anterior, [web]);
        assert(doPainel.avisos.length === 1 && doPainel.avisos[0].destino.canal === PAINEL && /Voltei/.test(doPainel.avisos[0].texto)
            && /continuando/.test(doPainel.avisos[0].texto),
            'pedido feito no painel: o aviso vai para os avisos do painel (junto com o "voltei" do dono no painel)', doPainel.avisos);
        assert(doPainel.retomadas.length === 1 && doPainel.retomadas[0].canal === 'web' && doPainel.retomadas[0].conversa === 'sessao-x',
            'o pedido do painel é retomado na própria conversa web', doPainel.retomadas);

        const laco = ReinicioDoProcesso.planoDaVolta(agora, dono, undefined, [t('c3', 'dono', 1)]);
        assert(laco.retomadas.length === 0 && /Não vou repetir sozinho/.test(laco.avisos[0]?.texto ?? ''),
            'pedido que já era retomada e caiu de novo: só avisa, não repete (sem laço)', laco);

        const deslig = ReinicioDoProcesso.planoDoDesligamento('SIGTERM', agora, dono, [t('c4', 'outra')]);
        assert(deslig.length === 2 && deslig.some(a => a.destino.conversa === 'dono' && /Vou desligar agora/.test(a.texto) && /SIGTERM/.test(a.texto))
            && deslig.some(a => a.destino.conversa === 'outra' && /Retomo quando voltar/.test(a.texto)),
            'desligamento: o dono é avisado e a conversa com pedido no meio sabe que será retomado', deslig);
    }

    console.log('\n=== S513-6 — para onde vai o aviso do sistema ===');
    {
        const db = new Database(':memory:');
        let pref: { canal: string; conversa: string } | null = null;
        let conversas: string[] = ['111'];
        let atividade: Record<string, number | undefined> = {};
        let dono = '';
        let permitidos: string[] = ['111'];
        const avisos = new AvisosDoDono({
            db: db as never,
            perfil: { getAviso: () => pref, setAviso: (p) => { pref = p; } },
            canaisComPush: () => [{ canal: 'telegram', nome: 'Telegram' }],
            conversasDoCanal: () => conversas,
            usuariosPermitidos: () => permitidos,
            donoConfigurado: () => dono,
            ultimaAtividade: (_c, conv) => atividade[conv],
        });
        let d = avisos.destinoDoAvisoDoSistema();
        assert(d.canal === 'telegram' && d.conversa === '111' && !d.motivo, 'sem escolha, uma conversa do dono no Telegram: vai para ela', d);

        pref = { canal: PAINEL, conversa: '' };
        d = avisos.destinoDoAvisoDoSistema();
        assert(d.canal === PAINEL, 'com a escolha do dono (ADR-049): vale a escolha', d);

        pref = null; dono = '111'; conversas = ['111', '222']; permitidos = ['111', '222'];
        d = avisos.destinoDoAvisoDoSistema();
        assert(d.canal === 'telegram' && d.conversa === '111', 'OWNER_USER_ID configurado: só a conversa dele conta', d);

        dono = ''; atividade = { '111': 100, '222': 200 };
        d = avisos.destinoDoAvisoDoSistema();
        assert(d.canal === PAINEL && !!d.motivo, 'dois usuários permitidos, sem dono configurado: nenhum é o dono, vai para o painel', d);

        conversas = []; permitidos = ['111'];
        d = avisos.destinoDoAvisoDoSistema();
        assert(d.canal === PAINEL && /não há conversa dele/.test(d.motivo ?? ''), 'sem conversa do dono: painel, com o motivo', d);

        // O dono conversa por dois canais: vale o que teve atividade mais recente; sem medida das duas, o painel.
        let medida: Record<string, number | undefined> = { telegram: 100, signal: 300 };
        const doisCanais = new AvisosDoDono({
            db: db as never,
            perfil: { getAviso: () => null, setAviso: () => {} },
            canaisComPush: () => [{ canal: 'telegram', nome: 'Telegram' }, { canal: 'signal', nome: 'Signal' }],
            conversasDoCanal: () => ['999'],
            usuariosPermitidos: () => [],
            donoConfigurado: () => '999',
            ultimaAtividade: (canal) => medida[canal],
        });
        d = doisCanais.destinoDoAvisoDoSistema();
        assert(d.canal === 'signal' && d.conversa === '999', 'dono em dois canais: vai para o de atividade mais recente', d);
        medida = { telegram: 100, signal: undefined };
        d = doisCanais.destinoDoAvisoDoSistema();
        assert(d.canal === PAINEL && /sem uma mais recente medida/.test(d.motivo ?? ''), 'dono em dois canais sem medida de um deles: painel, sem palpite', d);
        db.close();
    }

    // Achado da 1ª retomada real (VPS, 10/12/2026 19:18): o vídeo pedido às 18:58 estava pronto, esperando a entrega no fim
    // do objetivo, quando o reinício cortou o turno. A retomada recebeu só o texto do pedido: perdeu o complemento
    // "Transcrição", refez a análise e perguntou o que a voz devia falar, em vez de entregar o vídeo.
    console.log('\n=== S513-7 — a retomada recebe o que o turno já tinha recebido e produzido ===');
    {
        const db = new Database(':memory:');
        const reinicio = new ReinicioDoProcesso(db as never);
        let liberar: (() => void) | null = null;
        let emTurno = false;
        let ctxDoTurno: import('../../loop/agentLoopTypes').ChannelContext | undefined;
        const orq = {
            process: async (_u: string, _texto: string, _uid: string, ctx: import('../../loop/agentLoopTypes').ChannelContext) => {
                emTurno = true;
                ctxDoTurno = ctx;
                await new Promise<void>((r) => { liberar = r; });
                emTurno = false;
                return 'pronto';
            },
            trySupplementActiveGoal: () => (emTurno ? { id: 'g-video' } : null),
            guardarComplementoDoTurnoEmAndamento: () => false,
            consumirComplementosSemGoal: () => [],
            getGoalStore: () => ({ getRecentBySession: () => [], hasSupplements: () => false, consumeSupplements: () => [] }),
        } as unknown as import('../../loop/GoalOrchestrator').GoalOrchestrator;
        const { adapter } = adaptadorTelegramFalso();
        const bus = new MessageBus({} as never, sessaoFalsa);
        bus.registerAdapter(adapter);
        bus.setGoalOrchestrator(orq);
        bus.setRegistroDeTurnos(reinicio);
        const ctx = { reply: async () => {} };

        await bus.processMessage({ messageId: 'v1', channel: 'telegram', userId: 'u7', chatId: 'u7', type: 'text', text: 'faz a transição do vídeo com voz de fundo', rawContext: ctx });
        await waitFor(() => liberar !== null);
        await bus.processMessage({ messageId: 'v2', channel: 'telegram', userId: 'u7', chatId: 'u7', type: 'text', text: 'Transcrição', rawContext: ctx });
        await sleep(50);
        assert(typeof ctxDoTurno?.registroDoTurno?.arquivoPronto === 'function', 'o turno registrado recebe o anotador no ChannelContext', ctxDoTurno);
        ctxDoTurno?.registroDoTurno?.arquivoPronto('video_voz.mp4');
        ctxDoTurno?.registroDoTurno?.arquivoPronto('video_voz.mp4');          // repetido: conta uma vez
        ctxDoTurno?.registroDoTurno?.arquivoPronto('capa.png');
        ctxDoTurno?.registroDoTurno?.arquivoEntregue('capa.png');
        ctxDoTurno?.registroDoTurno?.arquivoEntregue('legenda.srt');
        reinicio.anotarComplemento('telegram', 'outra-pessoa', 'não é deste turno');

        const [cortado] = reinicio.emAndamento();
        assert(JSON.stringify(cortado?.fatos) === JSON.stringify({ complementos: ['Transcrição'], prontos: ['video_voz.mp4', 'capa.png'], entregues: ['capa.png', 'legenda.srt'] }),
            'o registro guarda o complemento desta conversa e os arquivos prontos e entregues, sem repetição', cortado?.fatos);

        const anterior = { iniciadoEm: new Date('2026-12-10T21:00:00Z'), desligadoEm: new Date('2026-12-10T22:18:07Z'), motivo: 'SIGINT' };
        const { retomadas } = ReinicioDoProcesso.planoDaVolta(new Date('2026-12-10T22:18:21Z'), { canal: 'telegram', conversa: 'u7' }, anterior, [cortado]);
        const texto = retomadas[0]?.texto ?? '';
        assert(/\[COMPLEMENTOS: .*«Transcrição»/.test(texto), 'a retomada recebe o complemento mandado durante o turno', texto);
        assert(/\[JÁ PRODUZIDO, AINDA NÃO ENTREGUE: .*video_voz\.mp4\..*entregue em vez de refazer/.test(texto) && !/NÃO ENTREGUE:[^\]]*capa\.png/.test(texto),
            'a retomada sabe do vídeo pronto e não entregue (o que foi entregue depois de pronto não conta como pendente)', texto);
        assert(/\[JÁ ENTREGUE ao usuário antes do reinício: capa\.png, legenda\.srt\. Não entregue de novo\.\]/.test(texto),
            'a retomada sabe o que já foi entregue, para não repetir', texto);
        assert(/^\[RETOMADA APÓS REINÍCIO: .*\] faz a transição do vídeo com voz de fundo$/m.test(texto), 'o pedido original continua inteiro na retomada', texto);

        liberar!();
        await waitFor(() => reinicio.emAndamento().length === 0);
        reinicio.anotarArquivo(cortado.correlationId, 'pronto', 'depois.mp4');
        assert(reinicio.emAndamento().length === 0, 'turno terminado: anotar depois não recria o registro');

        const semFatos = ReinicioDoProcesso.fatoDaRetomada({ ...cortado, fatos: undefined }, 'x', new Date());
        assert(!/COMPLEMENTOS|JÁ PRODUZIDO|JÁ ENTREGUE/.test(semFatos), 'turno sem nada anotado: a retomada fica como antes', semFatos);

        // O GoalExecutionLoop é quem sabe que o arquivo ficou pronto (entrega adiada) ou foi entregue: confere a ligação.
        const fonte = require('fs').readFileSync(path.join(__dirname, '../../loop/GoalExecutionLoop.ts'), 'utf8') as string;
        const adiada = fonte.slice(fonte.indexOf('deferSendDocument: (args)'), fonte.indexOf('isDeferredArtifact: (filePath'));
        assert(/registroDoTurno\?\.arquivoPronto\(fp\)/.test(adiada), 'GoalExecutionLoop: a entrega adiada anota o arquivo pronto');
        const entrega = fonte.slice(fonte.indexOf('const trackArtifact = (fp: string) =>'), fonte.indexOf('const AUDIO_DELIVERED_KEY'));
        assert(/registroDoTurno\?\.arquivoEntregue\(fp\)/.test(entrega), 'GoalExecutionLoop: a entrega registrada anota o arquivo entregue');
        db.close();
    }

    // Banco criado antes desta revisão: a coluna `fatos` entra sem perder o turno que já estava lá.
    console.log('\n=== S513-8 — banco antigo ganha a coluna dos fatos ===');
    {
        const db = new Database(':memory:');
        db.exec(`CREATE TABLE turnos_em_andamento (correlation_id TEXT PRIMARY KEY, canal TEXT NOT NULL, usuario TEXT NOT NULL,
            conversa TEXT NOT NULL, texto TEXT NOT NULL, metadata TEXT, iniciado_em TEXT NOT NULL, retomadas INTEGER NOT NULL DEFAULT 0)`);
        db.prepare(`INSERT INTO turnos_em_andamento (correlation_id, canal, usuario, conversa, texto, iniciado_em) VALUES ('velho', 'telegram', 'u', 'u', 'pedido', ?)`)
            .run(new Date().toISOString());
        const r = new ReinicioDoProcesso(db as never);
        r.anotarArquivo('velho', 'pronto', 'a.mp4');
        const [t] = r.emAndamento();
        assert(t?.texto === 'pedido' && t?.fatos?.prontos[0] === 'a.mp4', 'turno do banco antigo segue lá e recebe anotação', t);
        db.close();
    }

    console.log(`\n${passed} passaram, ${failed} falharam`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
