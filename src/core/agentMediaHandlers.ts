import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import type { NormalizedMessage, ChannelAttachment } from '../channels/ChannelAdapter';
import { MODALIDADE_FALA } from '../channels/ChannelAdapter';
import { MessageBus } from '../channels/MessageBus';
import type { MemoryManager } from '../memory/MemoryManager';
import type { ProviderFactory } from './ProviderFactory';
import fsStatic from 'fs';
import pathStatic from 'path';

const voiceLog = createLogger('VoiceHandler');
const documentLog = createLogger('DocumentHandler');
const visionLog = createLogger('VisionHandler');

// ── Workspace Index ───────────────────────────────────────────────────────────

function countWorkspace(dir: string): { files: number; dirs: number } {
    let files = 0; let dirs = 0;
    try {
        const entries = fsStatic.readdirSync(dir, { withFileTypes: true });
        for (const e of entries) {
            if (e.isDirectory()) { dirs++; const sub = countWorkspace(pathStatic.join(dir, e.name)); files += sub.files; dirs += sub.dirs; }
            else files++;
        }
    } catch { /* ignore unreadable dirs */ }
    return { files, dirs };
}

/**
 * Updates core_workspace with a lightweight summary (no full tree).
 * The model must use list_workspace tool to explore files on demand.
 */
export function refreshWorkspaceIndex(memory: MemoryManager): void {
    const workspaceDir = process.env.WORKSPACE_DIR || './workspace';
    try {
        if (!fsStatic.existsSync(workspaceDir)) return;

        const { files, dirs } = countWorkspace(workspaceDir);
        const content = files === 0
            ? `Workspace: ${workspaceDir} (vazio)\nAtualizado em: ${new Date().toISOString()}\nUse list_workspace para listar arquivos.`
            : `Workspace: ${workspaceDir}\nAtualizado em: ${new Date().toISOString()}\nConteúdo: ${files} arquivo(s) em ${dirs} pasta(s).\nUse a ferramenta list_workspace para navegar pastas e localizar arquivos específicos.`;

        memory.addNode({
            id: 'core_workspace',
            type: 'context',
            name: 'WORKSPACE',
            content,
            confidence: 1.0,
        });
        try { memory.addEdge('core_memory', 'core_workspace', 'contains'); } catch { /* ignore */ }
    } catch (err) {
        documentLog.warn('core_workspace_refresh_failed', String(err));
    }
}

export interface VisionProfile {
    server: string;
    model: string;
    provider?: string;
}

/**
 * Detecta transcrições corrompidas pelo Whisper: palavras repetidas ou padrões
 * de alucinação típicos de áudio de baixo volume/qualidade.
 * Retorna true se a transcrição parece inválida e não deve ser processada.
 */
function isLikelyHallucination(text: string): boolean {
    const words = text.trim().toLowerCase().split(/[\s,.\-!?]+/).filter(Boolean);
    if (words.length < 3) return false;
    const uniqueWords = new Set(words);
    // Mais de 60% das palavras são iguais → texto repetitivo (ex: "tente tente tente")
    if (uniqueWords.size / words.length < 0.4) return true;
    // Padrão clássico de alucinação Whisper em áudio curto: começa com pronome interrogativo
    // seguido de poucas palavras sem sentido de resposta
    if (words.length <= 5 && /^(quando|quanto|que|como|onde|por que|quem)$/.test(words[0])) return true;
    return false;
}

/**
 * Tentativas de download antes de desistir de um anexo. Um único lugar para os três tipos.
 *
 * Três falhas transitórias de rede custaram três imagens no incidente de 04/08/2026: o áudio já
 * tentava três vezes com backoff, foto e documento tentavam uma. A política existia; faltava estar
 * no mesmo lugar para todos (RFC-004, Correção 3; cobertura S198).
 */
const MAX_DOWNLOAD_ATTEMPTS = 3;

/**
 * Executa um download com repetição e espera progressiva. Devolve o buffer, ou `null` quando as
 * tentativas se esgotam — o chamador decide como reportar a falha.
 *
 * Agnóstico de canal e de origem dos bytes: serve tanto para `downloadFile` por fileId (Telegram)
 * quanto para `fetch` de URL (Discord), que antes não tinha repetição nenhuma.
 */
