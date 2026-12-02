/**
 * send_audio — Generate TTS audio and send via Telegram
 * Uses edge-tts (AntonioNeural pt-BR) + ffmpeg for ogg conversion
 *
 * MIGRATED: execSync/execFileSync → execFile (non-blocking)
 * Previous execSync calls blocked the event loop for up to 65s during
 * curl uploads. Now all subprocess calls are async.
 */

import { ToolExecutor, ToolResult } from '../loop/agentLoopTypes';
import { execFile } from 'child_process';
import { mkdirSync, existsSync, unlinkSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import { MessageBus } from '../channels/MessageBus';
import { ChannelType } from '../channels/ChannelAdapter';
import { resolvePython3Runtime, defaultPython3Candidates, probeCommand } from '../utils/crossPlatform';

import { EdgeTTS } from 'node-edge-tts';

/**
 * Resultado da procura pela instalação do Piper (`ADR-008`).
 *
 * Os quatro casos existem porque "o usuário não declarou TTS local", "declarou e o binário não
 * está lá" e "declarou e não foi possível verificar" levam a decisões diferentes — e antes desta
 * Sprint os três colapsavam no mesmo `null`.
 */
type PiperLookup =
    | { kind: 'usable'; piperBin: string; model: string; config: string }
    | { kind: 'nao-declarado' }
    | { kind: 'binario-ausente' }
    | { kind: 'binario-indeterminado'; cause: string };


const log = createLogger('SendAudio');

// Voz padrão para todo áudio em português — mesma escolhida e validada no projeto irmão
// (Thorial/OpenClaw, ver docs/Auditorias/2026-07-26/LIMITACAO_EDGE_TTS_PYTHON_2026-07-26.md).
const DEFAULT_VOICE = 'pt-BR-AntonioNeural';

// Piper (offline, GPL-3.0, invocado só como subprocesso — nunca linkado ao processo do
// NewClaw, mesmo padrão de "agregação" já usado para ffmpeg neste mesmo arquivo) é uma camada
// OPCIONAL, nunca obrigatória: só é usada quando o operador explicitamente baixou os modelos
// (sinal de intenção explícita, não uma suposição — ver "Nunca Adivinhar",
// docs/DIRETRIZ_ARQUITETURA_2026-07-13.md). Ausência dos arquivos = comportamento inalterado
// (node-edge-tts continua o padrão zero-configuração). Ver
// docs/Auditorias/2026-07-26/LIMITACAO_EDGE_TTS_PYTHON_2026-07-26.md para o histórico completo desta decisão.
const PIPER_MODELS_DIR = process.env.PIPER_MODELS_DIR || path.join(process.cwd(), 'models', 'piper');
const PIPER_MODEL_FILE = 'pt-BR-razo-medium.onnx';

/** Link Markdown `[rótulo](url)`: a fala diz o rótulo. */
const LINK_MARKDOWN = /\[([^\]]+)\]\((?:[^()\s]|\([^()\s]*\))+\)/g;
/**
 * URL solta, com esquema ou começando por `www.`. Parênteses só entram quando fecham dentro da URL (`.../Foo_(bar)`), para
 * não engolir o ")" de uma frase entre parênteses. Pontuação no fim é da frase, não da URL (tratada abaixo).
 */
