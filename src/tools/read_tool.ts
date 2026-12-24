/**
 * read — Ler arquivos e listar diretórios (modelo OpenClaw)
 *
 * Duas formas de leitura:
 * - Ler arquivo: retorna conteúdo
 * - Listar diretório: retorna entradas com ícones
 *
 * Princípio: Workspace = sandbox. Tudo dentro é permitido, nada fora é bloqueado.
 * Segurança: block self-editing + sandbox boundary.
 */

import { ToolExecutor, ToolResult } from '../loop/agentLoopTypes';
import fs from 'fs';
import path from 'path';
import * as crypto from 'crypto';
import { resolvePath } from '../utils/crossPlatform';
import { errorMessage } from '../shared/errors';
import { lerArquivoDeTexto } from '../shared/arquivoDeTexto';
import { createLogger } from '../shared/AppLogger';
import { PLACEHOLDER_ARG_PATTERN as PATH_PLACEHOLDER_PATTERN } from '../shared/placeholderPatterns';
import { ferramentaQueLe } from './formatosDeDocumento';

const log = createLogger('ReadTool');


export class ReadTool implements ToolExecutor {
    name = 'read';
    description = 'Ler conteúdo de um arquivo ou listar entradas de um diretório. Se o caminho for um diretório, lista automaticamente. Caminhos relativos são resolvidos a partir do workspace. Só alcança o workspace, a pasta temporária e a pasta do usuário — para ler caminhos fora dessas raízes use exec_command.';
    // ARCH-015 (S26): texto co-localizado, agregado por GoalPlanner.buildRequiredArgsReference().
    requiredArgsHint = '- read: aceita caminho relativo ao workspace ou absoluto. Para diretórios, lista automaticamente o conteúdo.';
    parameters = {
        type: 'object' as const,
        properties: {
            path: { type: 'string', description: 'Caminho do arquivo ou diretório (relativo ao workspace ou absoluto)' },
            offset: { type: 'number', description: 'Linha inicial para leitura parcial (1-indexed)' },
            limit: { type: 'number', description: 'Número máximo de linhas para leitura parcial' }
        },
        required: ['path']
    };