async function downloadWithRetry(
    what: string,
    logger: { warn: (event: string, detail: string) => void; error: (event: string, detail: unknown) => void },
    download: () => Promise<Buffer>,
): Promise<Buffer | null> {
    for (let attempt = 1; attempt <= MAX_DOWNLOAD_ATTEMPTS; attempt++) {
        try {
            return await download();
        } catch (e) {
            logger.warn('download_failed', `${what} attempt=${attempt}/${MAX_DOWNLOAD_ATTEMPTS} error=${errorMessage(e)}`);
            if (attempt === MAX_DOWNLOAD_ATTEMPTS) {
                logger.error('download_exhausted', e);
                return null;
            }
            await new Promise(r => setTimeout(r, 1000 * attempt));
        }
    }
    return null;
}

/** Baixa de uma URL pública (CDN do Discord), tratando status HTTP != 2xx como falha retentável. */
async function fetchBuffer(url: string): Promise<Buffer> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
}

/**
 * Autoridade única de teto de tamanho para anexo inline (issue 032) — o único ponto do Core que
 * decodifica `attachment.data` para QUALQUER canal (hoje: Web; a partir desta Sprint, também
 * WhatsApp/Signal). Antes deste guard, `Buffer.from(attachment.data, 'base64')` rodava sem nenhum
 * limite — um documento grande materializava inteiro em memória antes de qualquer checagem.
 *
 * `Buffer.byteLength(str, 'base64')` calcula o tamanho decodificado por fórmula, sem alocar o
 * buffer inteiro — o teto é aplicado ANTES da alocação real.
 */
function inlineAttachmentTooLarge(base64Data: string): boolean {
    return Buffer.byteLength(base64Data, 'base64') > MessageBus.MAX_ATTACHMENT_BYTES;
}

function attachmentTooLargeMessage(): string {
    const mb = Math.floor(MessageBus.MAX_ATTACHMENT_BYTES / (1024 * 1024));
    return `⚠️ Arquivo excede o limite de ${mb}MB para anexos.`;
}

/**
 * Grava no workspace um arquivo recebido do usuário. Um único lugar para documento, foto e arquivo de áudio.
 *
 * Nunca escreve por cima de outro conteúdo: o nome em disco troca acento e espaço por `_`, e dois arquivos diferentes podem
 * virar o mesmo nome (`Água.mp3` e `Égua.mp3`). O segundo ganha um número; o mesmo conteúdo reenviado reaproveita o arquivo.
 */
async function salvarNoWorkspace(fileName: string, conteudo: Buffer): Promise<{ safeFileName: string; targetPath: string }> {
    const workspaceDir = process.env.WORKSPACE_DIR || pathStatic.join(process.cwd(), 'workspace');
    await fsStatic.promises.mkdir(workspaceDir, { recursive: true });
    const { name, ext } = pathStatic.parse(fileName.replace(/[^a-zA-Z0-9._-]/g, '_'));
    for (let n = 1; ; n++) {
        const safeFileName = n === 1 ? `${name}${ext}` : `${name}_${n}${ext}`;
        const targetPath = pathStatic.join(workspaceDir, safeFileName);
        try {
            await fsStatic.promises.writeFile(targetPath, conteudo, { flag: 'wx' });
            return { safeFileName, targetPath };
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
            const atual = await fsStatic.promises.readFile(targetPath);
            if (atual.equals(conteudo)) return { safeFileName, targetPath };
        }
    }
}

/** Acrescenta uma linha ao texto da mensagem, depois da legenda e dos fatos que já estão lá. */
function acrescentarAoTexto(msg: NormalizedMessage, linha: string): void {
    msg.text = msg.text ? `${msg.text}\n${linha}` : linha;
}

/** O fato que diz ao Core qual arquivo chegou e onde está. Leva o nome original: o de disco perde os acentos. */
function fatoDoArquivo(fileName: string, safeFileName: string): string {
    return `[ARQUIVO ANEXADO: ${fileName.replace(/\s+/g, ' ')} (salvo em workspace/${safeFileName})]`;
}