const URL_SOLTA = /\b(?:https?:\/\/|www\.)(?:[^\s<>"'()\[\]]|\([^\s<>"'()\[\]]*\))+/gi;
const PONTUACAO_FINAL = /[.,;:!?]+$/;
/**
 * ADR-048: emoji e os sinais que só o desenham (seletores de variação, ZWJ, tecla, tom de pele, etiquetas e letras de bandeira).
 * O sintetizador leria o nome ou um ruído. A mesma lista da limpeza do harness de voz (ADR-030), que no Python precisa de uma
 * tabela por não ter propriedades Unicode no `re` (duplicação aceita entre os dois runtimes, como na ADR-044).
 */
const SIMBOLO_DE_EMOJI = String.raw`[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]`;
/** Antes de pontuação, sai junto com o espaço ("feito ✅." → "feito."); no resto vira espaço, sem colar palavras. */
const EMOJI_ANTES_DE_PONTUACAO = new RegExp(String.raw`[ \t]*${SIMBOLO_DE_EMOJI}+(?=[ \t]*[.,;:!?…])`, 'gu');
const EMOJI = new RegExp(`${SIMBOLO_DE_EMOJI}+`, 'gu');

/**
 * Texto escrito → texto para o sintetizador (ADR-044). Só forma, nunca sentido: o mesmo papel da limpeza de marcação do
 * harness de voz (ADR-030). No lugar de uma URL, a fala diz só o domínio (D2); o texto
 * escrito, que chega ao canal, continua com a URL inteira. Uma URL que o `URL` do Node não consegue ler fica como está —
 * não se adivinha o domínio.
 */
export function textoParaFala(escrito: string): string {
    return escrito
        .replace(EMOJI_ANTES_DE_PONTUACAO, '')
        .replace(EMOJI, ' ')
        .replace(LINK_MARKDOWN, '$1')
        .replace(URL_SOLTA, (achado) => {
            const pontuacao = achado.match(PONTUACAO_FINAL)?.[0] ?? '';
            const url = pontuacao ? achado.slice(0, -pontuacao.length) : achado;
            try {
                const host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname;
                return host.replace(/^www\./i, '') + pontuacao;
            } catch {
                return achado;
            }
        })
        // Siglas que o sintetizador soletraria.
        .replace(/\bRIVER\b/g, 'River')
        .replace(/\bBTC\b/g, 'Bitcoin')
        .replace(/\bETH\b/g, 'Ethereum')
        .replace(/\bSOL\b/g, 'Solana')
        .replace(/\bADA\b/g, 'Cardano')
        .replace(/\bXRP\b/g, 'Ripple')
        .replace(/\bDOGE\b/g, 'Dogecoin')
        .replace(/\bUSD\b/g, 'dólares')
        .replace(/\bUSDT\b/g, 'Tether')
        .replace(/\bMCap\b/g, 'Market cap')
        .replace(/%/g, ' por cento')
        .replace(/\$/g, '')
        .replace(/[\*_`#]/g, '');
}

export class SendAudioTool implements ToolExecutor {
    name = 'send_audio';
    // ADR-044: o texto passado aqui também é a mensagem escrita que o usuário lê. Antes a descrição só dizia "converter em
    // áudio", e o modelo soletrava links para a fala ("github.com, barra, ..."), que chegavam assim por escrito.
    description = 'Gera áudio TTS em português e envia ao usuário. Use quando o usuário pedir para ouvir, falar, narrar ou gerar áudio. O texto que você passar também aparece ESCRITO na conversa, exatamente igual: escreva para leitura, com links completos (https://...) e números como se escrevem, nunca soletrados. A fala é gerada a partir desse texto (no lugar de um link, o áudio diz só o domínio). NÃO chame esta ferramenta mais de uma vez por pedido.';
    parameters = {
        type: 'object',
        properties: {
            text: { type: 'string', description: 'Texto da resposta, escrito para leitura (links completos). Aparece igual na conversa; o áudio é gerado a partir dele.' },
            voice: { type: 'string', description: 'Voz (padrão: pt-BR-AntonioNeural)' }
        },
        required: ['text']
    };

    private chatId: string | null = null;
    private channel: ChannelType = 'telegram';
    private bus: MessageBus;
    /**
     * Último envio bem-sucedido POR CONVERSA (canal + chatId). S492 (19/11/2026): era um número só para a instância, que é
     * única para todas as conversas — um áudio numa conversa fazia o de outra, nos 10 s seguintes, ser pulado sem sair.
     */
    // Code-review de 19/11/2026: o intervalo barra o MESMO texto repetido; outro texto na mesma conversa (2 passos de um
    // objetivo) não é duplicado e sai. Entradas vencidas saem a cada envio (o mapa não cresce sem limite).
    private ultimoEnvioPorConversa = new Map<string, { texto: string; em: number }>();
    private static readonly MIN_INTERVAL_MS = 10000; // 10s debounce
    private static readonly KOKORO_TIMEOUT_MS = 120000; // inferência local em CPU pode ser lenta

    constructor(bus: MessageBus) {
        this.bus = bus;
    }

    setContext(chatId: string, channel?: string): void {
        this.chatId = chatId;
        this.channel = (channel || 'telegram') as ChannelType;
    }

    async execute(args: Record<string, unknown>): Promise<ToolResult> {
        // Debounce: prevent duplicate sends within 10 seconds. lastSendTime só é atualizado
        // APÓS um envio bem-sucedido (ver bus.sendVoice() abaixo) — nunca no início da
        // tentativa. Setar aqui incondicionalmente fazia uma falha real (ex.: edge-tts ausente)
        // ser mascarada por um "sucesso" falso na tentativa seguinte dentro da janela de 10s,
        // porque o debounce respondia success:true achando que já tinha enviado de verdade.
        // Bug real: goal de áudio marcado completed sem NENHUM áudio jamais gerado (edge-tts
        // ENOENT em todas as tentativas) — usuário nunca recebeu nada.
        // S492 (19/11/2026): destino lido UMA vez, no começo. Antes `this.chatId`/`this.channel` eram lidos depois da geração
        // do áudio (segundos), e o `setContext` de outra conversa nesse meio mandava o áudio para ela.
        const chatId = this.chatId;
        const channel = this.channel;
        const conversa = `${channel}:${chatId ?? ''}`;
        const now = Date.now();
        // ADR-044: o `text` é o texto ESCRITO — é ele que volta no `output` e chega ao canal; a fala é derivada dele abaixo.
        const textoEscrito = typeof args.text === 'string' ? args.text : '';
        const anterior = this.ultimoEnvioPorConversa.get(conversa);
        if (anterior && anterior.texto === textoEscrito && now - anterior.em < SendAudioTool.MIN_INTERVAL_MS) {
            // Princípio das ferramentas de entrega (docs/ARCHITECTURE/FERRAMENTAS_DE_ENTREGA.md):
            // o output devolve o CONTEÚDO entregue, não o recibo da operação. O fato de o envio ter
            // sido pulado por debounce é diagnóstico — pertence ao log, não à resposta do usuário.
            log.info('Debounced — audio already sent recently, skipping.', `textLen=${textoEscrito.length}`);
            return { success: true, output: textoEscrito };
        }
        const voice = (args.voice as string) || DEFAULT_VOICE;
        if (!textoEscrito) return { success: false, output: '', error: 'Texto não fornecido.' };

        const fala = textoParaFala(textoEscrito);

        const audioDir = process.env.AUDIO_DIR || path.join(__dirname, "..", "audio");
        if (!existsSync(audioDir)) mkdirSync(audioDir, { recursive: true });

        const timestamp = Date.now();
        const oggFile = path.join(audioDir, `tts_${timestamp}.ogg`);
        // Extensão real definida pela engine que de fato gerar o áudio (Piper → .wav,
        // node-edge-tts/CLI Python → .mp3) — ver generateAudio().
        let rawAudioFile = '';
        /** `ADR-007` — fatos sobre a entrega, se a cadeia de TTS tiver saído da máquina do usuário. */
        let fatosDaEntrega: string[] = [];

        try {
            log.info(`Generating audio with voice=${voice}...`);
            const ttsStart = Date.now();
            const geracao = await this.generateAudio(fala, voice, audioDir, timestamp);
            rawAudioFile = geracao.file;
            fatosDaEntrega = geracao.fatos;
            log.info(`TTS done in ${Date.now() - ttsStart}ms (${path.basename(rawAudioFile)})`);

            // Convert to OGG with ffmpeg (ASYNC — non-blocking). ffmpeg detecta o formato de
            // entrada pelo conteúdo do arquivo, não pela extensão — funciona igual para
            // .wav (Piper) e .mp3 (node-edge-tts/CLI Python), sem branch adicional aqui.
            log.info(`Converting to OGG...`);
            const ffmpegStart = Date.now();
            await this.runCommand('ffmpeg', [
                '-y',
                '-i', rawAudioFile,
                '-c:a', 'libopus',
                '-b:a', '48k',
                '-ar', '48000',
                '-ac', '1',
                oggFile
            ], 15000);
            log.info(`ffmpeg done in ${Date.now() - ffmpegStart}ms`);

            if (!chatId) {
                log.error('Missing channel context: chatId=' + chatId);
                this.cleanupFiles([rawAudioFile, oggFile]);
                return { success: false, output: '', error: 'Contexto de canal não configurado.' };
            }

            try {
                log.info(`Uploading via MessageBus (channel=${channel})...`);
                const uploadStart = Date.now();
                const fileBuffer = readFileSync(oggFile);
                await this.bus.sendVoice(channel, chatId, fileBuffer, 'voice.ogg');
                log.info(`Upload done in ${Date.now() - uploadStart}ms`);
                const enviadoEm = Date.now();
                for (const [chave, v] of this.ultimoEnvioPorConversa) {
                    if (enviadoEm - v.em >= SendAudioTool.MIN_INTERVAL_MS) this.ultimoEnvioPorConversa.delete(chave);
                }
                this.ultimoEnvioPorConversa.set(conversa, { texto: textoEscrito, em: enviadoEm });
            } catch (uploadError) {
                log.error('Upload error:', errorMessage(uploadError));
                return { success: false, output: '', error: `Upload failed: ${errorMessage(uploadError)}` };
            }

            // Cleanup
            this.cleanupFiles([rawAudioFile, oggFile]);

            // Devolve o texto que foi falado, não a confirmação de envio: quem não puder ouvir o
            // áudio — canal sem reprodução, ambiente barulhento, deficiência auditiva — precisa
            // receber o conteúdo mesmo assim. E o texto já vem no idioma configurado, porque foi
            // o próprio LLM que o produziu (o Core não traduz texto fixo).
            log.info('Audio sent', `textLen=${textoEscrito.length}`);
            // `output` continua sendo só o conteúdo (`FERRAMENTAS_DE_ENTREGA.md` §4, `S201`). O fato
            // viaja ao lado, na terceira categoria — e é ele que faz o turno não encerrar aqui, para
            // que exista um LLM depois capaz de verbalizá-lo no idioma da conversa (`ADR-007`).
            return fatosDaEntrega.length > 0
                ? { success: true, output: textoEscrito, deliveryFacts: fatosDaEntrega }
                : { success: true, output: textoEscrito };
        } catch (error) {
            // Cleanup on error
            this.cleanupFiles([rawAudioFile, oggFile]);
            return { success: false, output: '', error: `Erro ao gerar áudio: ${errorMessage(error)}` };
        }
    }

    /**
     * Gera o arquivo de áudio, em ordem de preferência, e retorna o caminho do arquivo
     * realmente produzido (extensão varia por engine):
     *  -1. Servidor TTS compatível com a API OpenAI (`KOKORO_TTS_URL`, `S311`) — só tentado quando o
     *      operador declarou a URL; se falhar, o usuário é avisado de que o texto saiu da máquina.
     *   0. Piper (subprocesso, offline, 100% local) — só tentado quando o operador já baixou
     *      os modelos (PIPER_MODELS_DIR) explicitamente; presença dos arquivos É o sinal de
     *      intenção, nunca assumido por padrão. Elimina a dependência do serviço da Microsoft
     *      para quem configurou — relevante para escala/uso intenso, não para instalação padrão.
     *   1. node-edge-tts (pacote npm, WebSocket direto ao serviço da Microsoft) — não depende
     *      de runtime Python. Padrão de fábrica (zero configuração) quando Piper não está
     *      instalado.
     *   2. CLI Python `edge-tts` (comportamento histórico) — só tentado se (0) e (1) falharem
     *      de ponta a ponta.
     * Em node-edge-tts/CLI Python, tenta a voz pedida e, se falhar e for diferente de
     * DEFAULT_VOICE, tenta DEFAULT_VOICE antes de escalar para a próxima engine. Piper usa
     * sempre sua própria voz padrão (catálogo de vozes diferente do edge-tts, não há
     * correspondência 1:1 com o parâmetro `voice`).
     *
     * Contexto da escolha: docs/Auditorias/2026-07-26/LIMITACAO_EDGE_TTS_PYTHON_2026-07-26.md — o pacote npm
     * `edge-tts` (nome parecido, projeto diferente) foi avaliado e rejeitado por licença
     * CC BY-NC-SA (não-comercial) e conflito de peer-dependency. `node-edge-tts` é MIT, sem
     * peer-deps, instalação limpa. Piper (`piper-tts`) é GPL-3.0 — invocado só como
     * subprocesso independente (nunca linkado ao processo do NewClaw), mesmo padrão de
     * "agregação" já usado para ffmpeg neste arquivo, não uma vinculação de biblioteca.
     */
    private async generateAudio(text: string, voice: string, audioDir: string, timestamp: number): Promise<{ file: string; fatos: string[] }> {
        // Fatos sobre a entrega (`ADR-007`), acumulados durante a cadeia. Só nascem quando o
        // operador DECLAROU o TTS local (modelos do Piper presentes — "a presença dos arquivos É o
        // sinal de intenção") e ele não pôde ser usado: aí o texto do usuário sai da máquina para um
        // serviço de terceiros, e isso atravessa localidade e custódia
        // (`SOBERANIA_DA_CONFIGURACAO.md` §1.2). Sem Piper declarado não há nada a anunciar — o
        // usuário não escolheu recurso nenhum (§1.1).
        const fatos: string[] = [];

        // Camada 0 — servidor TTS local/da rede do operador, compatível com a API OpenAI
        // (`KOKORO_TTS_URL`). Declarar a URL É a declaração (Soberania §1.1); sem ela, nada muda.
        // Vem antes da sondagem do Piper para que um sucesso aqui não carregue fatos do Piper.
        const kokoroUrl = this.resolveKokoroEndpoint();
        let kokoroFalhou = false;
        if (kokoroUrl) {
            const wavFile = path.join(audioDir, `tts_${timestamp}.wav`);
            try {
                log.info('KOKORO_TTS_URL declarado — usando servidor TTS do operador.');
                await this.generateViaKokoro(text, kokoroUrl, wavFile);
                return { file: wavFile, fatos };
            } catch (kokoroErr) {
                kokoroFalhou = true;
                log.error('Kokoro failed, falling back:', errorMessage(kokoroErr));
            }
        }

        const lookup = this.findPiperInstallation();

        // Declarado, mas não foi possível verificar o binário: o áudio segue pela engine remota —
        // não se recusa uma entrega por causa de uma sondagem que falhou — e o usuário fica sabendo
        // que o texto saiu da máquina. É a mesma cláusula (b) da Soberania que o `catch` abaixo
        // atende quando o Piper existe e falha; só o motivo é outro.
        if (lookup.kind === 'binario-indeterminado') {
            log.warn(`[ENV-PROBE] Sondagem do binário 'piper' indeterminada (${lookup.cause}) — o TTS local está declarado, mas não pôde ser usado nesta chamada.`);
            fatos.push(
                '[FATO DO SISTEMA] O usuário tem o TTS local (Piper) configurado, mas não foi possível '
                + 'verificar se ele estava disponível nesta chamada. O áudio foi sintetizado por um serviço '
                + 'de terceiros na Internet, ou seja, o texto saiu da máquina. Avise isso ao usuário em UMA '
                + 'frase curta, no mesmo idioma da conversa, sem inventar motivos técnicos.'
            );
        }

        const piper = lookup.kind === 'usable' ? lookup : null;
        if (piper) {
            const wavFile = path.join(audioDir, `tts_${timestamp}.wav`);
            try {
                log.info(`Piper detectado (${PIPER_MODELS_DIR}) — usando engine offline.`);
                await this.generateViaPiper(text, piper, wavFile);
                return { file: wavFile, fatos };
            } catch (piperErr) {
                log.error('Piper failed, falling back to node-edge-tts:', errorMessage(piperErr));
                fatos.push(
                    '[FATO DO SISTEMA] O áudio deveria ter sido gerado pelo Piper, que roda na máquina do usuário, '
                    + 'mas ele falhou. O áudio foi sintetizado por um serviço de terceiros na Internet, '
                    + 'ou seja, o texto saiu da máquina. Avise isso ao usuário em UMA frase curta, no mesmo idioma '
                    + 'da conversa, sem inventar motivos técnicos.'
                );
            }
        }

        // Chegou ao serviço de terceiros depois de o servidor declarado falhar. Se um fato de
        // saída-da-máquina já foi registrado (Piper), ele cobre o mesmo ponto — não duplicar.
        if (kokoroFalhou && fatos.length === 0) {
            fatos.push(
                '[FATO DO SISTEMA] O áudio deveria ter sido gerado pelo servidor de voz configurado pelo usuário, '
                + 'mas ele falhou. O áudio foi sintetizado por um serviço de terceiros na Internet, '
                + 'ou seja, o texto saiu da máquina. Avise isso ao usuário em UMA frase curta, no mesmo idioma '
                + 'da conversa, sem inventar motivos técnicos.'
            );
        }

        const mp3File = path.join(audioDir, `tts_${timestamp}.mp3`);
        try {
            await this.generateViaNodeEdgeTts(text, voice, mp3File);
            return { file: mp3File, fatos };
        } catch (npmErr) {
            log.error(`node-edge-tts failed with voice ${voice}:`, errorMessage(npmErr));
            if (voice !== DEFAULT_VOICE) {
                try {
                    log.info('node-edge-tts: falling back to ' + DEFAULT_VOICE + '...');
                    await this.generateViaNodeEdgeTts(text, DEFAULT_VOICE, mp3File);
                    return { file: mp3File, fatos };
                } catch (npmDefaultErr) {
                    log.error('node-edge-tts failed with default voice too:', errorMessage(npmDefaultErr));
                }
            }
        }

        // Fallback: CLI Python (histórico) — só chega aqui se Piper (se detectado) e
        // node-edge-tts falharam de ponta a ponta.
        log.info('Falling back to Python edge-tts CLI...');
        const edgeTtsCmd = await this.resolveEdgeTtsCommand();
        try {
            await this.runCommand(edgeTtsCmd.command, [
                ...edgeTtsCmd.argsPrefix, '--voice', voice, '--rate=-5%', '--text', text, '--write-media', mp3File,
            ], 30000);
            return { file: mp3File, fatos };
        } catch (cliErr) {
            log.error(`Python edge-tts CLI failed with voice ${voice}:`, errorMessage(cliErr));
            if (voice === DEFAULT_VOICE) throw cliErr;
            log.info('Python edge-tts CLI: falling back to ' + DEFAULT_VOICE + '...');
            await this.runCommand(edgeTtsCmd.command, [
                ...edgeTtsCmd.argsPrefix, '--voice', DEFAULT_VOICE, '--rate=-5%', '--text', text, '--write-media', mp3File,
            ], 30000);
            return { file: mp3File, fatos };
        }
    }

    /**
     * Gera áudio via node-edge-tts (biblioteca npm) — sem subprocesso, sem Python.
     *
     * DISABLE_NODE_EDGE_TTS=true: escape hatch só para teste determinístico (mesmo espírito de
     * EDGE_TTS_PATH/PIPER_BIN abaixo) — sem isso, um teste que força falha de TTS via
     * EDGE_TTS_PATH (binário CLI inexistente) não conseguia forçar falha aqui, porque este
     * engine roda antes do fallback CLI e não depende de nenhum binário local, só de rede —
     * um teste rodando com rede real disponível "passava" no engine que deveria estar simulando
     * falha, mascarando o cenário que o teste (S28) existe pra provar. Nunca lido em produção.
     */
    private async generateViaNodeEdgeTts(text: string, voice: string, outputPath: string): Promise<void> {
        if (process.env.DISABLE_NODE_EDGE_TTS === 'true') {
            throw new Error('node-edge-tts desabilitado via DISABLE_NODE_EDGE_TTS (teste)');
        }
        const tts = new EdgeTTS({ voice, lang: 'pt-BR', rate: '-5%' });
        await tts.ttsPromise(text, outputPath);
    }

    /**
     * Endpoint de síntese do servidor TTS declarado pelo operador, ou `null` se não declarou.
     * Lido a cada chamada (não na carga do módulo): o `.env` pode ser carregado depois do import.
     * Aceita a URL-base (`http://host:porta`) com ou sem barra final; o caminho é o da API OpenAI.
     * Nenhum endereço padrão existe — nenhuma instalação envia texto a um host que o operador
     * não escreveu (mesma regra de `WHISPER_API_URL`).
     */
    private resolveKokoroEndpoint(): string | null {
        const base = (process.env.KOKORO_TTS_URL || '').trim().replace(/\/+$/, '');
        return base ? `${base}/v1/audio/speech` : null;
    }

    /**
     * Gera áudio num servidor compatível com `POST /v1/audio/speech` (OpenAI/Kokoro-FastAPI).
     * A voz vem de `KOKORO_TTS_VOICE` — o parâmetro `voice` da tool é um id do edge-tts e não
     * tem correspondência nos catálogos do Kokoro (que variam por idioma). Sem a variável o campo
     * é omitido e o servidor aplica o próprio padrão: nenhuma voz é presumida aqui.
     * Validação só estrutural: HTTP 2xx, Content-Type `audio/*`, corpo não vazio.
     */
    private async generateViaKokoro(text: string, endpoint: string, outputPath: string): Promise<void> {
        const voice = (process.env.KOKORO_TTS_VOICE || '').trim();
        const body: Record<string, unknown> = { model: 'kokoro', input: text, response_format: 'wav' };
        if (voice) body.voice = voice;

        const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(SendAudioTool.KOKORO_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`servidor TTS respondeu HTTP ${res.status}`);
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.startsWith('audio/')) throw new Error(`resposta não é áudio (Content-Type: ${contentType || 'ausente'})`);
        const audio = Buffer.from(await res.arrayBuffer());
        if (audio.length === 0) throw new Error('servidor TTS devolveu corpo vazio');
        writeFileSync(outputPath, audio);
    }

    /**
     * Verifica se o operador já configurou o Piper (offline) — nunca assume, só detecta
     * presença real: modelo + config em PIPER_MODELS_DIR (env var ou `<cwd>/models/piper`) E
     * o binário `piper` alcançável no PATH (via `probeCommand()`, a mesma sondagem usada por
     * CapabilityRegistry/probes de ambiente). Ausência de qualquer um dos três = null,
     * comportamento idêntico ao anterior a esta mudança (node-edge-tts como padrão).
     */
    private findPiperInstallation(): PiperLookup {
        const model = path.join(PIPER_MODELS_DIR, PIPER_MODEL_FILE);
        const config = path.join(PIPER_MODELS_DIR, `${PIPER_MODEL_FILE}.json`);
        // Sem os modelos em disco não há TTS local declarado — nada a proteger, nada a anunciar
        // (`SOBERANIA_DA_CONFIGURACAO.md` §1.1: ausência de configuração não é declaração).
        if (!existsSync(model) || !existsSync(config)) return { kind: 'nao-declarado' };

        // Caminho explícito vence a sondagem: quem apontou o binário à mão já respondeu a pergunta.
        const explicito = process.env.PIPER_BIN;
        if (explicito) return { kind: 'usable', piperBin: explicito, model, config };

        const probe = probeCommand('piper');
        if (probe.kind === 'found') return { kind: 'usable', piperBin: probe.path, model, config };
        if (probe.kind === 'absent') return { kind: 'binario-ausente' };

        // `ADR-008`: uma sondagem que não conseguiu verificar NÃO desfaz a declaração do usuário.
        // Antes desta Sprint, indeterminação e ausência caíam no mesmo `null`: o áudio ia para o
        // serviço remoto e nenhum fato era produzido, porque o `catch` que os produz nem chegava a
        // ser alcançado. Era a porta dos fundos que anulava a garantia da Sprint 028 — medida em
        // 3,3% das sondagens sob CPU saturada, e saturação é o que inferência local provoca.
        return { kind: 'binario-indeterminado', cause: probe.cause };
    }

    /** Gera áudio via Piper (subprocesso — texto entra por stdin, WAV sai por -f). */
    private async generateViaPiper(
        text: string,
        piper: { piperBin: string; model: string; config: string },
        outputWav: string,
    ): Promise<void> {
        await this.runCommandWithStdin(
            piper.piperBin,
            ['-m', piper.model, '-c', piper.config, '-f', outputWav],
            text,
            30000,
        );
        if (!existsSync(outputWav)) {
            throw new Error('Piper não gerou o arquivo de áudio esperado.');
        }
    }

    /**
     * Resolve como invocar edge-tts sem depender de um binário solto no PATH.
     *
     * Bug real (04/07/2026): `pip install edge-tts` reporta sucesso e o pacote fica
     * instalado, mas no Windows o script de console (edge-tts.exe) é gravado em
     * AppData\Roaming\Python\PythonXXX\Scripts — uma pasta que o instalador do
     * Python NÃO adiciona ao PATH por padrão. Resultado: `spawn edge-tts ENOENT`
     * persiste mesmo depois da instalação "bem-sucedida", pois o processo Node
     * nunca tinha essa pasta no seu PATH herdado (nem um restart resolveria, já
     * que o PATH persistido do usuário também não a contém).
     *
     * Correção: mesmo princípio já usado para o probe de pip (CapabilityRegistry)
     * — não confiar em um nome de binário solto no PATH; resolver o runtime
     * Python 3 real (resolvePython3Runtime/defaultPython3Candidates, já
     * aprovados) e invocar o pacote como módulo (`<runtime> -m edge_tts`), que
     * funciona independente de qualquer diretório de Scripts estar no PATH.
     * EDGE_TTS_PATH continua disponível como escape hatch explícito.
     */
    private async resolveEdgeTtsCommand(): Promise<{ command: string; argsPrefix: string[] }> {
        const override = process.env.EDGE_TTS_PATH;
        if (override) return { command: override, argsPrefix: [] };

        const runtime = await resolvePython3Runtime(defaultPython3Candidates());
        if (runtime) return { command: runtime.command, argsPrefix: [...runtime.argsPrefix, '-m', 'edge_tts'] };

        // Nenhum runtime Python 3 resolvido — mantém o comportamento histórico
        // (binário solto no PATH) como último recurso, sem regredir ambientes
        // onde edge-tts já funciona via PATH sem essa resolução.
        return { command: 'edge-tts', argsPrefix: [] };
    }

    /**
     * Run a command asynchronously using execFile (non-blocking).
     * Unlike execSync, this does NOT block the Node.js event loop.
     */
    private runCommand(command: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
        return new Promise((resolve, reject) => {
            execFile(command, args, { timeout: timeoutMs, encoding: 'utf-8', windowsHide: true }, (err, stdout, stderr) => {
                if (err) {
                    reject(err);
                } else {
                    resolve({ stdout, stderr });
                }
            });
        });
    }

    /**
     * Mesmo padrão de runCommand(), mas escreve `stdinText` no stdin do processo antes de
     * fechar — necessário para o Piper, que lê o texto a converter via stdin (mesma
     * convenção do CLI oficial, sem passar texto como argumento de linha de comando).
     * Sem shell (execFile puro) — stdinText nunca é interpretado como comando, só como dado.
     */
    private runCommandWithStdin(command: string, args: string[], stdinText: string, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
        return new Promise((resolve, reject) => {
            const child = execFile(command, args, { timeout: timeoutMs, encoding: 'utf-8', windowsHide: true }, (err, stdout, stderr) => {
                if (err) {
                    reject(err);
                } else {
                    resolve({ stdout, stderr });
                }
            });
            child.stdin?.write(stdinText, 'utf-8');
            child.stdin?.end();
        });
    }

    private cleanupFiles(files: string[]): void {
        for (const file of files) {
            try {
                if (existsSync(file)) unlinkSync(file);
            } catch (err) {
                log.error(`Cleanup failed for ${file}:`, (err as Error).message);
            }
        }
    }
}