    async execute(args: Record<string, any>): Promise<ToolResult> {
        const rawPath = args.path as string;

        if (!rawPath) {
            return { success: false, output: '', error: 'Parâmetro "path" é obrigatório' };
        }

        const workspaceDir = path.resolve(process.env.WORKSPACE_DIR ?? path.join(process.cwd(), 'workspace'));
        const { resolved: filePath, error: pathError } = resolvePath(rawPath);

        // H5: detectar path placeholder antes de tentar abrir o arquivo
        const isPlaceholder = PATH_PLACEHOLDER_PATTERN.test(rawPath);
        log.info(`[PATH-QUALITY] tool=read requested="${rawPath}" resolved="${filePath}" workspace_dir="${workspaceDir}" canonical=${filePath.startsWith(workspaceDir)} is_placeholder=${isPlaceholder}`);

        if (pathError) {
            return { success: false, output: '', error: pathError };
        }

        if (isPlaceholder) {
            return {
                success: false, output: '',
                error: `[PATH-PLACEHOLDER] O caminho "${rawPath}" parece ser um placeholder gerado pelo LLM. Informe o caminho real do arquivo.`
            };
        }

        // Binary file extensions that should never be read as text
        const BINARY_EXTENSIONS = new Set([
            '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
            '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.svg',
            '.mp3', '.mp4', '.wav', '.ogg', '.avi', '.mkv', '.mov',
            '.zip', '.tar', '.gz', '.rar', '.7z',
            '.exe', '.bin', '.dll', '.so', '.dylib',
            '.db', '.sqlite', '.sqlite3',
        ]);

        const ext = path.extname(rawPath).toLowerCase();
        if (BINARY_EXTENSIONS.has(ext)) {
            // Regra 11 do AGENTS.md: o fato, e a ferramenta do próprio NewClaw que lê o formato (se houver) — sem receita externa.
            const leitor = ferramentaQueLe(rawPath);
            return { success: false, output: '', error: `Arquivos binários (${ext}) não podem ser lidos como texto pela ferramenta read.${leitor ? ` Para extrair o conteúdo, use ${leitor}.` : ''}` };
        }

        // Max readable size: 200 KB — larger files flood the context
        const MAX_READ_BYTES = 200 * 1024;

        try {
            if (!fs.existsSync(filePath)) {
                // Lista a pasta pai do arquivo ausente (mais útil que listar o workspace raiz)
                let hint = '';
                try {
                    const parentDir = path.dirname(filePath);
                    if (fs.existsSync(parentDir)) {
                        const entries = fs.readdirSync(parentDir).slice(0, 30);
                        hint = entries.length > 0
                            ? ` Arquivos em ${parentDir}: ${entries.join(', ')}.`
                            : ` Diretório ${parentDir} está vazio.`;
                    } else {
                        const workspaceDir = path.resolve(process.env.WORKSPACE_DIR ?? path.join(process.cwd(), 'workspace'));
                        if (fs.existsSync(workspaceDir)) {
                            const entries = fs.readdirSync(workspaceDir).slice(0, 20);
                            hint = entries.length > 0
                                ? ` Arquivos no workspace: ${entries.join(', ')}.`
                                : ' O workspace está vazio.';
                        }
                    }
                } catch { /* ignore listing errors */ }
                return { success: false, output: '', error: `Arquivo não encontrado: ${filePath}.${hint} Se o arquivo ainda não foi criado, use a ferramenta write primeiro.` };
            }

            const stat = fs.statSync(filePath);

            // Guard against huge files before reading
            if (!stat.isDirectory() && stat.size > MAX_READ_BYTES && !args.offset && !args.limit) {
                const kb = Math.round(stat.size / 1024);
                return { success: false, output: '', error: `Arquivo muito grande (${kb} KB) para leitura completa. Use os parâmetros offset e limit para leitura parcial, ou exec_command para processar o arquivo.` };
            }

            // Se é diretório, listar
            if (stat.isDirectory()) {
                const entries = fs.readdirSync(filePath);
                const formatted = entries.map(e => {
                    const eStat = fs.statSync(path.join(filePath, e));
                    if (eStat.isDirectory()) return `📁 ${e}/`;
                    return `📄 ${e} (${eStat.size}B)`;
                }).join('\n');
                return { success: true, output: formatted || 'Diretório vazio' };
            }

            // Se é arquivo, ler conteúdo
            let content = lerArquivoDeTexto(filePath).texto;

            const filename = path.basename(filePath);
            const sizeKb = (stat.size / 1024).toFixed(1);
            // Quebra de linha final não abre uma linha nova: "a\nb\n" tem 2 linhas, não 3.
            const lineCount = content ? content.split('\n').length - (content.endsWith('\n') ? 1 : 0) : 0;
            const isEmpty = stat.size === 0;

            // FIX A: [READ-RESULT] — registra estado real do arquivo para diagnóstico
            log.info(
                `[READ-RESULT] file="${filename}" bytes=${stat.size} lines=${lineCount}` +
                ` empty=${isEmpty} placeholder_injected=false`
            );

            // FIX A: arquivo completamente vazio — erro explícito, nunca tratado como conteúdo
            if (isEmpty) {
                return {
                    success: false, output: '',
                    error: `[ARQUIVO VAZIO] "${filename}" existe mas está vazio (0 bytes). Crie o conteúdo com write antes de tentar ler.`
                };
            }

            // Suporte a offset e limit (como OpenClaw)
            if (args.offset || args.limit) {
                const lines = content.split('\n');
                const startLine = (args.offset as number) || 1;
                const lineLimit = (args.limit as number) || lines.length;
                const totalLines = lines.length;
                const selectedLines = lines.slice(startLine - 1, startLine - 1 + lineLimit);
                content = selectedLines.join('\n');
                const header = `[Arquivo: ${filename} | ${sizeKb}KB | linhas ${startLine}–${startLine + selectedLines.length - 1} de ${totalLines} — use offset/limit para ler outras partes]\n`;
                return { success: true, output: header + content };
            }

            // Issue 062 (06/10/2026): removido o aviso "[CONTEÚDO SUSPEITO] … pode ser um placeholder" para arquivos
            // < 50 bytes. "É um placeholder?" é pergunta semântica decidida por tamanho (RESPONSABILIDADE_ANTES_DO_
            // MECANISMO); o modelo já recebe o conteúdo inteiro e julga. O aviso acompanhava um arquivo legítimo de 44
            // bytes (lista de 3 itens) com contagem de linhas errada ("5 linha(s)" para 4). Arquivo VAZIO (0 bytes) é
            // fato estrutural e continua tratado acima.

            // ARTIFACT-DRIFT FIX: removido "NÃO releia" — essa instrução persistia na sessão via
            // loopMessages=sessionMessages e bloqueava releituras em ciclos subsequentes do GoalExecutionLoop,
            // mesmo após o arquivo ter sido modificado. O DEDUP intra-turno do AgentLoop já previne
            // releituras redundantes dentro do mesmo turno sem precisar desta instrução persistente.
            const diskHash = crypto.createHash('sha1').update(content).digest('hex').slice(0, 12);
            log.info(`[ARTIFACT-VERSION] tool=read path="${filePath}" size=${content.length} hash=${diskHash} source=read`);
            const header = `[Arquivo: ${filename} | ${sizeKb}KB | Conteúdo completo | hash=${diskHash}]\n`;
            // Aviso para arquivos grandes: reler + reescrever provoca estouro de contexto (ratio_limit).
            // O aviso aparece ANTES do conteúdo para que o modelo o leia antes de processar o arquivo.
            const LARGE_FILE_ADVISORY_BYTES = 8 * 1024;
            const largeFileAdvisory = stat.size > LARGE_FILE_ADVISORY_BYTES
                ? `⚠️ [ARQUIVO GRANDE: ${(stat.size / 1024).toFixed(0)}KB injetado no contexto] Para MODIFICAR este arquivo use exec_command (Python/sed/awk) — nunca read+write em arquivos grandes, pois isso provoca estouro de contexto (ratio_limit). Exemplo: exec_command com python3 -c "c=open('arquivo').read(); open('arquivo','w').write(novo+c)"\n`
                : '';
            return { success: true, output: header + largeFileAdvisory + content };
        } catch (error) {
            return { success: false, output: '', error: errorMessage(error) };
        }
    }
}