/**
 * Acrescenta a transcrição ao texto da mensagem sem apagar o que já existe.
 *
 * Antes era `msg.text = transcription`, atribuição direta: a legenda que acompanhava o áudio era
 * perdida, e num canal que aceita vários anexos por mensagem (Discord, Dashboard) o segundo áudio
 * apagava a transcrição do primeiro. RFC-004, Princípio 2 — ingestão não descarta input do usuário.
 *
 * ADR-048 (D3): a transcrição de uma nota de voz (`voice`) é um pedido falado, e quem fala espera ouvir. Isso vira o fato
 * `metadata.modalidade = 'fala'`, que segue o turno até o modelo. Um arquivo de áudio (`audio`: música, gravação
 * encaminhada) é transcrito igual, mas não diz como a pessoa quer a resposta, então não marca nada.
 *
 * Pelo mesmo motivo, a transcrição de um arquivo vai rotulada: a letra da música ou a fala de terceiros é conteúdo do anexo,
 * não o pedido da pessoa. Sai numa linha só, para quem lê os fatos da ingestão saber onde ela termina.
 */
export function appendTranscription(msg: NormalizedMessage, transcription: string, tipoDoAnexo: ChannelAttachment['type']): void {
    const fala = tipoDoAnexo === 'voice';
    acrescentarAoTexto(msg, fala ? transcription : `[TRANSCRIÇÃO DO ÁUDIO]: ${transcription.replace(/\s+/g, ' ')}`);
    if (fala) msg.metadata = { ...msg.metadata, modalidade: MODALIDADE_FALA };
}

/** Os bytes do áudio, venham de onde vierem (inline, URL ou fileId), ou o motivo de não terem chegado. */
async function obterAudio(msg: NormalizedMessage, attachment: ChannelAttachment, messageBus: MessageBus): Promise<Buffer | string> {
    const fileId = attachment.fileId;

    if (attachment.data) {
        // Canais sem download por fileId (ex: web) enviam o conteúdo já em base64.
        if (inlineAttachmentTooLarge(attachment.data)) {
            voiceLog.warn('audio_inline_too_large', `bytes~=${Buffer.byteLength(attachment.data, 'base64')} limit=${MessageBus.MAX_ATTACHMENT_BYTES}`);
            return attachmentTooLargeMessage();
        }
        const audioBuffer = Buffer.from(attachment.data, 'base64');
        voiceLog.info('audio_from_inline_data', `size=${audioBuffer.length} type=${attachment.type}`);
        return audioBuffer;
    } else if (attachment.url) {
        // Discord entrega o áudio via CDN URL — sem fileId/downloadFile por adapter.
        const url = attachment.url;
        const downloaded = await downloadWithRetry('audio_url', voiceLog, () => fetchBuffer(url));
        if (!downloaded) {
            return `⚠️ Falha ao baixar o arquivo de áudio do canal ${msg.channel}. Tente reenviar.`;
        }
        voiceLog.info('audio_from_url', `size=${downloaded.length} type=${attachment.type}`);
        return downloaded;
    } else {
        if (!fileId) {
            voiceLog.error('missing_file_id', 'fileId ausente no attachment');
            return '⚠️ Não foi possível obter o arquivo de áudio (fileId ausente).';
        }

        const downloaded = await downloadWithRetry(
            'audio_file', voiceLog, () => messageBus.downloadFile(msg.channel, fileId),
        );
        if (!downloaded) {
            return `⚠️ Falha ao baixar o arquivo de áudio do canal ${msg.channel}. Tente reenviar.`;
        }
        voiceLog.info('audio_downloaded', `size=${downloaded.length} type=${attachment.type}`);
        return downloaded;
    }
}

type Transcricao = { texto: string } | { falhou: 'sem_fala' | 'indisponivel' };

