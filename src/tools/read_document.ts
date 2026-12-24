/**
 * read_document — Extrai texto de documentos (PDF, DOCX, ODT, etc.)
 *
 * Fallback chain:
 *   1. pdftotext (poppler-utils) — melhor para PDFs digitais
 *   2. Python 3 + pdfminer.six   — fallback para PDFs complexos (o Python que funciona: py -3, python ou python3)
 *   3. tesseract (OCR)           — fallback para PDFs digitalizados/imagens
 *   4. strings + grep            — último recurso para extrair texto bruto
 */

import { ToolExecutor, ToolResult } from '../loop/agentLoopTypes';
import { exec, execFile } from 'child_process';
import path from 'path';
import fs from 'fs';
import { promisify } from 'util';
import { errorMessage } from '../shared/errors';
import { lerArquivoDeTexto, marcaUtf16 } from '../shared/arquivoDeTexto';
import { createLogger } from '../shared/AppLogger';
import { processVision } from '../core/agentMediaHandlers';
import { resolvePython3Runtime, defaultPython3Candidates } from '../utils/crossPlatform';
import { FORMATOS_DO_READ_DOCUMENT } from './formatosDeDocumento';
import type { ProviderFactory } from '../core/ProviderFactory';
import type { ModelProfileRegistry } from '../loop/ModelProfileRegistry';
import { cortarDeclarando, linhasDoFiltro, type FiltroDeLinhas } from '../shared/orcamentoDeTexto';
import { mascararSegredos } from '../shared/segredos';
import { conversaDoTurno } from '../shared/turnCancellation';
import { PREFIXO_DO_RESULTADO, resultadosDeFerramenta } from '../memory/ResultadosDeFerramenta';

const execAsync = promisify(exec);
// execFile não passa pelo shell — elimina risco de injeção de comandos via args
const execFileAsync = promisify(execFile);

const FORMATOS = FORMATOS_DO_READ_DOCUMENT;

/**
 * O erro REAL de uma tentativa (primeira linha do stderr, senão da mensagem), para a falha final relatar fatos — o que foi tentado
 * e o que cada tentativa respondeu. Antes a falha dava uma receita fixa (apt-get), errada no Windows (15/10/2026); quem decide como
 * instalar é o agente, que recebe o ambiente medido (shared/ambienteDeExecucao).
 */
function motivoDaFalha(e: unknown): string {
    const err = e as { stderr?: unknown; message?: unknown };
    const linhas = [String(err?.stderr ?? ''), String(err?.message ?? e ?? '')].join('\n').split(/\r?\n/).map(l => l.trim())
        .filter(l => l && !/^Command failed:/i.test(l));
    return (linhas[0] ?? 'falhou sem mensagem').slice(0, 160);
}
const log = createLogger('ReadDocumentTool');

const WORKSPACE = process.env.WORKSPACE_DIR || './workspace';
const TIMEOUT_MS = 60_000;

/** Quantas páginas o OCR lê numa chamada — é lento; as outras são pedidas com `pages`. */
const PAGINAS_POR_OCR = 10;

/**
 * Quanto de um resultado guardado (ADR-061) vai por chamada: o mesmo da saída do `exec_command`. Menor que o de um arquivo
 * porque o agente já viu o começo e o fim; o que ele procura está no meio, e `procurar` e `sem` levam direto à posição.
 */
const MAX_DO_RESULTADO = 16_000;

/** Quanto das linhas encontradas por `procurar` e `sem` vai por chamada. */
const MAX_DAS_LINHAS = 8000;

/** O que foi pedido desta leitura: de onde continuar, quais páginas e o que precisa ser dito junto com o texto. */
interface Leitura {
    inicio: number;
    paginas?: { de: number; ate: number };
    /** Só as linhas que passam por aqui (`procurar` e `sem`). */
    filtro?: FiltroDeLinhas;
    avisos: string[];
    /** Parte do documento não foi lida (o motivo está em `avisos`): o texto não é o documento inteiro. */
    parcial?: true;
}

