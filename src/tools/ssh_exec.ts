/**
 * ssh_exec — Execute commands on remote servers via SSH
 * Uses centralized server_config for host resolution and safety checks
 * 
 * Security: Uses BatchMode=yes to prevent password prompts (fail fast instead).
 *           Uses -i to specify the SSH key explicitly.
 */

import { ToolExecutor, ToolResult, ConfirmacaoDoDono } from '../loop/agentLoopTypes';
import { execFile, type ExecFileException } from 'child_process';
import { resolveHost, isDestructive } from './server_config';
import { createLogger } from '../shared/AppLogger';
import { errorMessage } from '../shared/errors';
import { mensagemNoLimite } from '../shared/orcamentoDeTexto';
import { mascararSegredos, trechoSemCredenciais } from '../shared/segredos';
import { linhaDaExecucao } from '../shared/argumentosDaChamada';
import { isReadOnlyExecCommand, podeMudarOAmbiente } from './exec_command';
import { confirmacaoDaTrocaDeChave, mudaConfiancaDeHost, recusaPorChaveTrocada } from '../shared/confiancaDeHostSsh';
import { sinalDoTurno } from '../shared/turnCancellation';

const log = createLogger('SshExecTool');

/** Quanto da saída do comando remoto vai ao agente; acima disso ficam o começo e o fim, com o corte declarado. */
const MAX_SAIDA_CHARS = 8000;
/** Quanto se recebe do comando remoto: o mesmo teto do `exec_command`. */
const MAX_SAIDA_BYTES = 1024 * 1024;

/** A saída que o agente vê e, quando ela foi cortada, a inteira para guardar (ADR-061). Mascarada antes do corte, como no `exec_command`. `interrompida`: só chegou uma parte. */
function saidaParaOAgente(bruta: string, interrompida = false): { output: string; textoInteiro?: ToolResult['textoInteiro'] } {
    const saida = mascararSegredos(bruta);
    const parte = interrompida ? { incompleto: true as const } : {};
    if (saida.length <= MAX_SAIDA_CHARS) return { output: saida, ...(interrompida ? { textoInteiro: { texto: saida, ...parte } } : {}) };
    log.info(`[SAIDA-CORTADA] tool=ssh_exec limite=${MAX_SAIDA_CHARS} original=${saida.length}`);
    return { output: mensagemNoLimite(saida, MAX_SAIDA_CHARS), textoInteiro: { texto: saida, ...parte } };
}