async function transcrever(audioBuffer: Buffer, tmpDir: string): Promise<Transcricao> {
    // Convert OGG/OGA (Telegram Opus) to WAV 16kHz mono — whisper.cpp requires WAV
    const fs = await import('fs/promises');
    const pathMod = await import('path');
    const { execFile } = await import('child_process');
    const tmpOgg = pathMod.join(tmpDir, `whisper_${Date.now()}.ogg`);
    const tmpWav = pathMod.join(tmpDir, `whisper_${Date.now()}.wav`);
    let wavBuffer: Buffer;

    try {
        await fs.writeFile(tmpOgg, audioBuffer);
        await new Promise<void>((resolve, reject) => {
            execFile('ffmpeg', ['-y', '-i', tmpOgg, '-ar', '16000', '-ac', '1', tmpWav], {
                timeout: 30_000,
                windowsHide: true,
            }, (err) => err ? reject(err) : resolve());
        });
        wavBuffer = await fs.readFile(tmpWav);
        voiceLog.info('audio_converted', `oggSize=${audioBuffer.length} wavSize=${wavBuffer.length}`);
    } catch (convErr) {
        voiceLog.warn('audio_conversion_failed', errorMessage(convErr));
        wavBuffer = audioBuffer;
    } finally {
        await fs.unlink(tmpOgg).catch(() => {});
        await fs.unlink(tmpWav).catch(() => {});
    }

    // Sem endereço padrão: uma API remota de transcrição só é usada quando explicitamente
    // configurada. Variáveis ausentes ou vazias significam "transcrever localmente" — o
    // fallback whisper-cli logo abaixo. Havia aqui um endereço de rede privada embutido como
    // padrão; como os instaladores gravam WHISPER_API_URL vazia e string vazia é falsy, toda
    // instalação nova saía apontando para aquele host — em rede doméstica, tipicamente o
    // roteador do próprio usuário (RFC-004, Correção 0; cobertura S195).
    const whisperUrls = [process.env.WHISPER_API_URL, process.env.WHISPER_API_FALLBACK]
        .map(url => (url || '').trim())
        .filter(Boolean);

    if (whisperUrls.length === 0) {
        voiceLog.info('whisper_api_not_configured', 'WHISPER_API_URL não configurado — transcrevendo com whisper local.');
    }

    // Responder sem texto (não há fala) é diferente de não responder: o arquivo de áudio conta ao agente qual dos dois foi.
    let respondeuSemTexto = false;
    for (const whisperUrl of whisperUrls) {
        try {
            const formData = new FormData();
            formData.append('file', new File([wavBuffer], 'audio.wav', { type: 'audio/wav' }));

            const whisperRes = await fetch(`${whisperUrl}/inference`, {
                method: 'POST',
                body: formData,
                signal: AbortSignal.timeout(60_000),
            });

            if (whisperRes.ok) {
                const result = await whisperRes.json() as { text?: string; transcription?: string };
                const transcription = result?.text || result?.transcription || '';
                if (transcription.trim()) {
                    if (isLikelyHallucination(transcription)) {
                        voiceLog.warn('whisper_hallucination_detected', `text="${transcription.trim().slice(0, 80)}" url=${whisperUrl}`);
                        return { falhou: 'sem_fala' };
                    }
                    voiceLog.info('whisper_transcription_ok', `textLen=${transcription.length}`);
                    return { texto: transcription.trim() };
                }
                respondeuSemTexto = true;
            }
            voiceLog.warn('whisper_api_failed', `url=${whisperUrl} status=${whisperRes.status}`);
        } catch (e) {
            voiceLog.warn('whisper_api_error', `url=${whisperUrl} error=${errorMessage(e)}`);
        }
    }

    // Fallback: local whisper-cli
    const pathMod2 = await import('path');
    const localWavFile = pathMod2.join(tmpDir, `whisper_local_${Date.now()}.wav`);
    const fs2 = await import('fs/promises');
    const { execFile: execFile2 } = await import('child_process');

    try {
        await fs2.writeFile(localWavFile, wavBuffer);
        const whisperPath = process.env.WHISPER_PATH || 'whisper';
        const output = await new Promise<string>((resolve, reject) => {
            execFile2(whisperPath, [localWavFile, '--language', 'pt'], {
                timeout: 120_000,
                encoding: 'utf-8',
                windowsHide: true,
            }, (err, stdout) => err ? reject(err) : resolve(stdout));
        });
        const transcription = output.trim();
        if (transcription) {
            if (isLikelyHallucination(transcription)) {
                voiceLog.warn('whisper_hallucination_detected', `text="${transcription.slice(0, 80)}" source=local`);
                return { falhou: 'sem_fala' };
            }
            voiceLog.info('local_whisper_ok', `textLen=${transcription.length}`);
            return { texto: transcription };
        }
        respondeuSemTexto = true;
    } catch (e) {
        voiceLog.warn('local_whisper_failed', `error=${errorMessage(e)}`);
    } finally {
        await fs2.unlink(localWavFile).catch(() => {});
    }

    return { falhou: respondeuSemTexto ? 'sem_fala' : 'indisponivel' };
}