export class ReadDocumentTool implements ToolExecutor {
    name = 'read_document';
    description = 'Extrai e retorna o conteúdo textual de um documento (PDF, DOCX, ODT, TXT, etc.) salvo no workspace. Use quando o usuário enviar um arquivo e você precisar ler seu conteúdo. Lê também o resultado inteiro de uma ferramenta que veio cortado (filename="resultado:…", o identificador que veio no corte). Com "procurar", devolve só as linhas que contêm um texto; com "sem", só as que não o contêm. Tenta pdftotext → pdfminer → tesseract (OCR) automaticamente. Para imagens (.png/.jpg/etc), forneça "prompt" para pedir uma análise/crítica do modelo de visão em vez de OCR simples — útil para revisar visualmente um screenshot que você mesmo gerou.';
    parameters = {
        type: 'object',
        properties: {
            filename: {
                type: 'string',
                description: 'Nome do arquivo no workspace (ex: documento.pdf). Pode ser o caminho completo ou apenas o nome. Ou o identificador de um resultado guardado (ex: resultado:20261224-1a2b3c4d5e); só "resultado:" lista os desta conversa.'
            },
            pages: {
                type: 'string',
                description: 'Somente para PDF: página ou intervalo de páginas para extrair (ex: "3" ou "1-5"). Opcional — padrão: todas as páginas.'
            },
            start_char: {
                type: 'number',
                description: 'Caractere a partir do qual ler, para continuar um documento longo. Quando a saída vem cortada, ela informa o valor para continuar e o tamanho total. Opcional — padrão: o começo.'
            },
            procurar: {
                type: 'string',
                description: 'Texto a procurar: devolve só as linhas que o contêm, com o número da linha e a posição (use a posição em start_char para ler em volta). Vários textos: separe com | (ex: "erro|falha"). É texto literal, não expressão regular; maiúsculas e minúsculas não importam. Opcional.'
            },
            sem: {
                type: 'string',
                description: 'Devolve só as linhas que NÃO contêm este texto. Serve para achar o que foge do comum: ponha aqui o que se repete em todas as outras linhas. Vários textos: separe com |. Pode ser usado junto com procurar. Opcional.'
            },
            prompt: {
                type: 'string',
                description: 'Somente para imagens: instrução customizada para o modelo de visão (ex: "critique a qualidade visual e o layout desta página"). Opcional — sem isso, imagens passam por OCR simples.'
            }
        },
        required: ['filename']
    };

    constructor(
        private providerFactory?: ProviderFactory,
        private profileRegistry?: ModelProfileRegistry
    ) {}

    async execute(args: Record<string, any>): Promise<ToolResult> {
        const rawFilename = (args.filename as string || '').trim();
        if (!rawFilename) {
            return { success: false, output: '', error: 'filename é obrigatório.' };
        }
        const prompt = (args.prompt as string || '').trim() || undefined;
        const inicio = Number(args.start_char ?? 0);
        if (!Number.isInteger(inicio) || inicio < 0) {
            return { success: false, output: '', error: `start_char deve ser um número inteiro a partir de 0; recebido: ${JSON.stringify(args.start_char)}.` };
        }

        const com = String(args.procurar ?? '').trim(), sem = String(args.sem ?? '').trim();
        const filtro: FiltroDeLinhas | undefined = com || sem ? { com, sem } : undefined;
        if (rawFilename.startsWith(PREFIXO_DO_RESULTADO)) return this.lerResultado(rawFilename, inicio, filtro, args.pages);

        // Resolve path: absolute or relative to workspace
        const filePath = path.isAbsolute(rawFilename)
            ? rawFilename
            : path.join(WORKSPACE, rawFilename);
        log.info(`[ARTIFACT-PATH] tool=read_document requested="${rawFilename}" resolved="${filePath}" workspace_dir="${WORKSPACE}" canonical=${filePath.startsWith(WORKSPACE)} exists=${fs.existsSync(filePath)}`);

        if (!fs.existsSync(filePath)) {
            // Try to find in workspace by name only
            const basename = path.basename(rawFilename);
            const found = this.findInWorkspace(basename);
            if (!found) {
                return {
                    success: false, output: '',
                    error: `Arquivo "${rawFilename}" não encontrado no workspace (${WORKSPACE}). Verifique se o arquivo foi enviado corretamente.`
                };
            }
            return this.extractText(found, this.leituraPedida(found, args.pages, inicio, filtro), prompt);
        }

        return this.extractText(filePath, this.leituraPedida(filePath, args.pages, inicio, filtro), prompt);
    }

