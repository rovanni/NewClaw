/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S574 (vídeo enviado pelo usuário chega ao agente)
 *
 * Achado em 26/12/2026, ao corrigir a música (S573): o adaptador do Telegram não tinha handler de vídeo, e a mensagem inteira,
 * com a legenda, sumia sem resposta. No WhatsApp e no painel o vídeo chegava, mas nenhum processador estava registrado. E um
 * arquivo acima do que o Telegram deixa um bot baixar (20 MB) era tentado 3 vezes e virava "tente reenviar", que não resolve.
 *
 * O que este teste cobra, com os adaptadores, o MessageBus e os handlers reais (só a rede e o ffmpeg são imitados):
 *   1. Telegram: vídeo com legenda, vídeo redondo e álbum misto chegam ao núcleo e ficam salvos; GIF chega uma vez só.
 *   2. Quem não está na lista de permitidos e vídeo velho demais não entram.
 *   3. A fala do vídeo vai transcrita e rotulada; vídeo sem som diz que o áudio não foi extraído, e o arquivo continua salvo.
 *   4. Arquivo grande demais: o motivo real chega, sem repetir o download, em qualquer tipo de anexo.
 *   5. WhatsApp e Signal: "grande demais" não vira "falha ao baixar". Discord e Signal classificam vídeo como vídeo.
 *   6. Falha de rede continua sendo repetida e relatada.
 *   7. O vídeo recebido não é "achado" como resultado do objetivo e devolvido à pessoa (editado depois, conta).
 *   8. O AgentController registra o processador de vídeo, e o painel deixa escolher vídeo.
 *
 * Execução: npx ts-node src/__tests__/regression/S574_VideoRecebidoFicaSalvo.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import type { AddressInfo } from 'net';
import type { NormalizedMessage } from '../../channels/ChannelAdapter';

process.env.TELEGRAM_ALBUM_WINDOW_MS = '150';
const RAIZ = fs.mkdtempSync(path.join(os.tmpdir(), 'newclaw-s574-'));
const WS = path.join(RAIZ, 'workspace');
process.env.WORKSPACE_DIR = WS;
process.env.WHISPER_API_FALLBACK = '';
process.env.WHISPER_PATH = path.join(RAIZ, 'nao-existe');

// ffmpeg imitado: extrai o "áudio" ou falha, como faz com um vídeo sem trilha de som.
let videoTemSom = true;
const cp = require('child_process') as typeof import('child_process');   // o módulo em si: o do `import *` é uma cópia só de leitura
const execFileReal = cp.execFile;
(cp as any).execFile = (cmd: string, args: string[], opts: unknown, cb: (e: Error | null, out?: string) => void) => {
    if (cmd !== 'ffmpeg') return (execFileReal as any)(cmd, args, opts, cb);
    if (!videoTemSom) return cb(new Error('Output file does not contain any stream'));
    fs.writeFileSync(args[args.length - 1], 'SOM EXTRAIDO');
    cb(null, '');
};

const { GrammyError } = require('grammy') as typeof import('grammy');
const { MessageBus } = require('../../channels/MessageBus') as typeof import('../../channels/MessageBus');
const { TelegramAdapter } = require('../../channels/TelegramAdapter') as typeof import('../../channels/TelegramAdapter');
const { DiscordAdapter } = require('../../channels/DiscordAdapter') as typeof import('../../channels/DiscordAdapter');
const { SignalAdapter } = require('../../channels/SignalAdapter') as typeof import('../../channels/SignalAdapter');
const { WhatsAppAdapter } = require('../../channels/WhatsAppAdapter') as typeof import('../../channels/WhatsAppAdapter');
const { transcribeAttachment, handleMediaFileAttachment, handleDocumentAttachment, handlePhotoAttachment } =
    require('../../core/agentMediaHandlers') as typeof import('../../core/agentMediaHandlers');

const { arquivosRecebidos } = require('../../loop/planning/inferExpectedExtensions') as typeof import('../../loop/planning/inferExpectedExtensions');
const { GoalExecutionLoop } = require('../../loop/GoalExecutionLoop') as typeof import('../../loop/GoalExecutionLoop');