/** Nota de voz: a pessoa falou o pedido, e a transcrição É o pedido. O áudio em si não é guardado. */
export async function transcribeAttachment(
    msg: NormalizedMessage,
    attachment: ChannelAttachment,
    messageBus: MessageBus,
    tmpDir: string
): Promise<string | null> {
    try {
        const audio = await obterAudio(msg, attachment, messageBus);
        if (typeof audio === 'string') return audio;
        const r = await transcrever(audio, tmpDir);
        if ('texto' in r) {
            appendTranscription(msg, r.texto, attachment.type);
            return null;
        }
        return r.falhou === 'sem_fala'
            ? '⚠️ Não consegui entender o áudio (muito baixo ou com ruído). Pode falar novamente ou enviar como texto?'
            : '⚠️ Não foi possível transcrever o áudio. Tente enviar como texto.';
    } catch (err) {
        voiceLog.error('transcription_failed', err);
        return `⚠️ Erro na transcrição: ${errorMessage(err)}`;
    }
}

/** Extensão de um áudio que chegou sem nome (WhatsApp, música encaminhada). Tipo fora da lista fica sem extensão. */
const EXTENSAO_DO_AUDIO: Readonly<Record<string, string>> = {
    'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/m4a': '.m4a', 'audio/aac': '.aac',
    'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/flac': '.flac', 'audio/x-flac': '.flac',
};

function nomeDoAudio(attachment: ChannelAttachment): string {
    const nome = attachment.fileName?.trim() || `audio_${Date.now()}`;
    // "Vol. 2" e "No. 1" são título, não extensão.
    if (/^\.(?=.*[a-z])[a-z0-9]{2,4}$/i.test(pathStatic.extname(nome))) return nome;
    return nome + (EXTENSAO_DO_AUDIO[(attachment.mimeType ?? '').split(';')[0].trim().toLowerCase()] ?? '');
}

/**
 * Arquivo de áudio (música, gravação, podcast): é um arquivo da pessoa, como um documento, e fica salvo no workspace. A
 * transcrição vem junto quando há fala; sem fala, o arquivo continua recebido e o fato diz só que não há o que transcrever.
 *
 * Antes ele passava pelo caminho da nota de voz: era transcrito e apagado. Caso real (26/12/2026): a pessoa mandou uma música
 * pedindo para pô-la numa playlist; o agente recebeu "não consegui entender o áudio, pode falar novamente" e, sem o arquivo,
 * baixou outra gravação da internet.
 */