    /** ADR-061: um resultado guardado, em partes ou só as linhas procuradas. A conversa é conferida por quem o guarda. */
    private lerResultado(id: string, inicio: number, filtro: FiltroDeLinhas | undefined, pages: unknown): ToolResult {
        const guardados = resultadosDeFerramenta();
        const falha = (error: string): ToolResult => ({ success: false, output: '', error });
        if (!guardados) return falha('Os resultados de ferramenta não estão sendo guardados neste processo.');
        if (id === PREFIXO_DO_RESULTADO) {
            const conversa = conversaDoTurno();
            const { linhas } = conversa ? guardados.listar(conversa) : { linhas: [] };
            if (linhas.length === 0) return falha('Não há resultado guardado nesta conversa.');
            return this.noLimite(linhas.join('\n'), MAX_DO_RESULTADO, { inicio, filtro, avisos: [] });
        }
        const lido = guardados.ler(id);
        if (lido.situacao === 'vencido') {
            return falha(`O resultado ${id} venceu: foi guardado em ${lido.guardadoEm}, e um resultado fica ${lido.dias} dias de uso. Para ter o dado, é preciso obtê-lo de novo.`);
        }
        if (lido.situacao === 'desconhecido') return falha(`O resultado ${id} não existe nesta conversa. Confira o identificador: ele vem na nota do corte.`);
        const r = lido.resultado;
        const leitura: Leitura = { inicio, filtro, avisos: [] };
        if (String(pages ?? '').trim()) leitura.avisos.push(`[pages="${String(pages).trim()}" não foi aplicado: um resultado não tem páginas; use start_char, procurar ou sem]`);
        if (!r.completo) leitura.avisos.push(`[este resultado está INCOMPLETO: a ferramenta ${r.ferramenta} foi interrompida, só alcançou uma parte ou devolveu mais do que se guarda; o que falta não está aqui]`);
        if (r.ocultadas > 0) leitura.avisos.push(`[${r.ocultadas} trecho(s) com cara de credencial foram trocados por <CREDENCIAL_OCULTADA> ao guardar]`);
        const pagina = this.noLimite(r.texto, MAX_DO_RESULTADO, leitura);
        // Sem `textoInteiro`: o resultado já está guardado; a fronteira guarda só a página lida.
        return pagina.success ? { success: true, output: `Resultado guardado de ${r.ferramenta} (${r.tamanho} caracteres):\n${pagina.output}` } : pagina;
    }

    /** `pages` que não se aplica é dito na saída: ignorado calado, o agente pedia páginas diferentes e recebia sempre o mesmo começo. */
    private leituraPedida(filePath: string, pages: unknown, inicio: number, filtro?: FiltroDeLinhas): Leitura {
        const leitura: Leitura = { inicio, filtro, avisos: [] };
        const pedido = String(pages ?? '').trim();
        if (!pedido) return leitura;
        const ext = path.extname(filePath).toLowerCase();
        if (!FORMATOS.pdf.includes(ext)) {
            leitura.avisos.push(`[pages="${pedido}" não foi aplicado: a leitura por páginas só existe para PDF. Para ler outra parte deste arquivo, use start_char]`);
            return leitura;
        }
        const m = /^(\d+)(?:-(\d+))?$/.exec(pedido);
        const de = Number(m?.[1]), ate = Number(m?.[2] ?? m?.[1]);
        if (m && de >= 1 && ate >= de) leitura.paginas = { de, ate };
        else leitura.avisos.push(`[pages="${pedido}" não foi aplicado: o formato é "3" ou "1-5"]`);
        return leitura;
    }

    private findInWorkspace(name: string): string | null {
        try {
            const files = fs.readdirSync(WORKSPACE);
            const match = files.find(f => f.toLowerCase() === name.toLowerCase());
            return match ? path.join(WORKSPACE, match) : null;
        } catch { return null; }
    }

