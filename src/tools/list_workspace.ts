import { ToolExecutor, ToolResult } from '../loop/agentLoopTypes';
import fs from 'fs';
import path from 'path';
import * as os from 'os';
import { resolvePath } from '../utils/crossPlatform';

const MAX_LINES = 200;

function humanSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function listDir(dir: string, prefix: string, depth: number, maxDepth: number, pattern: string, lines: string[], semLeitura: string[]): void {
    if (depth > maxDepth || lines.length >= MAX_LINES) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { semLeitura.push(`${dir} (${(e as NodeJS.ErrnoException).code ?? 'erro'})`); return; }

    entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
    });

    entries.forEach((entry, i) => {
        if (lines.length >= MAX_LINES) return;
        if (pattern && !entry.name.toLowerCase().includes(pattern.toLowerCase())) {
            if (entry.isDirectory()) listDir(path.join(dir, entry.name), prefix + '    ', depth + 1, maxDepth, pattern, lines, semLeitura);
            return;
        }
        const isLast = i === entries.length - 1;
        const connector = isLast ? '└── ' : '├── ';
        const childPrefix = prefix + (isLast ? '    ' : '│   ');

        if (entry.isDirectory()) {
            lines.push(`${prefix}${connector}${entry.name}/`);
            listDir(path.join(dir, entry.name), childPrefix, depth + 1, maxDepth, pattern, lines, semLeitura);
        } else {
            try {
                const stat = fs.statSync(path.join(dir, entry.name));
                lines.push(`${prefix}${connector}${entry.name}  (${humanSize(stat.size)}, ${stat.mtime.toISOString().slice(0, 10)})`);
            } catch {
                lines.push(`${prefix}${connector}${entry.name}`);
            }
        }
    });
}

export class ListWorkspaceTool implements ToolExecutor {
    name = 'list_workspace';
    description = 'Lista arquivos e pastas do workspace. Use para encontrar arquivos antes de lê-los ou quando o usuário perguntar o que há no workspace. Nunca carrega o conteúdo dos arquivos — apenas nomes, tamanhos e datas.';
    // ARCH-015 (S26): texto co-localizado, agregado por GoalPlanner.buildRequiredArgsReference().
    requiredArgsHint = '- list_workspace: aceita caminho relativo (ex: "jogos/tower_defense") ou absoluto. Passe apenas a subpasta desejada.';
    parameters = {
        type: 'object',
        properties: {
            path: {
                type: 'string',
                description: 'Subpasta dentro do workspace para listar (ex: "contratos" ou "contratos/2025"). Omita para listar a raiz.',
            },
            pattern: {
                type: 'string',
                description: 'Filtro de nome: lista apenas entradas cujo nome contenha este texto (ex: "pdf", "relatorio", "jan"). Case-insensitive.',
            },
            depth: {
                type: 'number',
                description: 'Profundidade máxima de subpastas a mostrar (padrão: 2, máximo: 4).',
            },
        },
        required: [],
    };

    async execute(args: Record<string, unknown>): Promise<ToolResult> {
        const rawPath = ((args.path as string) || '').trim();
        const pattern = String(args.pattern ?? '').trim();
        const depth = Math.min(Math.max(Number(args.depth) || 2, 1), 4);

        // Resolve workspace a cada execução (não singleton) usando a mesma lógica das outras tools.
        const workspaceAbs = path.resolve(process.env.WORKSPACE_DIR ?? path.join(process.cwd(), 'workspace'));

        let targetDir: string;

        if (!rawPath) {
            targetDir = workspaceAbs;
        } else {
            // Usa resolvePath para garantir sandbox idêntico ao das outras tools (VPS, ~/, /workspace/).
            // Substitui o rawPath.replace(/\.\./g, '') (fraco) e a checagem manual de inWorkspace/inHome.
            const { resolved, error } = resolvePath(rawPath, { extraRoots: [os.homedir()] });
            if (error) {
                return {
                    success: false,
                    output: '',
                    error: `Pasta "${rawPath}" está fora do workspace. Use um caminho relativo (ex: "jogos/tower_defense") ou um caminho dentro de ${workspaceAbs}.`,
                };
            }
            targetDir = resolved;
        }

        if (!fs.existsSync(targetDir)) {
            return { success: false, output: '', error: `Pasta "${rawPath || 'workspace'}" não encontrada.` };
        }

        if (!fs.statSync(targetDir).isDirectory()) {
            return { success: false, output: '', error: `"${rawPath}" é um arquivo, não uma pasta.` };
        }

        const lines: string[] = [`${targetDir}/`];
        const semLeitura: string[] = [];
        listDir(targetDir, '', 0, depth, pattern, lines, semLeitura);

        // "(vazio)" só quando a pasta está vazia. Teste real (27/12/2026): o filtro não casou com nada, a resposta foi "(vazio)", e o
        // agente concluiu que não havia arquivo nenhum, com dois na pasta. O que existe vai junto, para o nome certo ser achado.
        if (lines.length === 1 && pattern) {
            semLeitura.length = 0;   // a segunda leitura passa pelas mesmas pastas
            listDir(targetDir, '', 0, depth, '', lines, semLeitura);
            if (lines.length > 1) lines.splice(1, 0, `Nenhum nome contém "${pattern}" (o filtro é um trecho do nome, sem curingas; até ${depth} níveis de subpasta). Sem o filtro:`);
        }
        if (lines.length === 1 && semLeitura.length === 0) {
            lines.push('  (vazio)');
        } else if (lines.length >= MAX_LINES) {
            lines.push(`\n⚠️ Resultado limitado a ${MAX_LINES} entradas. Use o parâmetro "path" para navegar subpastas específicas.`);
        }
        if (semLeitura.length > 0) lines.push(`\n⚠️ Não foi possível ler: ${semLeitura.join(', ')}.`);

        return { success: true, output: lines.join('\n') };
    }
}