export async function handleAudioFileAttachment(
    msg: NormalizedMessage,
    attachment: ChannelAttachment,
    messageBus: MessageBus,
    tmpDir: string,
    memory?: MemoryManager,
): Promise<string | null> {
    try {
        const audio = await obterAudio(msg, attachment, messageBus);
        if (typeof audio === 'string') return audio;

        const nome = nomeDoAudio(attachment);
        const { safeFileName, targetPath } = await salvarNoWorkspace(nome, audio);
        voiceLog.info('audio_saved', `Saved to ${targetPath}`, { path: targetPath, size: audio.length });
        acrescentarAoTexto(msg, fatoDoArquivo(nome, safeFileName));
        if (memory) refreshWorkspaceIndex(memory);

        // O arquivo já está salvo: daqui em diante, nenhuma falha pode virar "anexo não processado".
        const r = await transcrever(audio, tmpDir).catch((err): Transcricao => {
            voiceLog.error('transcription_failed', err);
            return { falhou: 'indisponivel' };
        });
        appendTranscription(msg, 'texto' in r ? r.texto
            : r.falhou === 'sem_fala' ? '(nenhuma fala reconhecida; o arquivo pode ser música ou outro som)'
            : '(não foi feita: o transcritor não respondeu; o arquivo está salvo)', attachment.type);
        return null;
    } catch (err) {
        voiceLog.error('audio_file_failed', err);
        return `⚠️ Erro ao processar o arquivo de áudio: ${errorMessage(err)}`;
    }
}

const IMAGE_EXTENSIONS = /\.(jpe?g|png|gif|webp|bmp|tiff?)$/i;

export async function handleDocumentAttachment(
    msg: NormalizedMessage,
    attachment: ChannelAttachment,
    messageBus: MessageBus,
    memory?: MemoryManager,
    visionProfile?: VisionProfile | null,
    providerFactory?: ProviderFactory
): Promise<string | null> {
    try {
        const channel = msg.channel;
        let fileBuffer: Buffer | null = null;
        const fileName = attachment.fileName || `file_${Date.now()}`;

        if (channel === 'telegram') {
            const fileId = attachment.fileId;
            if (!fileId) {
                documentLog.error('missing_file_id', 'fileId ausente no attachment');
            } else {
                documentLog.info('downloading_from_telegram', `Downloading ${fileName}`);
                fileBuffer = await downloadWithRetry(
                    'document', documentLog, () => messageBus.downloadFile('telegram', fileId),
                );
            }
        } else if (channel === 'discord' && attachment.url) {
            const url = attachment.url;
            documentLog.info('downloading_from_discord', `Downloading ${fileName}`, { url });
            fileBuffer = await downloadWithRetry('document_url', documentLog, () => fetchBuffer(url));
        } else if (attachment.data) {
            if (inlineAttachmentTooLarge(attachment.data)) {
                documentLog.warn('document_inline_too_large', `bytes~=${Buffer.byteLength(attachment.data, 'base64')} limit=${MessageBus.MAX_ATTACHMENT_BYTES}`);
                return attachmentTooLargeMessage();
            }
            fileBuffer = Buffer.from(attachment.data, 'base64');
        }

        if (fileBuffer) {
            const { safeFileName, targetPath } = await salvarNoWorkspace(fileName, fileBuffer);
            documentLog.info('document_saved', `Saved to ${targetPath}`, { path: targetPath, size: fileBuffer.length });

            const isImage = visionProfile != null && (
                (attachment.mimeType != null && attachment.mimeType.startsWith('image/')) ||
                IMAGE_EXTENSIONS.test(safeFileName)
            );
            if (isImage) {
                const mimeInfo = attachment.mimeType ? ` (${attachment.mimeType})` : '';
                documentLog.info('image_document_detected', `[VISION] image detected via document: ${safeFileName}${mimeInfo}`);
                documentLog.info('image_processing', `[VISION] processing image: ${safeFileName}`);
                const visionDescription = await processVision(fileBuffer, safeFileName, visionProfile, providerFactory);
                documentLog.info('image_analysis_complete', `[VISION] analysis completed: ${safeFileName} (${visionDescription.length} chars)`);
                msg.text = (msg.text || '') + `\n[IMAGEM RECEBIDA: ${safeFileName}]\n[DESCRIÇÃO DA VISÃO]: ${visionDescription}\n`;
            } else {
                msg.text = (msg.text || '') + `\n${fatoDoArquivo(fileName, safeFileName)}\n`;
            }

            // Refresh the workspace index so the model sees all files after this upload.
            if (memory) refreshWorkspaceIndex(memory);

            return null;
        }

        return `⚠️ Falha ao baixar o arquivo do canal ${channel}.`;
    } catch (err) {
        documentLog.error('document_handling_failed', err);
        return `⚠️ Erro ao processar documento: ${errorMessage(err)}`;
    }
}