    private async extractText(filePath: string, leitura: Leitura, prompt?: string): Promise<ToolResult> {
        const ext = path.extname(filePath).toLowerCase();
        log.info(`read_document: extracting "${filePath}" (${ext})`);

        // Plain text files — read directly
        if (['.txt', '.md', '.csv', '.json', '.xml', '.html', '.htm', '.log'].includes(ext)) {
            try {
                return this.noLimite(lerArquivoDeTexto(filePath).texto, 50_000, leitura);
            } catch (e) {
                return { success: false, output: '', error: `Erro ao ler arquivo: ${errorMessage(e)}` };
            }
        }

        if (FORMATOS.pdf.includes(ext)) {
            return this.extractPdf(filePath, leitura);
        }

        if (FORMATOS.escritorio.includes(ext)) {
            return this.extractOffice(filePath, leitura);
        }

        if (FORMATOS.imagem.includes(ext)) {
            // Prompt explícito (ex: crítica visual de um screenshot) → modelo de visão.
            // Sem prompt → comportamento original (OCR), não muda para nenhum caller existente.
            if (prompt) {
                return this.extractVision(filePath, prompt, leitura);
            }
            return this.extractOcr(filePath, leitura);
        }

        // Texto com outra extensão (código, configuração, sem extensão): sem byte 0, é lido inteiro. Só `strings` devolvia uma
        // parte: um script de linhas curtas chegava ao agente sem elas (24/12/2026).
        try {
            if (this.eTexto(filePath)) return this.noLimite(lerArquivoDeTexto(filePath).texto, 50_000, leitura);
        } catch (e) {
            return { success: false, output: '', error: `Erro ao ler arquivo: ${errorMessage(e)}` };
        }

        // Fallback: try strings
        return this.extractStrings(filePath, leitura);
    }

    /** Declara UTF-16, ou não tem no começo o byte 0, que texto UTF-8 não tem. Só o começo: um vídeo de gigabytes não entra na memória para isto. */
    private eTexto(filePath: string): boolean {
        const fd = fs.openSync(filePath, 'r');
        try {
            const comeco = Buffer.alloc(64 * 1024);
            const lido = comeco.subarray(0, fs.readSync(fd, comeco, 0, comeco.length, 0));
            return marcaUtf16(lido) !== undefined || !lido.includes(0);
        } finally { fs.closeSync(fd); }
    }

    private async extractVision(filePath: string, prompt: string, leitura: Leitura): Promise<ToolResult> {
        const visionProfile = this.profileRegistry?.getProfileByCategory('vision') ?? null;
        if (visionProfile && this.providerFactory) {
            try {
                const buffer = fs.readFileSync(filePath);
                const description = await processVision(buffer, path.basename(filePath), visionProfile, this.providerFactory, prompt);
                if (!description.startsWith('(Visão não configurada)') && !description.startsWith('Erro ao processar visão:')) {
                    return this.formatOutput(description, filePath, `vision:${visionProfile.model}`, leitura);
                }
                log.warn(`read_document: vision falhou ("${description}"), caindo para OCR`);
            } catch (e) {
                log.warn(`read_document: vision falhou (${errorMessage(e)}), caindo para OCR`);
            }
        }
        return this.extractOcr(filePath, leitura);
    }