/** Por que o `ssh` daqui foi encerrado antes de o comando remoto terminar; `undefined` quando ele terminou. */
function fatoDaInterrupcao(error: ExecFileException, timeout: number, chegouSaida: boolean): string | undefined {
    const resto = 'a saída abaixo é só o que chegou até ali, e o comando pode continuar rodando no servidor.]';
    if (error.code as unknown === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return `[interrompido pelo NewClaw: a saída passou de ${MAX_SAIDA_BYTES} bytes e a conexão foi encerrada; ${resto}`;
    if (error.code as unknown === 'ABORT_ERR') return `[interrompido pelo NewClaw: o usuário cancelou o pedido ("Parar") e a conexão foi encerrada; ${resto}`;
    if (error.killed) return `[interrompido pelo NewClaw: o comando remoto passou do limite de ${timeout} ms (parâmetro "timeout" do ssh_exec) e a conexão foi encerrada; ${resto}`;
    if (error.signal) return `[a conexão foi encerrada pelo sinal ${error.signal}; ${resto}`;
    // 255 é do próprio ssh, mas um comando remoto também pode sair com ele: com saída recebida, só se afirma o que se sabe.
    if (error.code === 255 && chegouSaida) return '[o ssh saiu com o código 255, o de falha da própria conexão: ela pode ter caído antes de o comando terminar, e a saída abaixo pode estar incompleta]';
    return undefined;
}

/** Default SSH key path (ed25519 preferred, falls back to rsa) */
function getDefaultKey(): string {
    const { existsSync } = require('fs');
    const home = process.env.HOME || process.env.USERPROFILE || '/root';
    if (existsSync(`${home}/.ssh/id_ed25519`)) return `${home}/.ssh/id_ed25519`;
    if (existsSync(`${home}/.ssh/id_rsa`)) return `${home}/.ssh/id_rsa`;
    return `${home}/.ssh/id_ed25519`; // default path, will fail if not present
}

export class SshExecTool implements ToolExecutor {
    name = 'ssh_exec';
    description = 'Execute a command on a remote server via SSH. Configure servers via NEWCLAW_SSH_HOSTS env var (e.g. "prod:admin@host"). Use alias or user@host directly.';
    parameters = {
        type: 'object',
        properties: {
            host: {
                type: 'string',
                description: 'Target server alias (configured in .env) or a custom user@host'
            },
            command: {
                type: 'string',
                description: 'Shell command to execute on the remote server'
            },
            timeout: {
                type: 'number',
                description: 'Timeout in ms (default: 30000)'
            }
        },
        required: ['host', 'command']
    };

    /** O comando roda no servidor e muda em quem ELE confia: a mesma pergunta do `exec_command` (ADR-005 §14). */
    confirmacaoDoDono(args: Record<string, unknown>): ConfirmacaoDoDono | null {
        const comando = String(args.command ?? '');
        if (!mudaConfiancaDeHost(comando) || isReadOnlyExecCommand('exec_command', { command: comando })) return null;
        return confirmacaoDaTrocaDeChave(String(args.host ?? ''));
    }

    async execute(args: Record<string, any>): Promise<ToolResult> {
        const hostAlias = args.host as string;
        const command = args.command as string;
        const timeout = (args.timeout as number) || 30000;

        if (!hostAlias || !command) {
            return { success: false, output: '', error: 'Parameters "host" and "command" are required' };
        }

        // Block destructive commands (centralized list)
        if (isDestructive(command)) {
            return { success: false, output: '', error: 'Destructive command blocked for safety' };
        }

        // Resolve host alias to SSH target (centralized)
        const sshTarget = resolveHost(hostAlias);
        const sshKey = getDefaultKey();

        // Build SSH argv with:
        //   - BatchMode=yes: fail fast instead of prompting for password
        //   - StrictHostKeyChecking=accept-new: auto-accept new hosts
        //   - ConnectTimeout=5: fail fast on unreachable hosts
        //   - -i <key>: explicit key file
        //   - ServerAliveInterval=15: detect dead connections
        //
        // execFile (array de args, sem shell local) em vez de exec+string: a escapagem manual
        // anterior (replace de " e ') corrompia comandos com backslash — escapar " dentro de
        // aspas simples é desnecessário E incorreto (não é especial ali), e sem escapar
        // backslashes pré-existentes do input a combinação virava ambígua (CodeQL
        // js/incomplete-sanitization). execFile elimina o shell local inteiro: sshKey, sshTarget
        // e command chegam como argv literais no processo ssh, sem nenhum parsing de shell no
        // meio — o mesmo texto de `command` chega ao ssh, que o encaminha pro shell REMOTO (esse
        // é o comportamento pretendido da ferramenta, não uma vulnerabilidade).
        const sshArgs = [
            '-o', 'BatchMode=yes',
            '-o', 'ConnectTimeout=5',
            '-o', 'StrictHostKeyChecking=accept-new',
            '-o', 'ServerAliveInterval=15',
            '-i', sshKey,
            sshTarget,
            command,
        ];

        // ADR-028: para o recibo do objetivo. Só leitura não muda nada.
        const execucao = (fimDele: string): Pick<ToolResult, 'execucao'> =>
            podeMudarOAmbiente(this.name, args) ? { execucao: linhaDaExecucao(`Comando em ${hostAlias}`, command, fimDele) } : {};

        log.info(`[SSH] Executing on ${sshTarget}: ${trechoSemCredenciais(command, 80)}`);

        try {
            const output = await new Promise<string>((resolve, reject) => {
                execFile('ssh', sshArgs, { timeout, windowsHide: true, maxBuffer: MAX_SAIDA_BYTES, signal: sinalDoTurno() }, (error, stdout, stderr) => {
                    const combined = (stdout ? stdout.toString() : '') + (stderr ? stderr.toString() : '');
                    if (error) {
                        // Sprint 0.10 (achado L31): exit code ≠ 0 é sempre falha, mesmo com
                        // output parcial — mesmo contrato de exec_command.ts (exit_code!==0 →
                        // success:false). ANTES desta correção, qualquer saída não-vazia fazia
                        // este branch RESOLVER como sucesso, mascarando falhas reais do comando
                        // remoto (ex: `ls /caminho/inexistente` imprime em stderr e sai com
                        // exit≠0 — era reportado como sucesso). O output real (stdout+stderr) é
                        // preservado no erro para GoalEvaluator classificar, não descartado.
                        // 255 é o código do próprio ssh, e o motivo vem no stderr. A mensagem do erro não serve: ela repete a linha
                        // de comando, que tem `ConnectTimeout`, e todo comando remoto que falhava virava "conexão expirou".
                        const chegouSaida = !!stdout?.toString().trim();
                        if (error.code === 255 && !chegouSaida) Object.assign(error, { motivoDaConexao: stderr?.toString() ?? '' });
                        const interrupcao = fatoDaInterrupcao(error, timeout, chegouSaida);
                        if (interrupcao) {
                            reject(Object.assign(error, { combinedOutput: [interrupcao, combined.trim()].filter(Boolean).join('\n'), interrompida: true }));
                            return;
                        }
                        const exitCode = error.code ?? 'unknown';
                        const fullOutput = (combined.trim() || error.message) + `\n[exit code: ${exitCode}]`;
                        reject(Object.assign(error, { combinedOutput: fullOutput.trim() }));
                    } else {
                        resolve(combined);
                    }
                });
            });

            return { success: true, ...saidaParaOAgente(output.trim()), exitCode: 0, ...execucao('') };
        } catch (error) {
            const e = error as NodeJS.ErrnoException & { combinedOutput?: string; interrompida?: true; motivoDaConexao?: string };
            const msg = errorMessage(error) || String(error);
            const conexao = e.motivoDaConexao ?? '';

            // Friendly error messages — falhas de CONEXÃO SSH (chave/rede), distintas de um
            // comando remoto que rodou e saiu com exit code ≠ 0 (tratado no fallback abaixo).
            const chaveTrocada = recusaPorChaveTrocada(conexao, sshTarget);
            if (chaveTrocada) return { success: false, output: '', error: chaveTrocada };
            if (conexao.includes('Permission denied')) {
                return {
                    success: false,
                    output: '',
                    error: `SSH authentication failed for ${sshTarget}. Check if the SSH key is configured and authorized on the target server. Key tried: ${sshKey}`
                };
            }
            if (conexao.includes('timed out')) {
                return {
                    success: false,
                    output: '',
                    error: `SSH connection timed out for ${sshTarget}. The server may be unreachable.`
                };
            }
            if (conexao.includes('Connection refused')) {
                return {
                    success: false,
                    output: '',
                    error: `SSH connection refused for ${sshTarget}. The SSH service may not be running.`
                };
            }

            // Comando remoto rodou e saiu com exit code ≠ 0 — mesmo contrato de exec_command.ts:
            // success:false, output real (stdout+stderr+exit code) preservado, não convertido em
            // sucesso silencioso (Sprint 0.10, achado L31).
            if (e.combinedOutput) {
                const saida = saidaParaOAgente(e.combinedOutput, e.interrompida);
                // Com código do próprio ssh (255) e sem saída, a conexão não chegou a abrir: nada rodou lá.
                const codigo = (error as ExecFileException).code;
                const rodou = e.interrompida || (typeof codigo === 'number' && e.motivoDaConexao === undefined);
                return { success: false, ...saida, error: saida.output, ...(rodou ? execucao(e.interrompida ? 'interrompido antes do fim' : `terminou com código ${codigo}`) : {}) };
            }

            return { success: false, output: '', error: `SSH to ${sshTarget} failed: ${msg}` };
        }
    }
}