export async function processVision(
    fileBuffer: Buffer,
    fileName: string,
    visionProfile: VisionProfile | null,
    providerFactory?: ProviderFactory,
    customPrompt?: string
): Promise<string> {
    if (!visionProfile) {
        visionLog.warn('vision_not_configured', 'Perfil de visão não encontrado no ModelProfileRegistry.');
        return '(Visão não configurada)';
    }
    try {
        visionLog.info('vision_start', `Analisando imagem ${fileName} com o modelo ${visionProfile.model}...`);
        const base64Image = fileBuffer.toString('base64');
        const visionProvider = providerFactory
            ? providerFactory.getProviderWithModel(visionProfile.model, visionProfile.provider)
            : new (await import('./ProviderFactory')).OllamaProvider(visionProfile.server, visionProfile.model);
        const prompt = customPrompt?.trim()
            || 'Descreva esta imagem em detalhes. Se houver texto, faça o OCR completo e extraia o conteúdo.';
        // A visão fala direto com o provedor, fora do chatWithFallback: o nível escolhido para ela é aplicado aqui (ADR-062).
        const raciocinio = await providerFactory?.raciocinioDaFuncao?.('vision', visionProfile.model, visionProfile.provider);
        const response = await visionProvider.chat([
            {
                role: 'user',
                content: prompt,
                images: [base64Image]
            }
        ], undefined, raciocinio ? { raciocinio } : undefined);
        const description = response.content || 'Não foi possível extrair informações da imagem.';
        visionLog.info('vision_complete', `Descrição gerada (${description.length} caracteres)`);
        return description;
    } catch (err) {
        visionLog.error('vision_failed', err);
        return `Erro ao processar visão: ${errorMessage(err)}`;
    }
}

export async function handlePhotoAttachment(
    msg: NormalizedMessage,
    attachment: ChannelAttachment,
    messageBus: MessageBus,
    visionProfile: VisionProfile | null,
    providerFactory?: ProviderFactory
): Promise<string | null> {
    try {
        const channel = msg.channel;
        let fileBuffer: Buffer | null = null;
        let fileName = attachment.fileName || `photo_${Date.now()}.jpg`;

        if (channel === 'telegram') {
            const fileId = attachment.fileId;
            if (fileId) {
                fileBuffer = await downloadWithRetry(
                    'photo', visionLog, () => messageBus.downloadFile('telegram', fileId),
                );
                if (fileBuffer) fileName = `photo_${Date.now()}.jpg`;
            }
        } else if (channel === 'discord' && attachment.url) {
            const url = attachment.url;
            fileBuffer = await downloadWithRetry('photo_url', visionLog, () => fetchBuffer(url));
        } else if (attachment.data) {
            if (inlineAttachmentTooLarge(attachment.data)) {
                visionLog.warn('photo_inline_too_large', `bytes~=${Buffer.byteLength(attachment.data, 'base64')} limit=${MessageBus.MAX_ATTACHMENT_BYTES}`);
                return attachmentTooLargeMessage();
            }
            fileBuffer = Buffer.from(attachment.data, 'base64');
        }

        if (fileBuffer) {
            const { safeFileName, targetPath } = await salvarNoWorkspace(fileName, fileBuffer);
            visionLog.info('photo_saved', `Saved to ${targetPath}`, { path: targetPath, size: fileBuffer.length });

            const visionDescription = await processVision(fileBuffer, safeFileName, visionProfile, providerFactory);
            msg.text = (msg.text || '') + `\n[IMAGEM RECEBIDA: ${safeFileName}]\n[DESCRIÇÃO DA VISÃO]: ${visionDescription}\n`;
            return null;
        }

        return `⚠️ Falha ao baixar a imagem do canal ${channel}.`;
    } catch (err) {
        visionLog.error('photo_handling_failed', err);
        return `⚠️ Erro ao processar imagem: ${errorMessage(err)}`;
    }
}