    private async extractPdf(filePath: string, leitura: Leitura): Promise<ToolResult> {
        // Só números chegam ao comando (validados em `leituraPedida`).
        const paginas = leitura.paginas;
        const pageArg = paginas ? `-f ${paginas.de} -l ${paginas.ate}` : '';

        const tentativas: string[] = [];
        let textoCurto = '';

        // 1. pdftotext (best for digital PDFs)
        try {
            const { stdout, stderr } = await execAsync(
                `pdftotext ${pageArg} "${filePath}" -`,
                { timeout: TIMEOUT_MS, windowsHide: true }
            );
            const text = stdout.trim();
            if (text.length > 50) {
                log.info(`read_document: pdftotext OK (${text.length} chars)`);
                return this.formatOutput(text, filePath, 'pdftotext', leitura);
            }
            textoCurto = text;
            tentativas.push(`pdftotext — saída curta (${text.length} caracteres)`);
            if (stderr && !stderr.includes('pdftotext: command not found')) {
                log.warn(`read_document: pdftotext produced short output (${text.length} chars), trying fallback`);
            }
        } catch (e) {
            tentativas.push(`pdftotext — ${motivoDaFalha(e)}`);
            log.info(`read_document: pdftotext not available or failed: ${errorMessage(e)}`);
        }

        // 2. Python 3 + pdfminer
        let pythonUsado = '';
        // O filepath é passado como sys.argv[1] — nunca interpolado no código Python,
        // eliminando risco de injeção de comandos via nome de arquivo malicioso.
        try {
            const script = [
                'import sys',
                'from pdfminer.high_level import extract_text',
                'p = [int(n) for n in sys.argv[2:]]',
                'print(extract_text(sys.argv[1], page_numbers=range(p[0] - 1, p[1]) if p else None))',
            ].join('; ');
            // O Python 3 que FUNCIONA nesta máquina (testado por execução): no Windows, "python3" costuma ser o atalho da
            // Microsoft Store, que não roda Python — o pdfminer instalado no `py -3` nunca era alcançado (15/10/2026).
            const candidatos = defaultPython3Candidates();
            const py = await resolvePython3Runtime(candidatos);
            if (!py) throw new Error(`nenhum Python 3 executável entre: ${candidatos.map(c => [c.command, ...c.argsPrefix].join(' ')).join(', ')}`);
            pythonUsado = [py.command, ...py.argsPrefix].join(' ');
            const { stdout } = await execFileAsync(py.command, [...py.argsPrefix, '-c', script, filePath, ...(paginas ? [String(paginas.de), String(paginas.ate)] : [])], { timeout: TIMEOUT_MS, windowsHide: true });
            const text = stdout.trim();
            if (text.length > 50) {
                log.info(`read_document: pdfminer OK (${text.length} chars)`);
                return this.formatOutput(text, filePath, 'pdfminer', leitura);
            }
            textoCurto = textoCurto || text;
            tentativas.push(`Python 3 (${pythonUsado}) + pdfminer — saída curta (${text.length} caracteres)`);
        } catch (e) {
            tentativas.push(`Python 3${pythonUsado ? ` (${pythonUsado})` : ''} + pdfminer — ${motivoDaFalha(e)}`);
            log.info(`read_document: pdfminer not available: ${errorMessage(e)}`);
        }

        // 3. tesseract OCR (for scanned PDFs)
        const ocrResult = await this.pdfOcr(filePath, leitura);
        if (ocrResult.success) return this.formatOutput(ocrResult.output, filePath, 'tesseract-ocr', leitura);
        tentativas.push(`OCR (pdftoppm + tesseract) — ${ocrResult.error ?? 'falhou'}`);

        // As páginas pedidas não têm texto (ou não existem): a extração bruta é do arquivo inteiro e passaria por elas.
        if (paginas) {
            // Uma página pode ter só um título: o pouco que há nela é a resposta.
            if (textoCurto) {
                leitura.parcial = true;
                leitura.avisos.push(`[só ${textoCurto.length} caracteres de texto nestas páginas; se houver mais em imagem, não foi lido. Tentativas: ${tentativas.join('; ')}]`);
                return this.formatOutput(textoCurto, filePath, 'texto da página', leitura);
            }
            return { success: false, output: '', error: `Nenhum texto extraído das páginas ${paginas.de} a ${paginas.ate} de "${path.basename(filePath)}". Tentativas: ${tentativas.join('; ')}.` };
        }

        // 4. strings (raw binary text extraction as last resort)
        return this.extractStrings(filePath, leitura, tentativas);
    }