let passed = 0, failed = 0;
function assert(cond: boolean, nome: string, detalhe?: unknown): void {
    if (cond) { console.log(`  OK ${nome}`); passed++; } else { console.error(`  FALHOU: ${nome}`, detalhe ?? ''); failed++; }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Transcritor imitado: guarda o que recebeu e devolve a fala do caso.
let fala = '';
let recebidoPeloTranscritor = '';
let chamadasAoTranscritor = 0;
const whisper = http.createServer((q, r) => {
    const partes: Buffer[] = [];
    q.on('data', (d) => partes.push(d));
    q.on('end', () => { chamadasAoTranscritor++; recebidoPeloTranscritor = Buffer.concat(partes).toString(); r.end(JSON.stringify({ text: fala })); });
});

const VIDEO = Buffer.from('bytes do vídeo original');
const GRANDE = 'arquivo-grande';
const SEM_REDE = 'arquivo-sem-rede';

function montar(comRegistro = true) {
    const nucleo: string[] = [];
    const bus = new MessageBus(
        { process: async (_c: string, texto: string) => { nucleo.push(texto); return { text: 'ok' }; } } as any,
        { recordUserMessage: async () => 1, buildContext: async () => ({ messages: [] }), recordAssistantMessage: async () => 2 } as any,
    );
    if (comRegistro) {
        bus.registerMediaHandler('voice', async (m, a) => transcribeAttachment(m, a, bus, RAIZ));
        for (const tipo of ['audio', 'video']) bus.registerMediaHandler(tipo, async (m, a) => handleMediaFileAttachment(m, a, bus, RAIZ));
        bus.registerMediaHandler('document', async (m, a) => handleDocumentAttachment(m, a, bus));
        bus.registerMediaHandler('photo', async (m, a) => handlePhotoAttachment(m, a, bus, null));
    }

    const tg = new TelegramAdapter({ enabled: false, botToken: '000000:teste', allowedUserIds: ['7'] });
    const pedidos: string[] = [];
    // A Bot API imitada no ponto em que o grammY a chama: getFile real do adaptador, download do arquivo pelo servidor local.
    tg.getBot().api.config.use(async (_prev, metodo, dados: any) => {
        if (metodo !== 'getFile') return { ok: true, result: true } as any;
        pedidos.push(dados.file_id);
        if (dados.file_id === GRANDE) return { ok: false, error_code: 400, description: 'Bad Request: file is too big' } as any;
        if (dados.file_id === SEM_REDE) return { ok: false, error_code: 502, description: 'Bad Gateway' } as any;
        return { ok: true, result: { file_id: dados.file_id, file_unique_id: 'u', file_path: `videos/${dados.file_id}` } } as any;
    });
    (tg as any).send = async () => {};
    (tg as any).sendTypingIndicator = async () => {};
    tg.setBus(bus);
    bus.registerAdapter(tg);
    const bot = tg.getBot();
    (bot as any).botInfo = { id: 1, is_bot: true, first_name: 'b', username: 'b' };
    (tg as any).registerHandlers();
    let n = 0;
    const receber = (corpo: Record<string, unknown>, de = 7, haSegundos = 0) => bot.handleUpdate({
        update_id: ++n,
        message: { message_id: n, date: Math.floor(Date.now() / 1000) - haSegundos, chat: { id: de, type: 'private', first_name: 'Ana' }, from: { id: de, is_bot: false, first_name: 'Ana' }, ...corpo },
    } as any);
    const esperar = async (quantos: number) => { const t = Date.now(); while (nucleo.length < quantos && Date.now() - t < 20000) await sleep(20); await sleep(30); };
    return { receber, esperar, nucleo, pedidos, bus };
}
const limpar = () => fs.rmSync(WS, { recursive: true, force: true });
const noDisco = () => (fs.existsSync(WS) ? fs.readdirSync(WS).sort() : []);

async function main(): Promise<void> {
    await new Promise<void>((r) => whisper.listen(0, '127.0.0.1', r));
    process.env.WHISPER_API_URL = `http://127.0.0.1:${(whisper.address() as AddressInfo).port}`;
    const fetchReal = globalThis.fetch;
    globalThis.fetch = (async (url: any, init?: any) => String(url).startsWith('https://api.telegram.org/file/')
        ? new Response(new Uint8Array(VIDEO)) : fetchReal(url, init)) as typeof fetch;

    console.log('\n=== S574-1 — Telegram: o vídeo chega e fica salvo ===');
    {
        limpar(); fala = '';
        const t = montar();
        await t.receber({ caption: 'Corte os 10 primeiros segundos', video: { file_id: 'v', file_name: 'Praia de manhã.mp4', mime_type: 'video/mp4', duration: 9, width: 640, height: 360 } });
        await t.esperar(1);
        const texto = t.nucleo[0] ?? '';
        assert(texto.startsWith('Corte os 10 primeiros segundos\n[ARQUIVO ANEXADO: Praia de manhã.mp4 (salvo em workspace/Praia_de_manh_.mp4)]'), 'legenda, nome original e caminho chegam', texto);
        assert(noDisco().join() === 'Praia_de_manh_.mp4' && fs.readFileSync(path.join(WS, 'Praia_de_manh_.mp4')).equals(VIDEO), 'os bytes salvos são os enviados', noDisco());

        limpar();
        await t.receber({ video: { file_id: 'v', mime_type: 'video/quicktime', duration: 9 } });
        await t.receber({ video_note: { file_id: 'v', duration: 5, length: 240 } });
        await t.esperar(3);
        assert(noDisco().length === 2 && /^video_\d+\.mov$/.test(noDisco().find((f) => f.endsWith('.mov')) ?? '') && noDisco().some((f) => /^video_\d+\.mp4$/.test(f)),
            'sem nome: a extensão vem do tipo; o vídeo redondo é .mp4', noDisco());

        limpar();
        await t.receber({ animation: { file_id: 'v', duration: 2, width: 1, height: 1 }, document: { file_id: 'v', file_name: 'gato.gif.mp4', mime_type: 'video/mp4' } });
        await t.esperar(4); await sleep(200);
        assert(t.nucleo.length === 4 && noDisco().join() === 'gato.gif.mp4', 'GIF (a Bot API manda animation e document juntos) chega uma vez só', { turnos: t.nucleo.length, disco: noDisco() });

        limpar();
        await t.receber({ media_group_id: 'g', caption: 'as duas da viagem', photo: [{ file_id: 'p', width: 1, height: 1 }] });
        await t.receber({ media_group_id: 'g', video: { file_id: 'v', file_name: 'mar.mp4' } });
        await t.esperar(5); await sleep(300);
        assert(t.nucleo.length === 5 && /^as duas da viagem\n[\s\S]*IMAGEM RECEBIDA[\s\S]*mar\.mp4/.test(t.nucleo[4]), 'álbum de foto e vídeo vira uma mensagem', t.nucleo.slice(4));
    }

    console.log('\n=== S574-2 — portas de entrada iguais às dos outros tipos ===');
    {
        limpar();
        const t = montar();
        await t.receber({ video: { file_id: 'v', file_name: 'a.mp4' } }, 99);
        await t.receber({ video: { file_id: 'v', file_name: 'a.mp4' } }, 7, 16 * 60);
        await sleep(200);
        assert(t.nucleo.length === 0 && t.pedidos.length === 0, 'fora da lista de permitidos ou com mais de 15 min: nada é baixado', { nucleo: t.nucleo, pedidos: t.pedidos });
    }

    console.log('\n=== S574-3 — a fala do vídeo ===');
    {
        limpar(); fala = 'a reunião ficou\npara quinta às dez'; videoTemSom = true;
        const t = montar();
        await t.receber({ caption: 'O que foi combinado?', video: { file_id: 'v', file_name: 'r.mp4' } });
        await t.esperar(1);
        assert(/^\[TRANSCRIÇÃO DO ÁUDIO\]: a reunião ficou para quinta às dez$/m.test(t.nucleo[0] ?? ''), 'transcrita e rotulada, numa linha', t.nucleo[0]);
        assert(recebidoPeloTranscritor.includes('SOM EXTRAIDO') && !recebidoPeloTranscritor.includes('bytes do'), 'o transcritor recebe o som, não o vídeo', recebidoPeloTranscritor);

        limpar(); videoTemSom = false; chamadasAoTranscritor = 0;
        await t.receber({ caption: 'Guarde', video: { file_id: 'v', file_name: 'mudo.mp4' } });
        await t.esperar(2);
        const mudo = t.nucleo[1] ?? '';
        assert(/não deu para extrair o áudio deste vídeo; o arquivo está salvo/.test(mudo) && !/NÃO PROCESSADO/.test(mudo) && noDisco().join() === 'mudo.mp4', 'vídeo sem som: o fato diz isso, e o arquivo está salvo', mudo);
        assert(chamadasAoTranscritor === 0, 'e o vídeo inteiro não é mandado ao transcritor', chamadasAoTranscritor);
        await t.receber({ audio: { file_id: 'v', file_name: 'x.mp3' } });
        await t.esperar(3);
        assert(chamadasAoTranscritor === 1, 'áudio que não converteu ainda vai como veio (comportamento anterior)', chamadasAoTranscritor);
        videoTemSom = true;
    }

    console.log('\n=== S574-4 — arquivo acima do limite do Telegram ===');
    for (const [tipo, corpo] of [['vídeo', { video: { file_id: GRANDE, file_name: 'filme.mp4' } }], ['música', { audio: { file_id: GRANDE, file_name: 'show.mp3' } }],
        ['documento', { document: { file_id: GRANDE, file_name: 'livro.pdf' } }], ['nota de voz', { voice: { file_id: GRANDE, duration: 1 } }]] as const) {
        limpar();
        const t = montar();
        await t.receber({ caption: 'Guarde', ...corpo });
        await t.esperar(1);
        const texto = t.nucleo[0] ?? '';
        assert(texto.startsWith('Guarde\n[ANEXO NÃO PROCESSADO: ') && /até 20 MB.*Reenviar o mesmo arquivo não resolve/.test(texto) && !/Tente reenviar/.test(texto), `${tipo}: a legenda e o motivo real chegam`, texto);
        assert(t.pedidos.length === 1, `${tipo}: a recusa definitiva não é repetida`, t.pedidos.length);
        assert(noDisco().length === 0, `${tipo}: nada é salvo`, noDisco());
    }
    {
        const adaptador = new TelegramAdapter({ enabled: false, botToken: '000000:teste', allowedUserIds: ['7'] });
        adaptador.getBot().api.config.use(async () => ({ ok: false, error_code: 400, description: 'Bad Request: invalid file_id' }) as any);
        const erro = await adaptador.downloadFile('x').catch((e) => e);
        assert(erro instanceof GrammyError, 'outro erro 400 não é confundido com tamanho', erro);
    }

    console.log('\n=== S574-5 — WhatsApp, Signal e Discord ===');
    {
        const capturar = () => { const v: NormalizedMessage[] = []; return { v, bus: { processMessage: async (m: NormalizedMessage) => { v.push(m); } } as any }; };
        const acima = MessageBus.MAX_ATTACHMENT_BYTES + 1;
        const w = capturar();
        const wa = new WhatsAppAdapter({ enabled: false, allowedJids: ['551@s.whatsapp.net'] } as any);
        wa.setBus(w.bus);
        const processar = (wa as any).handleMessage ?? (wa as any).handleIncomingMessage ?? (wa as any).processIncomingMessage;
        await processar.call(wa, { key: { id: 'w', remoteJid: '551@s.whatsapp.net', fromMe: false }, message: { videoMessage: { caption: 'Guarde', mimetype: 'video/mp4', seconds: 3, fileLength: acima } }, messageTimestamp: Math.floor(Date.now() / 1000) });

        const s = capturar();
        const sg = new SignalAdapter({ enabled: false, phoneNumber: '+550000', allowedNumbers: ['+551111'], signalCliConfigDir: RAIZ } as any);
        sg.setBus(s.bus);
        await (sg as any).handleSignalMessage({ envelope: { sourceNumber: '+551111', timestamp: 1, dataMessage: { message: 'Guarde', attachments: [{ id: 'z', contentType: 'video/mp4', filename: 'z.mp4', size: acima }, { id: 'nao-chegou', contentType: 'application/pdf', filename: 'y.pdf', size: 10 }] } } });

        const d = capturar();
        const dc = new DiscordAdapter({ enabled: false, botToken: 'x', allowedUserIds: ['9'], allowedGuildIds: [] });
        dc.setBus(d.bus); (dc as any).registerHandlers();
        (dc as any).client.emit('messageCreate', { id: 'm', content: '', channelId: 'c', channel: { id: 'c' }, author: { id: '9', bot: false, username: 'ana' }, guild: null,
            attachments: new Map([['1', { id: '1', name: 'a.mp4', url: 'http://x/1', contentType: 'video/mp4' }], ['2', { id: '2', name: 'a.zip', url: 'http://x/2', contentType: 'application/zip' }]]) });
        await sleep(50);

        assert(d.v[0]?.attachments?.map((a) => a.type).join() === 'video,document', 'Discord: vídeo é vídeo, o resto continua documento', d.v[0]?.attachments);
        assert(s.v[0]?.attachments?.map((a) => a.type).join() === 'video,document', 'Signal: idem', s.v[0]?.attachments);

        const processarAnexos = async (m: NormalizedMessage | undefined) => { if (m) await (montar().bus as any).processAttachments(m, {}); return m?.text ?? ''; };
        const doWhats = await processarAnexos(w.v[0]);
        assert(/^Guarde\n\[ANEXO NÃO PROCESSADO: .*excede o limite/.test(doWhats) && !/Falha ao baixar|Tente reenviar/.test(doWhats), 'WhatsApp: vídeo acima do teto diz que é grande demais', doWhats);
        const inicio = Date.now();
        const doSignal = await processarAnexos(s.v[0]);
        assert(/z\.mp4 — .*excede o limite/.test(doSignal), 'Signal: idem', doSignal);
        assert(/y\.pdf — .*não chegou pelo canal signal/.test(doSignal) && Date.now() - inicio < 900, 'Signal: conteúdo que não veio é dito assim, sem esperar repetições inúteis', { doSignal, ms: Date.now() - inicio });
    }

    console.log('\n=== S574-6 — falha de rede continua repetida e relatada ===');
    {
        const t = montar();
        await t.receber({ video: { file_id: SEM_REDE, file_name: 'a.mp4' } });
        await t.esperar(1);
        assert(t.pedidos.length === 3 && /a\.mp4 — .*Falha ao baixar o arquivo do canal telegram\. Tente reenviar/.test(t.nucleo[0] ?? ''), '3 tentativas, depois o fato', { pedidos: t.pedidos.length, texto: t.nucleo[0] });
    }

    console.log('\n=== S574-7 — o arquivo recebido não é o resultado ===');
    {
        limpar(); fala = '';
        const t = montar();
        await t.receber({ caption: 'Corte este vídeo', video: { file_id: 'v', file_name: 'mar (1).mp4' } });
        await t.receber({ caption: 'E esta foto', photo: [{ file_id: 'p', width: 1, height: 1 }] });
        await t.esperar(2);
        const pedido = t.nucleo.join('\n');
        const recebidos = arquivosRecebidos(pedido);
        assert(recebidos.size === 2 && noDisco().every((f) => recebidos.has(f)), 'os nomes no disco saem dos fatos da ingestão', { recebidos: [...recebidos], disco: noDisco() });
        const criadoEm = Date.now() + 1;
        const achar = async () => (await (GoalExecutionLoop.prototype as any).checkDeliverables.call({}, ['.mp4', '.jpg'], criadoEm, recebidos) as string[])
            .filter((f) => f.startsWith(WS)).map((f) => path.basename(f)).sort();
        assert((await achar()).length === 0, 'recebido e não alterado: não é resultado', await achar());
        fs.writeFileSync(path.join(WS, 'corte.mp4'), 'novo');
        assert((await achar()).join() === 'corte.mp4', 'o arquivo produzido continua achado', await achar());
        const recebido = noDisco().find((f) => f.startsWith('mar'))!;
        fs.utimesSync(path.join(WS, recebido), new Date(), new Date(criadoEm + 5000));
        assert((await achar()).includes(recebido), 'o recebido, editado no lugar, volta a contar', await achar());
        // O vídeo veio numa mensagem e o pedido na seguinte: o texto do objetivo não cita o arquivo.
        const semNome = async () => (await (GoalExecutionLoop.prototype as any).checkDeliverables.call({}, ['.mp4'], criadoEm, new Set()) as string[]).filter((f) => f.startsWith(WS)).map((f) => path.basename(f));
        fs.utimesSync(path.join(WS, recebido), new Date(), new Date(criadoEm - 5000));
        assert((await semNome()).join() === 'corte.mp4', 'recebido na mensagem anterior: também não é resultado', await semNome());
    }

    console.log('\n=== S574-8 — ligações ===');
    {
        const src = fs.readFileSync(path.join(__dirname, '../../core/AgentController.ts'), 'utf-8');
        assert(/registerMediaHandler\('video', async \(msg, attachment\) =>\s*handleMediaFileAttachment\(/.test(src), "AgentController: 'video' → handleMediaFileAttachment");
        const laco = fs.readFileSync(path.join(__dirname, '../../loop/GoalExecutionLoop.ts'), 'utf-8');
        assert(/checkDeliverables\(expectedExts, goal\.createdAt, arquivosRecebidos\(goal\.userIntent\)\)/.test(laco), 'o laço informa os arquivos recebidos à busca');
        const html = fs.readFileSync(path.join(__dirname, '../../dashboard/public/index.html'), 'utf-8');
        assert(/id="fileInput"[^>]*accept="[^"]*video\/\*/.test(html), 'o painel deixa escolher vídeo');
    }

    globalThis.fetch = fetchReal;
    whisper.closeAllConnections?.();
    whisper.close();
    fs.rmSync(RAIZ, { recursive: true, force: true });
    console.log(`\n=== S574: ${passed} passaram, ${failed} falharam ===`);
    process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