    /** Só o texto lido (em `output`); o que ficou sem ler vai para `leitura.avisos`. Quem formata é `extractPdf`. */
    private async pdfOcr(filePath: string, leitura: Leitura): Promise<ToolResult> {
        try {
            // Convert PDF pages to PNG then OCR with tesseract
            const osTmp  = require('os').tmpdir() as string;
            const tmpBase = path.join(osTmp, `newclaw_ocr_${Date.now()}`);
            // Uma página a mais que o limite: é ela que diz se ficou página sem ler.
            const de = leitura.paginas?.de ?? 1;
            const ate = Math.min(leitura.paginas?.ate ?? Infinity, de + PAGINAS_POR_OCR);
            await execAsync(`pdftoppm -png -r 150 -f ${de} -l ${ate} "${filePath}" "${tmpBase}"`, { timeout: 30_000, windowsHide: true });
            const pngs = fs.readdirSync(osTmp).filter(f => f.startsWith(path.basename(tmpBase))).sort();
            if (pngs.length === 0) return { success: false, output: '', error: 'pdftoppm não produziu imagens' };

            const texts: string[] = [];
            const semLeitura: number[] = [];
            for (const [i, png] of pngs.slice(0, PAGINAS_POR_OCR).entries()) {
                try {
                    // execFile passa o path como argumento direto ao processo —
                    // nomes de arquivo com caracteres especiais não chegam ao shell.
                    const { stdout } = await execFileAsync(
                        'tesseract',
                        [path.join(osTmp, png), 'stdout', '-l', 'por+eng'],
                        { timeout: 30_000, windowsHide: true },
                    );
                    texts.push(stdout.trim());
                } catch (e) {
                    semLeitura.push(de + i);
                    log.info(`read_document: OCR falhou na página ${de + i}: ${errorMessage(e)}`);
                }
            }
            // Cleanup
            pngs.forEach(f => { try { fs.unlinkSync(path.join(osTmp, f)); } catch { /* ignore */ } });

            const combined = texts.join('\n\n').trim();
            if (combined.length > 50) {
                log.info(`read_document: OCR OK (${combined.length} chars from ${Math.min(pngs.length, PAGINAS_POR_OCR)} pages)`);
                if (semLeitura.length || pngs.length > PAGINAS_POR_OCR) leitura.parcial = true;
                if (semLeitura.length) leitura.avisos.push(`[o OCR falhou na(s) página(s) ${semLeitura.join(', ')}: o texto delas não está abaixo]`);
                if (pngs.length > PAGINAS_POR_OCR) {
                    const fim = de + PAGINAS_POR_OCR - 1;
                    leitura.avisos.push(`[OCR das páginas ${de} a ${fim}; o documento continua — para ler as seguintes, use pages="${fim + 1}-${fim + PAGINAS_POR_OCR}"]`);
                }
                return { success: true, output: combined };
            }
        } catch (e) {
            log.info(`read_document: OCR failed: ${errorMessage(e)}`);
            return { success: false, output: '', error: motivoDaFalha(e) };
        }
        return { success: false, output: '', error: 'OCR não extraiu texto' };
    }

    private async extractOffice(filePath: string, leitura: Leitura): Promise<ToolResult> {
        // Try pandoc first
        try {
            const { stdout } = await execAsync(`pandoc "${filePath}" -t plain`, { timeout: TIMEOUT_MS, windowsHide: true });
            const text = stdout.trim();
            if (text.length > 50) {
                return this.formatOutput(text, filePath, 'pandoc', leitura);
            }
        } catch { /* fallthrough */ }

        // Try LibreOffice headless text export
        try {
            const outDir = require('os').tmpdir() as string;
            await execAsync(`libreoffice --headless --convert-to txt "${filePath}" --outdir "${outDir}"`, { timeout: TIMEOUT_MS, windowsHide: true });
            const txtPath = path.join(outDir, path.basename(filePath, path.extname(filePath)) + '.txt');
            if (fs.existsSync(txtPath)) {
                const text = fs.readFileSync(txtPath, 'utf-8').trim();
                fs.unlinkSync(txtPath);
                if (text.length > 50) return this.formatOutput(text, filePath, 'libreoffice', leitura);
            }
        } catch { /* fallthrough */ }

        return this.extractStrings(filePath, leitura);
    }

    private async extractOcr(filePath: string, leitura: Leitura): Promise<ToolResult> {
        try {
            const { stdout } = await execAsync(
                `tesseract "${filePath}" stdout -l por+eng`,
                { timeout: TIMEOUT_MS, windowsHide: true }
            );
            const text = stdout.trim();
            if (text.length > 10) {
                return this.formatOutput(text, filePath, 'tesseract-ocr', leitura);
            }
        } catch (e) {
            log.info(`read_document: tesseract failed: ${errorMessage(e)}`);
        }
        return { success: false, output: '', error: 'Tesseract não disponível ou não extraiu texto (ver o log para o erro).' };
    }

    private async extractStrings(filePath: string, leitura: Leitura, tentativas: string[] = []): Promise<ToolResult> {
        try {
            const { stdout } = await execAsync(
                `strings "${filePath}" | grep -E '.{20,}' | head -200`,
                { timeout: 15_000, windowsHide: true }
            );
            const text = stdout.trim();
            if (text.length > 50) {
                leitura.parcial = true;
                leitura.avisos.push('[⚠️ Extração parcial: só os trechos com 20 caracteres ou mais, no máximo 200 deles]');
                return this.formatOutput(text, filePath, 'strings (extração parcial)', leitura);
            }
        } catch { /* ignore */ }

        return {
            success: false, output: '',
            error: `Não foi possível extrair texto de "${path.basename(filePath)}".` +
                (tentativas.length ? ` Tentativas: ${tentativas.join('; ')}.` : ''),
        };
    }

    private formatOutput(text: string, filePath: string, method: string, leitura: Leitura): ToolResult {
        const r = this.noLimite(text, 40_000, leitura);
        return r.success ? { ...r, output: `📄 ${path.basename(filePath)} (extraído via ${method}):\n\n${r.output}` } : r;
    }

    /**
     * O documento a partir de `leitura.inicio`, até `max`. O corte diz quanto foi mostrado, o tamanho original e o `start_char`
     * que continua exatamente de onde parou: sem isso o fim de um arquivo longo era inalcançável (24/12/2026).
     */
    private noLimite(bruto: string, max: number, leitura: Leitura): ToolResult {
        const r = this.recorte(bruto, max, leitura);
        if (!r.success || !leitura.parcial) return r;
        // Guardado sem os avisos, o começo de um documento passaria pelo documento inteiro num pedido seguinte (ADR-061).
        const texto = r.textoInteiro ? leitura.avisos.map(a => `${a}\n`).join('') + r.textoInteiro.texto : r.output;
        return { ...r, textoInteiro: { texto, incompleto: true, jaDizComoContinuar: true } };
    }

    private recorte(bruto: string, max: number, leitura: Leitura): ToolResult {
        // Mascarado antes do corte: um segredo partido por ele não seria reconhecido depois.
        const texto = mascararSegredos(bruto);
        const { inicio } = leitura;
        const avisos = leitura.avisos.map(a => `${a}\n`).join('');
        if (inicio > 0 && inicio >= texto.length) {
            const deOnde = leitura.paginas ? `das páginas ${leitura.paginas.de} a ${leitura.paginas.ate}` : 'lido deste documento';
            return { success: false, output: '', error: `${avisos}start_char=${inicio} passa do fim: o texto ${deOnde} tem ${texto.length} caracteres.` };
        }
        if (leitura.filtro) return { success: true, output: avisos + linhasDoFiltro(texto, leitura.filtro, Math.min(max, MAX_DAS_LINHAS), inicio) };
        const cabecalho = avisos + (inicio > 0 ? `[a partir do caractere ${inicio} de ${texto.length}]\n` : '');
        // A posição é contada no texto das páginas pedidas: sem repetir `pages`, a continuação leria outro trecho.
        const mesmasPaginas = leitura.paginas ? ` e o mesmo pages="${leitura.paginas.de}-${leitura.paginas.ate}"` : '';
        const resto = texto.slice(inicio), espaco = max - cabecalho.length;
        if (resto.length <= espaco) return { success: true, output: cabecalho + resto };
        log.info(`[SAIDA-CORTADA] tool=read_document limite=${max} original=${texto.length} inicio=${inicio}`);
        return {
            success: true,
            output: cabecalho + cortarDeclarando(resto, espaco, texto.length, (mostrados, total) =>
                `\n[corte do sistema: ${mostrados} de ${total} caracteres mostrados — para continuar daqui, chame read_document com start_char=${inicio + mostrados}${mesmasPaginas}; para ir direto às linhas que interessam, use procurar ou sem. O que ficou de fora você ainda não viu; o corte é do sistema, não do documento]`),
            // Só na primeira leitura: as seguintes continuam o mesmo texto, que já ficou guardado (ADR-061).
            ...(inicio === 0 ? { textoInteiro: { texto, jaDizComoContinuar: true as const } } : {}),
        };
    }
}
