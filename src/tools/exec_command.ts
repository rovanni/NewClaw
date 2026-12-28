/**
 * exec_command — Execute shell commands (modelo OpenClaw)
 * 
 * Acesso total ao shell com workspace como cwd padrão.
 * Bloqueia apenas comandos explicitamente destrutivos.
 * Suporta execução remota via ssh://host/command.
 */

import { ToolExecutor, ToolResult, ConfirmacaoDoDono } from '../loop/agentLoopTypes';
import { spawn, execFile, type SpawnOptions } from 'child_process';
import fs from 'fs';
import { resolveHost, isDestructive } from './server_config';
import { confirmacaoDaTrocaDeChave, mudaConfiancaDeHost } from '../shared/confiancaDeHostSsh';
import path from 'path';
import { errorMessage } from '../shared/errors';
import { createLogger } from '../shared/AppLogger';
import { resolvePath, semPrefixoDoWorkspace } from '../utils/crossPlatform';
import { extractVerifiedArtifacts } from '../loop/planning/artifactContract';
import { amostradorDaPlataforma, AmostraDeAtividade } from './atividadeDoProcesso';
import { sinalDoTurno, aguardarComandos } from '../shared/turnCancellation';
import { mensagemNoLimite } from '../shared/orcamentoDeTexto';
import { mascararSegredos, trechoSemCredenciais } from '../shared/segredos';
import { linhaDaExecucao } from '../shared/argumentosDaChamada';
import { registroDeProcessos, ProcessoRegistrado } from './registroDeProcessos';
import { fatosDoAmbiente, shellsDisponiveis, decodificarSaidaDoConsole, type ShellDeclaravel } from '../shared/ambienteDeExecucao';

const log = createLogger('ExecCommandTool');

/** Teto da saída guardada de um comando (o mesmo `maxBuffer` padrão que o `exec` usava). */
const MAX_SAIDA_BYTES = 1024 * 1024;

/** Quanto da saída de um comando vai ao agente. Acima disso ficam o começo e o fim (onde vêm o erro e o código de saída), com o corte declarado. */
const MAX_SAIDA_CHARS = 16_000;

/** A saída que o agente vê e, quando ela foi cortada, a inteira para guardar (ADR-061). Mascarada antes do corte: um segredo partido por ele não seria reconhecido depois. */
function saidaParaOAgente(bruta: string): { output: string; textoInteiro?: ToolResult['textoInteiro'] } {
    const saida = mascararSegredos(bruta);
    if (saida.length <= MAX_SAIDA_CHARS) return { output: saida };
    log.info(`[SAIDA-CORTADA] tool=exec_command limite=${MAX_SAIDA_CHARS} original=${saida.length}`);
    return { output: mensagemNoLimite(saida, MAX_SAIDA_CHARS), textoInteiro: { texto: saida } };
}

/** O fim da saída de um comando que não terminou, dizendo quanto ficou de fora. */
function finalDaSaida(rotulo: string, bruta: string, max: number): string {
    const saida = mascararSegredos(bruta);
    return `${rotulo} (final${saida.length > max ? `: os últimos ${max} de ${saida.length} caracteres` : ''}):\n${saida.slice(-max)}`;
}

/**
 * Segundos SEM NENHUM sinal (saída, CPU, disco/rede) até o comando ser considerado parado (ADR-023, escolha da operadora em
 * 16/10/2026). Medido: trabalho real nunca ficou mais de 2 s sem sinal; travado fica sem sinal o tempo todo.
 */
export const TOLERANCIA_PADRAO_S = 30;

/**
 * ADR-025 (EXPERIMENTAL — EXEC_EM_SEGUNDO_PLANO=1): depois deste tempo o comando segue em SEGUNDO PLANO e o agente recebe
 * "rodando" (padrão 10 s, o mesmo do OpenClaw; medido: 90% dos comandos terminam em menos de 5,6 s — os rápidos não mudam).
 * Desligado: o comando é aguardado como sempre, e o log registra quando ele TERIA ido para segundo plano.
 */
export function segundoPlanoLigado(): boolean { return process.env.EXEC_EM_SEGUNDO_PLANO === '1'; }
export function esperaAntesDoSegundoPlanoMs(): number {
    const s = Number(process.env.EXEC_SEGUNDO_PLANO_APOS_S);
    return (Number.isFinite(s) && s > 0 ? s : 10) * 1000;
}

/** Abaixo disto, numa amostra de 1 s, CPU e E/S são ruído de processo ocioso (medido: shell e processo parado ficam abaixo). */
const CPU_MINIMA_MS = 50;
const IO_MINIMA_BYTES = 16 * 1024;

/**
 * Encerra o processo E tudo o que ele abriu. Matar só o shell deixa os filhos rodando sem dono (medido no Windows:
 * o `timeout` do exec mata o cmd.exe e o programa chamado por ele continua). Windows: `taskkill /T` derruba a árvore;
 * demais sistemas: o shell nasce num grupo próprio (`detached`) e o sinal vai para o grupo inteiro.
 */
export function encerrarArvore(pid: number | undefined): void {
    if (!pid) return;
    if (process.platform === 'win32') {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err) => {
            if (err) { try { process.kill(pid); } catch { /* já saiu */ } }
        });
        return;
    }
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* já saiu */ } }
    setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* grupo já saiu */ } }, 2000).unref();
}

// Referência a um "workspace" de outra instalação embutida no texto do comando (ex: o
// GoalPlanner gerou "python /home/<user>/<repo>/workspace/script.py" copiando um path de outra
// máquina/sessão). Só dispara pra tokens com um segmento de path literalmente chamado
// "workspace" — nunca para paths absolutos genéricos (ex: /etc/passwd), que exec_command
// acessa sem sandbox por design ("Acesso total ao shell").
//
// `allowRelativePrefix` corresponde ao antigo `if (!workdir)`: o prefixo relativo "workspace/"
// (sem barra inicial) só faz sentido reescrever quando o cwd do processo É o workspaceDir — se
// um `workdir` customizado foi passado, "workspace/foo" deve continuar relativo A ELE, não virar
// um path absoluto pra raiz do workspace. Já o caso absoluto ("/home/.../workspace/...") não
// depende disso — um path absoluto é inequívoco não importa qual seja o cwd.
function looksLikeForeignWorkspaceReference(token: string, allowRelativePrefix: boolean): boolean {
    if (path.isAbsolute(token) && /[\\/]workspace(?:[\\/]|$)/.test(token)) return true;
    // "workspace/x" e também "workspace\x" (o modelo no Windows escreve com barra invertida) — mesma regra de semPrefixoDoWorkspace.
    if (allowRelativePrefix && /^(?:\.[\\/]+)*workspace[\\/]/.test(token)) return true;
    return false;
}

/**
 * Remapeia toda referência a um "workspace" de outra instalação, token por token, delegando a
 * decisão de qual é o path local correto para resolvePath() — a mesma implementação usada por
 * read/write/list_workspace/send_document. Antes, exec_command tinha sua própria reimplementação
 * (regex + path.sep + candidatos manuais) que já divergiu 2x da resolvePath() real (barra errada
 * pro cmd.exe, falso-positivo "workspace2") — delegar elimina essa classe inteira de divergência.
 */
function remapForeignWorkspacePaths(command: string, allowRelativePrefix: boolean): string {
    return command.replace(/\S+/g, (token) => {
        if (!looksLikeForeignWorkspaceReference(token, allowRelativePrefix)) return token;
        const { resolved, error } = resolvePath(token);
        return error ? token : resolved;
    });
}

// Cmdlets do PowerShell seguem a convenção Verbo-Substantivo (Get-ChildItem, Where-Object,
// Remove-Item...). child_process.exec usa cmd.exe como shell padrão no Windows (ComSpec) —
// cmd.exe não reconhece cmdlets do PowerShell, causando "'X' não é reconhecido como um
// comando interno" mesmo quando PowerShell ESTÁ instalado no SO (só não é o shell usado aqui).
const POWERSHELL_CMDLET_PATTERN = /\b[A-Z][a-zA-Z]*-[A-Z][a-zA-Z]+\b/;

// Binários POSIX comuns que o LLM emite (treinado majoritariamente em ambientes Linux/macOS)
// e que o cmd.exe também não reconhece. Mesma lista que já existia em RiskAnalyzer.ts (usada lá
// só para AVISAR no plano) — reproduzido ao vivo em produção (log de auditoria, 02/07): 'ls'
// falhando repetidas vezes com "não é reconhecido como um comando interno" mesmo com o aviso
// do Q2 presente, porque POWERSHELL_CMDLET_PATTERN (só cmdlets Verbo-Substantivo) nunca cobria
// esses binários — o aviso nunca virava correção de fato. Todo o conjunto ainda serve para
// DECIDIR que o comando precisa ser encaminhado ao powershell.exe (needsPowerShellWrap) — mas
// ATENÇÃO: só ls/cat/rm/cp/mv/sort/tee têm alias nativo garantido no PowerShell 5.1. Os demais
// (head, tail, grep, find, which, test, uniq, wc, touch, sed, awk, tr, cut, printf, xargs, sh,
// bash, read, env) dependem de existir um .exe correspondente no PATH do processo (ex: tail.exe
// via Git for Windows) — quando não existe, ou quando o processo (Tarefa Agendada/PM2, PATH
// pode divergir do shell interativo) não o enxerga, o resultado é CommandNotFoundException
// serializada como CLIXML bruto pelo host -NonInteractive. Confirmado ao vivo em produção
// (auditoria, 02/07 e 09/07): comandos com 'ls' e com 'pip ... | tail -5' chegaram ao LLM como
// "#< CLIXML..." ilegível, e o LLM reagiu retentando o MESMO comando repetidas vezes por não
// conseguir interpretar o erro (chegou a aprender "evitar exec_command em PowerShell" como
// estratégia). head/tail (idioma de truncar saída, o caso mais comum) ganham tradução explícita
// abaixo (translateHeadTailForPowerShell) — elimina a dependência de PATH para esse caso
// específico. decodeClixmlError() é a rede de segurança para o resto do conjunto e para
// qualquer CLIXML que ainda vazar por outro motivo (ex: ruído de progress stream).
const POSIX_ONLY_NO_WIN_EQUIVALENT = new Set([
    'ls', 'cat', 'grep', 'find', 'rm', 'cp', 'mv', 'which', 'test',
    'head', 'tail', 'sort', 'uniq', 'wc', 'touch', 'sed', 'awk', 'tr',
    'cut', 'printf', 'tee', 'xargs', 'sh', 'bash', 'read', 'env',
]);

// Operadores usados para separar comandos numa mesma linha (cmdA && cmdB | cmdC). Precisamos
// inspecionar o primeiro token de CADA segmento, não só do comando inteiro — "marp x.md -o
// x.pptx && ls -lh x.pptx" tem 'ls' no segundo segmento, não no primeiro.
const COMMAND_SEPARATOR = /&&|\|\||;|\|/;

/** Descarte de saída e junção de fluxos: os únicos redirecionamentos que não gravam arquivo. */
const REDIRECIONAMENTO_SEM_ARQUIVO = /(?:\d|&|\*)?>>?\s*(?:&\d|\/dev\/null|\$null|nul)(?=$|[\s;|&])/gi;

/** Crase, `$( )`, `<( )` e os `( )` e `{ }` do PowerShell rodam outro comando dentro dos argumentos. `\(` do `find` e `${VAR}` não. */
const COMANDO_DENTRO_DO_COMANDO = /`|(?<!\\)\(|(?<!\$)\{/;

/** Onde não dá para saber, sem ser o próprio shell, em que ponto uma aspa abre ou fecha. */
const ASPAS_INCERTAS = /\\["']|`|<#|[\u2018-\u201E]|[\r\n]/;

/** O shell declarado, lido do mesmo jeito por quem executa e por quem decide a autorização. `cmd.exe` é o próprio `cmd`. */
function shellPedidoEm(shell: unknown): string {
    return typeof shell === 'string' ? shell.trim().toLowerCase().replace(/\.exe$/, '') : '';
}

/**
 * O `|` de `grep "a|b"` é texto, não operador: some daqui. Aspas simples não valem no `cmd` (`echo 'a & del x'` apaga), o shell do
 * Windows quando a chamada não declara outro nem o comando vai para o PowerShell. Na dúvida nada some, e o operador pede autorização.
 */
function semOperadorEntreAspas(cmd: string, shell: unknown): string {
    const declarado = shellPedidoEm(shell);
    const noCmd = declarado ? declarado === 'cmd' : process.platform === 'win32' && !needsPowerShellWrap(cmd);
    if (ASPAS_INCERTAS.test(cmd) || (noCmd && cmd.includes('^'))) return cmd;
    return cmd.replace(noCmd ? /"[^"]*"/g : /"[^"]*"|'[^']*'/g, t => (t[0] === '"' && t.includes('$(') ? t : t.replace(/[|&;<>(){}]/g, '_')));
}

const NOME_SO_LEITURA = new Set([
    'ls', 'dir', 'cat', 'pwd', 'echo', 'which', 'type',
    // Equivalentes Windows de `which` — mesma natureza (resolvem caminho de comando, não
    // mudam nada). Sem eles, o MESMO comando de leitura exigia autorização no Windows e não
    // no Linux: comportamento dependente de sistema operacional num projeto que roda nos
    // três. Achado ao mapear os despachantes de tool (05/08/2026).
    'where', 'where.exe', 'get-command',
    'head', 'tail', 'grep', 'findstr', 'wc', 'cut', 'tr', 'stat',
    'printenv', 'df', 'du', 'ps', 'uname',
    'id', 'whoami', 'uptime', 'lsb_release', 'readlink',
    'marp',  // conversor de formato, não destrutivo
]);

/** Só leem com parte dos argumentos: os outros apagam, gravam, mudam o sistema ou rodam outro programa. */
const SO_LEITURA_CONFORME_OS_ARGUMENTOS: Record<string, RegExp> = {
    find: /^(?!.*\W-(?:delete|exec|ok|fprint|fls))/s,
    file: /^(?!.*\W-(?:\w*C|-comp))/s,
    sort: /^(?!.*(?:\W-\S*o|\s\/o))/is,
    uniq: /^(?:\s+-\S+)*$/,
    command: /^\s+-[vV]\s/,
    env: /^$/,
    hostname: /^(?:\s+-[sfdiIA])?$/,
    date: /^(?!.*\s-\S*s)(?:\s+(?:-u|\/t))*(?:\s+\+.*)?$/i,
    npm: /^\s+(?:ls|list|view|outdated|root|prefix)(?:\s|$)/,
};

/**
 * Invocações de `exec_command` que são leitura-apenas e podem rodar sem autorização humana.
 *
 * Morava como método privado do `AgentLoop` (ADR-005). Foi movido para cá porque este módulo já
 * é o dono da semântica de comando — e porque, enquanto vivia dentro de um dos caminhos de
 * execução, o outro (`GoalExecutionLoop`) não tinha como fazer a mesma pergunta: em modo SAFE,
 * um step de plano com `exec_command` executava sem gate nenhum (reproduzido ao vivo, 04/08/2026).
 * Quem consome é `ToolRegistry.requiresAuthorization()`, ponto único da decisão.
 *
 * Análise estrutural do comando — nunca texto de interface nem mensagem traduzida — então vale
 * igual em Windows, Linux e macOS e em qualquer idioma da interface.
 *
 * Todo pedaço do comando precisa ser de leitura, e nada pode ir para arquivo (ADR-005 §12).
 */
export function isReadOnlyExecCommand(toolName: string, args: Record<string, unknown>): boolean {
    if (toolName !== 'exec_command') return false;
    const cmd = String(args.command || '').trim();

    // Script multi-linha (mais de 3 linhas não vazias) sempre exige autorização
    if (cmd.split('\n').filter(l => l.trim().length > 0).length > 3) return false;

    const semDescarte = semOperadorEntreAspas(cmd, args.shell).replace(REDIRECIONAMENTO_SEM_ARQUIVO, ' ');
    if (semDescarte.includes('>') || COMANDO_DENTRO_DO_COMANDO.test(semDescarte)) return false;

    const pedacos = semDescarte.replace(/\|[&\s]+/g, '|').split(/\|\||[;&\r\n]+/)
        .flatMap(s => s.split('|').map((p, i) => ({ texto: p.trim(), recebeDeOutro: i > 0 })))
        .filter(p => p.texto && !/^cd(\s|$)/i.test(p.texto));
    return pedacos.length > 0 && pedacos.every(p => soLeitura(p.texto, p.recebeDeOutro));   // `cd` puro não entrega leitura nenhuma
}

function soLeitura(pedaco: string, recebeDeOutro: boolean): boolean {
    // Checagem de versão/ajuda é leitura-apenas, seja qual for o binário. Depois de um `|`, não: `cat x.sh | bash -v` roda o script.
    if (!recebeDeOutro && /^\S+\s+(--version|-v|-V|--help|-h)$/.test(pedaco)) return true;
    const palavra = pedaco.split(/\s/, 1)[0];
    const argumentos = pedaco.slice(palavra.length).replace(/["'\\]/g, '').trimEnd();   // `find . "-delete"` também apaga
    // Caminho completo só vale nas pastas do sistema (/usr/local/bin/marp): `./ls` é um arquivo qualquer com nome conhecido.
    const basename = palavra.replace(/^\/(?:usr\/)?(?:local\/)?bin\//, '');
    // Cmdlet do PowerShell (Verbo-Substantivo) é case-insensitive POR DEFINIÇÃO — `Get-Command`
    // e `get-command` são o mesmo comando. A comparação continua exata para o resto: em
    // Linux/macOS `LS` não é `ls`, e afrouxar isso para todos abriria a lista sem necessidade.
    const nome = POWERSHELL_CMDLET_PATTERN.test(basename) ? basename.toLowerCase() : basename;
    if (NOME_SO_LEITURA.has(nome)) return true;
    return Object.prototype.hasOwnProperty.call(SO_LEITURA_CONFORME_OS_ARGUMENTOS, nome) && SO_LEITURA_CONFORME_OS_ARGUMENTOS[nome].test(argumentos);
}

/** Procuram texto ou arquivos. grep, rg e findstr saem com código 1 quando nada foi encontrado. */
const COMANDO_DE_BUSCA = /^(?:\S*[\\/])?(?:[ef]?grep|rg|find|findstr)(?:\.exe)?(?=\s|$)/i;

/**
 * O código de saída deste comando é o de uma busca? 'só ela': o comando é só a busca. 'no fim': ela filtra a saída de outro
 * (`x | findstr y`). '' quando o código pode ser de outro programa: num encadeamento por `|`, ele é do último.
 *
 * Antes valia a primeira palavra (24/12/2026): `grep x f | python y.py` que falhava virava "Nenhum resultado encontrado.", e
 * `node y.js | findstr z` sem achado virava falha.
 */
export function buscaQueDaOCodigo(command: string): 'só ela' | 'no fim' | '' {
    const semTextos = command.trim().replace(/"[^"]*"|'[^']*'/g, '""');
    const ultimo = semTextos.split(/\|\||;|\n/).pop() ?? '';
    // Num `a && b` que termina em 1, `b` só rodou se `a` deu certo: sem saída nenhuma, quem parou foi `a`. `cd` não procura nada.
    const primeiro = ultimo.split('&&').map(s => s.trim()).find(s => !/^cd(\s|$)/i.test(s)) ?? '';
    const partes = primeiro.split('|').map(s => s.trim());
    if (!COMANDO_DE_BUSCA.test(partes[partes.length - 1])) return '';
    return partes.length === 1 && semTextos === primeiro ? 'só ela' : 'no fim';
}

/**
 * O `findstr` procura cada palavra de "a b c" separada; a frase inteira exige `/C:`. Nada na saída mostra a diferença: nos testes
 * com modelos locais (24/12/2026), `findstr /V "nada a relatar"` escondeu justamente a linha procurada (tinha um "a"), e a
 * resposta foi "nenhum bloco diferente". O fato vai junto com o resultado; o comando não é alterado.
 */
export function comoOFindstrProcurou(command: string): string {
    const notas: string[] = [];
    for (const m of command.matchAll(/(?:^|[\s|&;(\\/])findstr(?:\.exe)?((?:\s+\/[^\s"]+(?:"[^"]*")?)*)\s+"([^"]*)"/gi)) {
        const palavras = [...new Set(m[2].split(/\s+/).filter(Boolean))];
        if (palavras.length < 2 || /\/[CG]:/i.test(m[1])) continue;
        notas.push(`[o findstr procurou cada palavra separada: ${palavras.map(p => `"${p}"`).join(', ')}. Para procurar a frase inteira: /C:"${m[2]}"]`);
    }
    return notas.join('\n');
}

/** Ferramenta que, dando certo, muda arquivos com certeza (grava ou move) — não só "pode ter mudado". */
export const mudaArquivos = (toolName: string): boolean => toolName === 'write' || toolName === 'edit' || toolName === 'organize_workspace';

/**
 * Esta chamada, dando certo, pode mudar o que um comando repetido depois dela vai encontrar (arquivo, dependência, serviço)?
 * Um comando que não é só de leitura pode: na dúvida a resposta é sim, porque "nada mudou" seria afirmar o que não se observou.
 * Memória e agenda não entram: não mudam o que um comando encontra.
 */
export function podeMudarOAmbiente(toolName: string, args: Record<string, unknown>): boolean {
    if (mudaArquivos(toolName)) return true;
    if (toolName === 'api_request') return !/^(GET|HEAD)?$/i.test(String(args.method ?? '').trim());
    if (toolName !== 'exec_command' && toolName !== 'ssh_exec') return false;
    return !isReadOnlyExecCommand('exec_command', args);
}

export function needsPowerShellWrap(command: string): boolean {
    if (/^\s*(powershell|pwsh)(\.exe)?\b/i.test(command)) return false; // já encaminhado
    // Um cmdlet DENTRO de uma chamada explícita (`… & powershell -Command "Get-PSDrive …"`) já roda no PowerShell — não é
    // motivo para embrulhar a linha inteira. Embrulhar quebrava o resto (o `&` do cmd não é operador no PowerShell 5.1):
    // teste real 16/10/2026, "python --version & git --version & powershell -NoProfile -Command \"Get-PSDrive …\"" →
    // erro de sintaxe do PowerShell no caractere 226.
    const foraDoPowerShellExplicito = command.replace(/\b(?:powershell|pwsh)(?:\.exe)?\b[^"'&|;]*?("[^"]*"|'[^']*')/gi, ' ');
    if (POWERSHELL_CMDLET_PATTERN.test(foraDoPowerShellExplicito)) return true;
    return command.split(COMMAND_SEPARATOR).some(segment => {
        const firstToken = segment.trim().split(/\s+/)[0]?.toLowerCase().replace(/^.*[\\/]/, '');
        return firstToken ? POSIX_ONLY_NO_WIN_EQUIVALENT.has(firstToken) : false;
    });
}

// O powershell.exe padrão do Windows é o Windows PowerShell 5.1, que NÃO suporta os
// operadores && / || (só chegaram no PowerShell 7+/pwsh) — um comando encaminhado como
// "cmdA && cmdB" quebraria com erro de parse. Traduz para os equivalentes nativos do 5.1
// ($? = sucesso do último comando). Reconstrói da direita para a esquerda para preservar a
// semântica de curto-circuito em cadeias com mais de 2 comandos.
export function translateChainOperatorsForPowerShell(command: string): string {
    const parts = command.split(/\s(&&|\|\|)\s/);
    if (parts.length === 1) return command;
    let acc = parts[parts.length - 1];
    for (let i = parts.length - 3; i >= 0; i -= 2) {
        const cmd = parts[i];
        const op = parts[i + 1];
        acc = op === '&&'
            ? `${cmd}; if ($?) { ${acc} }`
            : `${cmd}; if (-not $?) { ${acc} }`;
    }
    return acc;
}

// "2>/dev/null" (silenciar stderr) é um idioma POSIX comum no que o LLM gera. O PowerShell
// não tem /dev/null — trata "/dev/null" como um path relativo literal e tenta CRIAR o arquivo
// "<cwd>\dev\null" pra redirecionar stderr, falhando com DirectoryNotFoundException quando a
// pasta "dev" não existe (reproduzido ao vivo: "out-file : Não foi possível localizar uma parte
// do caminho 'D:\dev\null'"). $null é o equivalente nativo do PowerShell — um "buraco negro"
// que não exige nenhum diretório existir.
export function translateDevNullForPowerShell(command: string): string {
    return command.replace(/\/dev\/null\b/g, '$null');
}

// `ls -la`/`ls -lh`/etc. (flags POSIX combinadas de "formato longo, todos os arquivos, tamanho
// legível") não têm equivalente quando encaminhados via alias `ls` do PowerShell — Get-ChildItem
// não aceita essas flags de jeito nenhum, e o erro de parâmetro que ele gera vem serializado como
// CLIXML (ilegível) em vez de mensagem de texto. Reproduzido ao vivo (log de auditoria, 02/07):
// `ls -la <path>` bloqueou um step de goal com "#< CLIXML" como saída inteira do erro, forçando
// um replan não planejado. Todo uso de `ls <flags> <path>` neste projeto é uma checagem simples
// de "o arquivo existe / qual o tamanho", então descartar as flags e mapear para
// `Get-ChildItem <path>` (sem flags) preserva a intenção sem precisar traduzir flag por flag.
export function translateLsFlagsForPowerShell(command: string): string {
    return command.replace(/\bls\s+-[lah]+(?=\s|$)/gi, 'Get-ChildItem');
}

// `head -N`/`tail -N` (e a variante `-n N`) não têm alias no PowerShell — encaminhados
// verbatim, o powershell.exe lança CommandNotFoundException, serializada como CLIXML bruto
// pelo host -NonInteractive (ver comentário de POSIX_ONLY_NO_WIN_EQUIVALENT acima).
// Select-Object -First/-Last é o equivalente quando os dados já vêm de um pipe anterior (o
// caso mais comum: `cmd 2>&1 | tail -N`) — MAS NÃO quando head/tail recebe um arquivo direto
// como argumento (`head -30 arquivo.txt`, sem pipe): "Select-Object -First 30 arquivo.txt"
// não lê o arquivo (Select-Object não tem parâmetro posicional de path) — reproduzido ao vivo
// nesta máquina (30/07/2026): exit code 0, porém output="" (falha silenciosa, sem nenhum erro
// visível pro LLM/validador achar o problema). Precisa envolver em Get-Content explicitamente
// quando há um arquivo depois da flag; só cai no Select-Object "nu" quando não há.
export function translateHeadTailForPowerShell(command: string): string {
    // Forma com arquivo direto — captura o path e envolve em Get-Content. Roda ANTES da forma
    // "nua" abaixo (senão o path ficaria órfão depois de head/tail já ter virado Select-Object).
    // [^\s;&|]+ evita capturar o `; if ($?) { ... }` que translateChainOperatorsForPowerShell
    // já injetou antes deste fixup rodar (ver ordem de composição em wrapForWindowsPowerShell).
    let out = command
        .replace(/\bhead\s+-n\s*(\d+)\s+([^\s;&|]+)/gi, '(Get-Content $2 | Select-Object -First $1)')
        .replace(/\bhead\s+-(\d+)\s+([^\s;&|]+)/gi, '(Get-Content $2 | Select-Object -First $1)')
        .replace(/\btail\s+-n\s*(\d+)\s+([^\s;&|]+)/gi, '(Get-Content $2 | Select-Object -Last $1)')
        .replace(/\btail\s+-(\d+)\s+([^\s;&|]+)/gi, '(Get-Content $2 | Select-Object -Last $1)');
    // Forma via pipe (nada além da flag) — Select-Object já lê do pipe anterior sem precisar
    // de Get-Content.
    out = out
        .replace(/\bhead\s+-n\s*(\d+)/gi, 'Select-Object -First $1')
        .replace(/\bhead\s+-(\d+)\b/gi, 'Select-Object -First $1')
        .replace(/\btail\s+-n\s*(\d+)/gi, 'Select-Object -Last $1')
        .replace(/\btail\s+-(\d+)\b/gi, 'Select-Object -Last $1');
    return out;
}

// `wc -l` não tem alias no PowerShell e — diferente do que o comentário de
// POSIX_ONLY_NO_WIN_EQUIVALENT alerta para o conjunto em geral — NÃO pode depender de um
// wc.exe resolvido via PATH: reproduzido ao vivo em produção (newclaw-audit.log, 29/07/2026,
// goal_1785377727278_guufa) — a máquina de produção roda via Tarefa Agendada, cujo PATH não
// inclui os utilitários GNU do Git for Windows que um shell de desenvolvedor interativo tem
// (por isso o mesmo comando funciona num teste manual mas falha em produção). Só `-l`
// (contagem de linhas) é traduzido — único uso real observado neste projeto.
export function translateWcForPowerShell(command: string): string {
    let out = command.replace(/\bwc\s+-l\s+([^\s;&|]+)/gi, '(Get-Content $1 | Measure-Object -Line).Lines');
    out = out.replace(/\bwc\s+-l\b/gi, 'Measure-Object -Line | Select-Object -ExpandProperty Lines');
    return out;
}

/**
 * Decodifica um payload CLIXML (formato que o powershell.exe usa para serializar streams de
 * erro/warning/verbose quando roda -NonInteractive, sem host para renderizar como texto) em
 * texto plano legível. Sem isso, o LLM recebe "#< CLIXML\n<Objs ...>" como mensagem de erro
 * inteira — ilegível, então não consegue entender o que quebrou e repete o mesmo comando até
 * esgotar o retryBudget. Reproduzido ao vivo (auditoria 02/07 e 09/07): comandos com 'ls' e
 * 'pip ... | tail' voltaram como "#< CLIXML" bruto, e o GoalPlanner chegou a aprender "evitar
 * exec_command em PowerShell" como estratégia de replan — o tool inteiro ficou marcado como
 * não-confiável por causa de um erro que sempre foi só ilegibilidade.
 */
export function decodeClixmlError(output: string): string {
    if (!output.includes('#< CLIXML')) return output;
    // Cada <S S="Error"> é UMA LINHA do console PowerShell e já termina com _x000D__x000A_
    // (CRLF escapado) — decodificar sem trim por fragmento preserva as quebras de linha entre
    // eles; um trim por fragmento aqui colaria a última palavra de uma linha na primeira da
    // próxima (ex: "Verifique a" + "grafia" → "Verifique agrafia").
    const decodeEscapes = (s: string) => s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    const messages = [...output.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map(m => decodeEscapes(m[1]));
    if (messages.length === 0) return output;
    return messages.join('').trim();
}

/**
 * Encaminha o comando para powershell.exe via -EncodedCommand (Base64 UTF-16LE).
 * Evita o inferno de escaping de aspas entre cmd.exe (shell externo) e PowerShell
 * (shell alvo) — Base64 não precisa de escaping algum.
 *
 * $ProgressPreference = 'SilentlyContinue': sem host interativo (-NonInteractive), o
 * PowerShell não tem como desenhar uma barra de progresso — em vez de simplesmente omitir,
 * ele serializa o progress stream como CLIXML bruto na stdout (ex: "Preparando módulos para
 * primeiro uso"). Reproduzido ao vivo: mesmo um `Get-ChildItem` bem-sucedido vinha com
 * "#< CLIXML\n<Objs...>" anexado à saída, poluindo o resultado que volta pro LLM/validador.
 * Setar a preferência ANTES do comando real elimina esse stream na origem.
 *
 * [Console]::OutputEncoding / $OutputEncoding = UTF8: sem host interativo, o powershell.exe
 * escreve stdout redirecionado na code page legada do sistema (cp1252/850 em máquinas pt-BR),
 * não em UTF-8 — mas child_process.exec() decodifica o buffer capturado como UTF-8 (padrão do
 * Node). Qualquer caractere acentuado que o comando (ou um script que ele chama) imprima vira
 * bytes ilegíveis (ex: "não" -> "n?o") do lado do LLM. Reproduzido ao vivo em produção (log de
 * auditoria, 27/07/2026): um `exec_command` de diagnóstico que imprimia "ffmpeg não encontrado"
 * voltou como "ffmpeg n?o encontrado" — no mesmo goal, comandos vizinhos gerados pelo próprio
 * LLM evitavam acento de propósito ("nao disponivel" em vez de "não disponível"), sinal de que
 * o modelo já tinha "aprendido" a evitar acentos como contorno em vez da causa raiz ser
 * corrigida. Mesma classe de problema (mismatch de encoding entre o que o processo filho
 * escreve e o que o Node espera) já resolvida para Python via PYTHONIOENCODING/PYTHONUTF8
 * logo abaixo — aqui é o equivalente para quando o comando é encaminhado ao PowerShell.
 *
 * $PSDefaultParameterValues['Get-Content:Encoding'] = 'UTF8': o lado de ENTRADA do mesmo problema.
 * O Windows PowerShell 5.1 lê arquivo sem BOM como ANSI, então `Get-Content` de um arquivo UTF-8
 * (o que a ferramenta `write` e o Python com PYTHONUTF8 gravam) devolvia "â€” OperaÃ§Ãµes" ao LLM.
 * Reproduzido com este wrapper em 23/09/2026 e visto no log de auditoria do mesmo dia; o arquivo
 * estava correto, só a leitura estava errada. `-Encoding` explícito no comando continua valendo.
 * Custo aceito: um arquivo ANSI legado (ex.: CSV do Excel) aparece com "�" — o que o NewClaw
 * grava é UTF-8.
 */
export function wrapForWindowsPowerShell(command: string): string {
    const translated = translateWcForPowerShell(translateHeadTailForPowerShell(translateLsFlagsForPowerShell(translateDevNullForPowerShell(translateChainOperatorsForPowerShell(command)))));
    return comandoNoPowerShell(translated);
}

/**
 * O comando, sem nenhuma alteração, rodando no PowerShell indicado — só com o preparo de ambiente descrito acima (sem barra de
 * progresso, saída e leitura em UTF-8). É o que `wrapForWindowsPowerShell` faz depois das traduções, e o que o shell
 * declarado (ADR-026) usa sem elas.
 */
export function comandoNoPowerShell(command: string, executavel: 'powershell' | 'pwsh' = 'powershell'): string {
    const withoutProgressNoise = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; $PSDefaultParameterValues['Get-Content:Encoding'] = 'UTF8'; ${command}`;
    const encoded = Buffer.from(withoutProgressNoise, 'utf16le').toString('base64');
    return `${executavel} -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

/** O maior tamanho de linha que o Windows aceita: no cmd.exe, contando a chamada dele mesmo, e ao abrir um programa direto. O S568 confere os dois na máquina. */
const LINHA_DO_CMD = 8191;
const LINHA_DE_UM_PROGRAMA = 32766;

/** Quantos caracteres de comando cabem na chamada ao cmd.exe que o `spawn` monta com `shell: true`. */
export function maximoNoCmd(): number {
    return LINHA_DO_CMD - `${process.env.ComSpec || 'cmd.exe'} /d /s /c ""`.length;
}

/**
 * Um comando que não cabe no cmd.exe do Windows (ele recusa a linha inteira e nada roda).
 *
 * O PowerShell não precisa do cmd: chamado direto, com a MESMA linha, cabe quatro vezes mais. Codificado, um script ocupa 2,7
 * vezes o próprio tamanho, então pelo cmd só passavam uns 2.800 caracteres — caso real de 19/12/2026: um script de 85 linhas,
 * aprovado pelo usuário, voltou com "Linha de comando muito longa". Passar o script por arquivo não serve: medido em 25/12/2026,
 * um `return` depois de um comando que falhou terminava com código 0, e a falha chegaria ao agente como sucesso.
 *
 * Os outros shells não têm outro caminho com o mesmo efeito (num arquivo .cmd o `%` muda de sentido): volta o fato, com os números.
 */
export function comandoLongoNoWindows(command: string): { programa: string; argumentos: string[] } | { fato: string } | null {
    if (command.length <= maximoNoCmd()) return null;
    const doPowerShell = /^(?:powershell|pwsh) -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/.test(command);
    if (doPowerShell && command.length <= LINHA_DE_UM_PROGRAMA) {
        const [programa, ...argumentos] = command.split(' ');
        return { programa, argumentos };
    }
    const medida = doPowerShell
        ? `o script do PowerShell, codificado, ocupa ${command.length} caracteres e o Windows aceita no máximo ${LINHA_DE_UM_PROGRAMA}`
        : `o comando tem ${command.length} caracteres e o cmd.exe do Windows aceita no máximo ${maximoNoCmd()}`;
    return { fato: `[não executado: ${medida} numa linha de comando. Um texto grande cabe num arquivo (ferramenta write), e o comando passa a só executar esse arquivo.]` };
}

/**
 * ADR-026 (etapa 1): como o comando roda no shell DECLARADO por quem o escreveu — exatamente nele, sem tradução. `shellDoSpawn`
 * vai para o `spawn`: `true` é o shell padrão do sistema (cmd.exe no Windows, /bin/sh no Unix), um nome é o executável que
 * recebe o comando com `-c` (bash, zsh). PowerShell recebe o comando codificado, como no encaminhamento antigo.
 */
export function preparoDoShell(shell: ShellDeclaravel, command: string): { comando: string; shellDoSpawn: true | string } {
    switch (shell) {
        case 'powershell':
        case 'pwsh': return { comando: comandoNoPowerShell(command, shell), shellDoSpawn: true };
        case 'cmd': return { comando: command, shellDoSpawn: true };
        case 'sh': return { comando: command, shellDoSpawn: process.platform === 'win32' ? 'sh' : true };
        case 'bash':
        case 'zsh': return { comando: command, shellDoSpawn: shell };
    }
}

// ── Marp/pandoc — validação e auto-fix de comandos ──────────────────────────
// Movido de RiskAnalyzer.ts: essas checagens só rodavam quando isComplexPlan() no
// GoalExecutionLoop acionava o Q2 (>=3 steps, ou exec_command+write/send juntos). Um plano
// de 1 step só com "exec_command: marp arquivo.md" (o caso mais comum) pulava o Q2 inteiro e
// as correções nunca eram aplicadas — mesma classe de bug do PowerShell acima. exec_command.ts
// roda incondicionalmente pra toda chamada, então é o único lugar que garante a correção sempre.

/**
 * Detecta comandos marp/pandoc sem arquivo de entrada posicionado ANTES das flags.
 * Causa clássica do erro "waiting data from stdin stream" no marp — o processo FICA PRESO
 * esperando stdin até o timeout (60s) em vez de falhar rápido. Por isso este caso vira erro
 * imediato (fail-fast) em vez de auto-fix: não há como adivinhar qual arquivo o LLM queria.
 * Marp aceita apenas .md como entrada; pandoc aceita múltiplos formatos.
 *
 * Regra: o arquivo de entrada deve ser o primeiro argumento não-flag após o binário.
 * Ex correto:   marp entrada.md --no-stdin -o saida.html
 * Ex errado:    marp --no-stdin -o saida.html          (sem arquivo)
 *               marp --pdf slides.md                   (flag antes do arquivo)
 *               npx @marp-team/marp-cli -o output.html (sem arquivo .md)
 */
export function isMarpWithoutInputFile(command: string): boolean {
    if (!/\bmarp\b/.test(command)) return false;
    const tokens = command.trim().split(/\s+/);
    const marpIdx = tokens.findIndex(t => /^(npx|marp)$/.test(t));
    if (marpIdx < 0) return false;
    const start = tokens[marpIdx] === 'npx' ? marpIdx + 2 : marpIdx + 1;
    let beforeFirstFlag = true;
    for (const t of tokens.slice(start)) {
        if (t.startsWith('-')) { beforeFirstFlag = false; continue; }
        if (beforeFirstFlag && (t.endsWith('.md') || t.endsWith('.marp'))) return false;
    }
    return true; // sem arquivo .md antes de qualquer flag
}

/**
 * Detecta marp com arquivo de entrada mas sem --no-stdin.
 * Sem --no-stdin, marp bloqueia esperando stdin mesmo quando recebe um arquivo .md.
 * Deve ser verificado APÓS isMarpWithoutInputFile (que cobre o caso mais grave).
 */
export function isMarpWithoutNoStdin(command: string): boolean {
    if (!/\bmarp\b/.test(command)) return false;
    return !/--no-stdin/.test(command);
}

/**
 * Injeta --no-stdin APÓS o arquivo .md de entrada.
 * REGRA ABSOLUTA (pptx-generator SKILL.md §Passo 3): o arquivo deve preceder qualquer flag.
 * Correto:  marp entrada.md --no-stdin -o saida.pptx
 * ERRADO:   marp --no-stdin entrada.md -o saida.pptx
 */
export function addMarpNoStdin(command: string): string {
    return command.replace(/(\S+\.(?:md|marp))(\s|$)/, '$1 --no-stdin$2');
}

/** Mesma lógica para pandoc: requer arquivo de entrada antes das flags. */
export function isPandocWithoutInputFile(command: string): boolean {
    if (!/\bpandoc\b/.test(command)) return false;
    const tokens = command.trim().split(/\s+/);
    const pandocIdx = tokens.findIndex(t => /^pandoc$/.test(t));
    if (pandocIdx < 0) return false;
    const start = pandocIdx + 1;
    let beforeFirstFlag = true;
    for (const t of tokens.slice(start)) {
        if (t.startsWith('-')) { beforeFirstFlag = false; continue; }
        if (beforeFirstFlag && /\.(md|docx|tex|html|rst|odt|rtf)$/.test(t)) return false;
    }
    return true;
}

/**
 * Detecta pandoc com a flag --no-stdin (que é exclusiva do marp, não existe no pandoc).
 * O GoalPlanner pode generalizar incorretamente o fix de marp para pandoc.
 */
export function hasPandocInvalidNoStdin(command: string): boolean {
    return /\bpandoc\b/.test(command) && /--no-stdin/.test(command);
}

/** Remove --no-stdin do comando pandoc. */
export function removePandocNoStdin(command: string): string {
    return command.replace(/\s*--no-stdin\b/g, '').replace(/\s{2,}/g, ' ').trim();
}

// ── Pipeline de fixups (ARCH-023) ────────────────────────────────────────────
// As transformações de `command` que ANTES eram uma sequência de `if`s soltos dentro de
// execute() — ordem implícita, só documentada em comentário ("Roda por ÚLTIMO, depois de toda
// normalização de path acima"). Agora é uma lista explícita, ordenada, auditável sem precisar
// ler o corpo de execute() inteiro. Escopo consciente (não os ~12 "e tanto" citados no card):
// só as transformações que mutam `command` sequencialmente entram aqui — os 2 gates de
// validação que ABORTAM a execução com erro (isMarpWithoutInputFile, isPandocWithoutInputFile)
// continuam como `if`s diretos em execute(), porque não fazem parte de uma cadeia onde a ordem
// entre eles determina o resultado (cada um só decide "abortar ou não", independente do outro).
interface FixupContext {
    isSsh: boolean;
    /** ADR-026: o shell que quem escreveu o comando declarou; com ele, nada traduz nem encaminha o comando. */
    shellDeclarado?: ShellDeclaravel;
    /** Corresponde ao antigo `!workdir` — só reescreve prefixo relativo "workspace/" quando o
     *  cwd do processo É o workspaceDir (sem workdir customizado). */
    allowRelativeWorkspacePrefix: boolean;
}

interface CommandFixupStep {
    name: string;
    condition: (command: string, ctx: FixupContext) => boolean;
    transform: (command: string, ctx: FixupContext) => string;
    // Havia aqui um `logOnChange?: boolean`, que existia só para preservar a ausência histórica de
    // log em `remap_foreign_workspace_paths` — o que fazia dele a única substituição do sistema sem
    // rastro (Fase 0, débito 10). Removido na Sprint 029: com o log saindo por mudança real, nenhum
    // passo precisa de isenção, e um campo sem consumidor seria pior que nenhum.
}

// Ordem = ordem real de aplicação em execute() (ver os 2 pontos de chamada de applyFixup() mais
// abaixo — não um `for` batelado, de propósito: os 2 gates de validação (isMarpWithoutInputFile,
// isPandocWithoutInputFile) precisam continuar INTERCALADOS entre os fixups, exatamente como já
// eram, e `wrap_powershell` precisa continuar sendo o ÚLTIMO fixup aplicado, depois que
// `buscaQueDaOCodigo` já leu o comando original (grep/rg/find) — se rodasse mais cedo,
// `buscaQueDaOCodigo` veria o comando já embrulhado em PowerShell/Base64 e nunca mais
// reconheceria os binários originais). A lista existe para dar UMA fonte nomeada, legível e
// testável do que cada fixup faz — não para forçar todos a rodar num loop só, o que exigiria
// quebrar a interleaving com os gates ou arriscar essa regressão de `buscaQueDaOCodigo`.
const COMMAND_FIXUP_PIPELINE: CommandFixupStep[] = [
    {
        name: 'remap_foreign_workspace_paths',
        condition: () => true,
        transform: (command, ctx) => remapForeignWorkspacePaths(command, ctx.allowRelativeWorkspacePrefix),
    },
    {
        name: 'add_marp_no_stdin',
        condition: (command) => isMarpWithoutNoStdin(command),
        transform: (command) => addMarpNoStdin(command),
    },
    {
        name: 'remove_pandoc_no_stdin',
        condition: (command) => hasPandocInvalidNoStdin(command),
        transform: (command) => removePandocNoStdin(command),
    },
    {
        // Roda por último, depois de toda normalização de path acima — o comando final (já com
        // paths corrigidos) é o que vira Base64, não o texto original ainda com paths errados.
        // Não se aplica a ssh:// — o shell remoto não é necessariamente Windows.
        name: 'wrap_powershell',
        condition: (command, ctx) => !ctx.isSsh && !ctx.shellDeclarado && process.platform === 'win32' && needsPowerShellWrap(command),
        transform: (command) => wrapForWindowsPowerShell(command),
    },
];

function applyFixup(stepName: string, command: string, ctx: FixupContext): string {
    const step = COMMAND_FIXUP_PIPELINE.find(s => s.name === stepName);
    if (!step || !step.condition(command, ctx)) return command;
    const next = step.transform(command, ctx);
    // Registra quando o comando REALMENTE mudou — que é o que `logOnChange` sempre prometeu pelo
    // nome, e não o que fazia: antes bastava a `condition` passar. A diferença só aparecia em
    // `remap_foreign_workspace_paths`, cuja condição é `() => true`; para os demais, condição
    // satisfeita já implicava reescrita.
    //
    // É essa correção que tira do sistema a sua única substituição sem rastro: o comando que o
    // modelo pediu era reescrito em silêncio, e nada no log dizia que houve troca. Não é
    // preferência de observabilidade — é a diferença entre depurar e adivinhar.
    if (next !== command) {
        log.info(`[AUTO-FIX] fix=${step.name} original="${trechoSemCredenciais(command, 120)}"`);
    }
    return next;
}

/** Os shells medidos, com a versão quando a sonda a respondeu (ex.: "cmd, powershell 5.1.26100"). */
function descreverShellsMedidos(): string {
    const f = fatosDoAmbiente();
    const lista = shellsDisponiveis(f).map(sh => {
        const versao = f.medidos?.[sh];
        return versao ? `${sh} ${versao}` : sh;
    });
    return lista.join(', ') || 'nenhum';
}

export class ExecCommandTool implements ToolExecutor {
    name = 'exec_command';
    description = 'Execute shell commands. Workspace como cwd padrão. Suporta ssh://host/command para remoto. O comando roda enquanto trabalha (saída, CPU ou disco/rede); é encerrado se ficar parado, sem nenhum sinal, pela tolerância (padrão 30 s). A entrada do teclado é fechada. A saída inteira já fica guardada para o read_document ler depois: não precisa gravá-la em arquivo (`>`, `tee`) só para isso.';
    // Getter: a lista de shells vem da medição do ambiente, que termina depois de a ferramenta ser registrada (CapabilityRegistry).
    get parameters() { return {
        type: 'object',
        properties: {
            command: { type: 'string', description: 'Shell command. Use ssh://HOST/cmd para execução remota' },
            shell: { type: 'string', description: `O shell em que você ESCREVEU o comando: ele roda exatamente nele, sem tradução. Medidos nesta máquina: ${descreverShellsMedidos()}. Sem este campo, o comportamento antigo: no Windows, comando com cmdlet do PowerShell ou utilitário Unix é traduzido e encaminhado ao powershell.exe; o resto roda no shell padrão. Não vale para ssh://.` },
            tolerancia_sem_atividade: { type: 'number', description: `Segundos SEM NENHUM sinal de atividade (saída, CPU, disco/rede) até o comando ser considerado parado e encerrado (padrão: ${TOLERANCIA_PADRAO_S}). Aumente quando souber que haverá espera longa sem atividade.` },
            timeout: { type: 'number', description: 'Teto opcional em ms, mesmo com o comando trabalhando (sem ele: não há teto — só a tolerância sem atividade). Ao passar dele, o comando é encerrado junto com os processos que abriu.' },
            workdir: { type: 'string', description: 'Diretório de trabalho (padrão: workspace)' },
            acompanhar: { type: 'number', description: 'Número de um comando que segue em segundo plano (o "nº" devolvido quando ele não terminou a tempo). Com ele, "command" é dispensado.' },
            acao: { type: 'string', enum: ['consultar', 'aguardar', 'encerrar'], description: 'Com "acompanhar": consultar (estado e saída até agora), aguardar (espera mais um pouco pelo fim) ou encerrar (encerra o comando e o que ele abriu).' }
        },
        required: []
    }; }

    /** Trocar ou dispensar a chave de um servidor é decisão da pessoa, em todos os modos (ADR-005 §14). */
    confirmacaoDoDono(args: Record<string, unknown>): ConfirmacaoDoDono | null {
        const comando = String(args.command ?? '');
        if (!mudaConfiancaDeHost(comando) || isReadOnlyExecCommand(this.name, args)) return null;
        return confirmacaoDaTrocaDeChave(comando.match(/^ssh:\/\/([a-zA-Z0-9_-]+)\//)?.[1] ?? 'a máquina do NewClaw');
    }

    async execute(args: Record<string, any>): Promise<ToolResult> {
        let command = args.command as string;
        // Teto: só o pedido explícito do agente. ADR-027: sem ele, não há teto de duração — quem encerra um comando é a
        // tolerância sem atividade (travado), o "Parar" ou o agente (acompanhar/encerrar). Antes: o que restava ao objetivo,
        // ou 30 min fora dele.
        const timeout = Number(args.timeout) > 0 ? Number(args.timeout) : undefined;
        const toleranciaS = Number(args.tolerancia_sem_atividade) > 0 ? Number(args.tolerancia_sem_atividade) : TOLERANCIA_PADRAO_S;
        const workdir = args.workdir as string;

        if (args.acompanhar !== undefined && args.acompanhar !== null && args.acompanhar !== '') {
            return acompanharProcesso(Number(args.acompanhar), String(args.acao || 'consultar'));
        }
        if (!command) {
            return { success: false, output: '', error: 'Command not provided' };
        }

        // Block destructive commands
        if (isDestructive(command)) {
            return { success: false, output: '', error: 'Comando destrutivo bloqueado por segurança' };
        }

        // Handle SSH remote execution: ssh://host/command
        const isSsh = command.startsWith('ssh://');

        // ADR-026 (etapa 1): o shell declarado por quem escreveu o comando. Só um dos MEDIDOS nesta máquina; fora deles, o fato
        // volta ao agente em vez de o código escolher outro.
        const shellPedido = shellPedidoEm(args.shell);
        const disponiveis = shellsDisponiveis();
        let shellDeclarado: ShellDeclaravel | undefined;
        if (shellPedido) {
            if (isSsh) {
                return { success: false, output: '', error: 'O parâmetro shell vale para comandos desta máquina; num ssh:// o shell é o da máquina remota. Tire o shell ou o ssh://.' };
            }
            if (!(disponiveis as string[]).includes(shellPedido)) {
                return { success: false, output: '', error: `O shell "${shellPedido}" não está entre os medidos nesta máquina (${disponiveis.join(', ') || 'nenhum medido'}). O comando não foi executado.` };
            }
            shellDeclarado = shellPedido as ShellDeclaravel;
        }
        log.info(`[EXEC-SHELL] declarado=${shellDeclarado ?? 'nenhum'} medido=${disponiveis.join(',') || 'nenhum'}${isSsh ? ' remoto=ssh' : ''}`);
        if (isSsh) {
            const match = command.match(/^ssh:\/\/([a-zA-Z0-9_-]+)\/(.*)/);
            if (!match) {
                return { success: false, output: '', error: 'Formato SSH inválido. Use: ssh://host/command' };
            }
            const hostAlias = match[1];
            const remoteCmd = match[2];
            const sshTarget = resolveHost(hostAlias);
            // Aspas simples impedem TODA expansão de shell local ($(), backticks, $VAR).
            // Aspas duplas só escapavam ", mas $() continuava sendo interpretado localmente.
            // Se remoteCmd contém ', usamos o idioma '"'"' para escape dentro de single-quote.
            const escapedCmd = remoteCmd.replace(/'/g, "'\\''");
            command = `ssh -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new ${sshTarget} '${escapedCmd}'`;
        }

        // ── Path Resolution ──
        const workspaceDir = path.resolve(process.env.WORKSPACE_DIR || path.join(process.cwd(), 'workspace'));

        // Se workdir for absoluto, resolve em relação ao root; se relativo, em relação ao workspace
        // workdir relativo é a partir do workspace — "workspace" ou "workspace\x" (o modelo pensando a partir da raiz do
        // NewClaw) não pode virar workspace\workspace\x (ver semPrefixoDoWorkspace).
        const effectiveWorkdir = workdir ? path.resolve(workspaceDir, semPrefixoDoWorkspace(workdir)) : workspaceDir;

        // Normaliza referências a um "workspace" de outra instalação (ex: o GoalPlanner gerou
        // "python /home/<user>/<repo>/workspace/script.py" copiando um path de outra máquina)
        // delegando para resolvePath() — mesma implementação usada por read/write/list_workspace.
        // "workspace/" relativo só é reescrito quando NÃO há workdir customizado (cwd já é o
        // workspaceDir nesse caso — com workdir custom, "workspace/foo" deve continuar relativo
        // a ele, não virar um path absoluto pra raiz do workspace).
        const fixupCtx: FixupContext = { isSsh, allowRelativeWorkspacePrefix: !workdir, shellDeclarado };
        command = applyFixup('remap_foreign_workspace_paths', command, fixupCtx);

        // marp/pandoc: falha rápido quando não há arquivo de entrada (evita ficar preso
        // esperando stdin até o timeout), e corrige automaticamente a flag --no-stdin
        // (obrigatória no marp, inválida no pandoc — LLM às vezes generaliza errado entre os dois).
        if (isMarpWithoutInputFile(command)) {
            return {
                success: false, output: '',
                error: 'marp invocado sem arquivo .md de entrada antes das flags — isso trava esperando stdin. ' +
                       'Formato correto: marp entrada.md --no-stdin -o saida.html',
            };
        }
        command = applyFixup('add_marp_no_stdin', command, fixupCtx);
        if (isPandocWithoutInputFile(command)) {
            return {
                success: false, output: '',
                error: 'pandoc invocado sem arquivo de entrada antes das flags. ' +
                       'Formato correto: pandoc entrada.md -o saida.html',
            };
        }
        command = applyFixup('remove_pandoc_no_stdin', command, fixupCtx);

        // windowsHide evita que cada comando abra uma janela de console visível no Windows —
        // o processo do bot roda sem console próprio (PM2/Tarefa Agendada), então sem essa
        // flag o Windows aloca uma janela nova a cada chamada, piscando na tela do usuário.
        const execOptions: { cwd?: string; windowsHide: boolean; env: NodeJS.ProcessEnv } =
            { windowsHide: true, env: { ...process.env } };
        execOptions.cwd = effectiveWorkdir;

        // Windows: processos lançados via Tarefa Agendada/serviço/PM2 (autostart em background,
        // sem shell interativo) às vezes herdam um env sem SystemRoot/SystemDrive/ComSpec, ou
        // com a chave PATH em outra capitalização — o objeto plano `{ ...process.env }` acima
        // perde a semântica case-insensitive que o Windows dá a process.env nativamente. Sem
        // esses valores, o spawn do PRÓPRIO cmd.exe falha com "spawn ...cmd.exe ENOENT" mesmo
        // com o binário existindo em disco no caminho exato reportado — o erro não aponta pra
        // causa real (env, não o arquivo). Reproduzido ao vivo em produção 29-30/07/2026
        // (goal_1785377727278_guufa, newclaw-audit.log): bloqueou um step válido e custou 2
        // replans extras num goal que já ia estourar o teto de 10min do dashboard web. Fix
        // originalmente escrito em 14/07/2026 (branch investigation/tool-dedup-loop, nunca
        // mergeada) — portado aqui, guardado por platform, sem efeito em Linux/macOS.
        if (process.platform === 'win32') {
            const env = execOptions.env;
            const envKeys = Object.keys(env);
            const pathKey = envKeys.find(k => k.toLowerCase() === 'path');
            if (pathKey && pathKey !== 'PATH') {
                env.PATH = env[pathKey];
                delete env[pathKey];
            }
            if (!env.SystemRoot) env.SystemRoot = process.env.SystemRoot || 'C:\\Windows';
            if (!env.SystemDrive) env.SystemDrive = process.env.SystemDrive || 'C:';
            if (!env.ComSpec) env.ComSpec = process.env.ComSpec || 'C:\\Windows\\system32\\cmd.exe';
        }

        // cwd inexistente derruba o spawn do shell com ENOENT no Windows (CreateProcess não
        // distingue "cwd não existe" de "executável não existe" — o erro sempre aponta pro
        // shell). Garantir que o diretório existe antes do spawn evita esse falso-diagnóstico;
        // fallback para o workspace raiz (que sempre existe) se a criação falhar.
        if (execOptions.cwd && !fs.existsSync(execOptions.cwd)) {
            try {
                fs.mkdirSync(execOptions.cwd, { recursive: true });
            } catch {
                log.warn(`[CWD-FALLBACK] workdir "${execOptions.cwd}" não existe e não pôde ser criado — usando workspace raiz`);
                execOptions.cwd = workspaceDir;
            }
        }

        // Scripts Python gerados pelo LLM usam print() com emojis/box-drawing (✅, 📊, ─...) por
        // hábito estilístico — o modelo foi treinado majoritariamente em ambientes Linux/macOS,
        // onde stdout já é UTF-8 por padrão. Quando o stdout é redirecionado (sempre o caso aqui,
        // via child_process.exec — nunca é um console real), o Python no Windows cai para a code
        // page legada (cp1252/mbcs) em vez de UTF-8, e QUALQUER caractere fora do cp1252 num
        // print() derruba o script inteiro com UnicodeEncodeError. Reproduzido ao vivo 5x em
        // produção ao longo de dias diferentes (30/06, 02/07, 05/07 x2, 09/07) — sempre o mesmo
        // erro, sempre scripts e emojis diferentes, porque a causa nunca foi o conteúdo do script
        // e sim o ambiente de execução. PYTHONIOENCODING/PYTHONUTF8 forçam UTF-8
        // incondicionalmente (não fazem nada em processos não-Python), eliminando a classe
        // inteira sem depender do LLM lembrar de evitar emoji em cada script novo que gerar.
        execOptions.env.PYTHONIOENCODING = 'utf-8';
        execOptions.env.PYTHONUTF8 = '1';

        // Comandos de busca retornam exit code 1 quando não há resultados — isso é um
        // resultado válido ("nenhum match"), não um erro. grep, rg, findstr etc.
        const busca = buscaQueDaOCodigo(command.replace(/^ssh[^\s]+\s+/, ''));
        const notaDaBusca = comoOFindstrProcurou(command);

        // Encaminha cmdlets PowerShell para powershell.exe quando o processo local é Windows.
        // Roda por ÚLTIMO, depois de toda normalização de path acima — o comando final (já com
        // paths corrigidos) é o que vira Base64, não o texto original ainda com paths errados.
        // Não se aplica a ssh:// — o shell remoto não é necessariamente Windows, e o cmdlet
        // ali dentro pertence ao ambiente remoto, não a este processo local.
        // process.platform é sempre conhecido de forma síncrona, sem depender de nenhum probe
        // cacheado — diferente de uma versão anterior deste fix que vivia no RiskAnalyzer e só
        // rodava para planos "complexos" (isComplexPlan(): >=3 steps, ou exec_command+write/send
        // juntos). Um plano de 1 step só com exec_command — o caso mais comum — pulava essa
        // análise inteira e o fix nunca era aplicado.
        // Codificado, o comando é ilegível: quem precisa mostrá-lo ao agente usa este. Mascarado antes do corte, como a saída.
        const escrito = mascararSegredos(command);
        const comandoLegivel = escrito.length > 500 ? `${escrito.slice(0, 500)}… (${escrito.length} caracteres)` : escrito;
        command = applyFixup('wrap_powershell', command, fixupCtx);
        // ADR-026: shell declarado → o comando vai exatamente para ele (o encaminhamento acima não se aplica).
        let shellDoSpawn: true | string = true;
        if (shellDeclarado) {
            const preparo = preparoDoShell(shellDeclarado, command);
            command = preparo.comando;
            shellDoSpawn = preparo.shellDoSpawn;
        }
        const longo = process.platform === 'win32' && shellDoSpawn === true ? comandoLongoNoWindows(command) : null;
        if (longo) log.info(`[EXEC-LINHA-LONGA] ${command.length} caracteres (cmd.exe aceita ${maximoNoCmd()}): ${'fato' in longo ? 'não executado' : `${longo.programa} chamado direto`}`);
        if (longo && 'fato' in longo) return { success: false, output: longo.fato, error: longo.fato };

        // O prazo é controlado AQUI, não pelo `timeout` do exec: o do Node mata só o shell (cmd.exe / sh) e deixa os filhos
        // vivos — medido no Windows (16/10/2026: `ping` continuou rodando depois do shell morto; o `npm install` do teste
        // real seguiu escrevendo em node_modules enquanto o planejador já tentava outra coisa). Aqui a árvore inteira cai.
        // `spawn` com shell, e não `exec`: é o que o `exec` faz por dentro, mas o `exec` NÃO repassa `detached` — medido no
        // Linux (VPS e CI, Node 22/24): o shell ficava no grupo do NewClaw, o sinal ao grupo dava ESRCH e o neto seguia vivo.
        const t0 = Date.now();
        let emSegundoPlano = false;
        let encerradoPeloAgente = false;
        let acesso: { saida: () => string; ultimoSinal: () => number; pid?: number; encerrar: () => void } | undefined;
        const fim: Promise<ToolResult> = (async (): Promise<ToolResult> => {
        // Uma busca que não achou nada sai com 1 e não é falha: o código vai junto com o resultado.
        let codigoDeSaida = 0;
        try {
            const output = await new Promise<string>((resolve, reject) => {
                // Entrada FECHADA (ADR-023): o exec_command não tem como digitar nada, então uma entrada aberta e vazia só servia
                // para o programa que pergunta algo ficar esperando para sempre. Fechada, ele recebe "fim da entrada" e termina
                // na hora — medido nos dois sistemas: node, python, `set /p`, `Read-Host` e `read` em 0–2 s, contra travar.
                const opcoes: SpawnOptions = { ...execOptions, stdio: ['ignore', 'pipe', 'pipe'], ...(process.platform === 'win32' ? {} : { detached: true }) };
                const filho = longo ? spawn(longo.programa, longo.argumentos, opcoes) : spawn(command, { ...opcoes, shell: shellDoSpawn });
                const saidaPadrao: Buffer[] = [];
                const saidaDeErro: Buffer[] = [];
                let bytes = 0;
                let estourouSaida = false;
                const guardar = (destino: Buffer[]) => (b: Buffer) => {
                    if (estourouSaida) return;
                    destino.push(b);
                    bytes += b.length;
                    if (bytes > MAX_SAIDA_BYTES) {
                        // Mesmo teto que o `exec` tinha (1 MB): acima disso o comando é encerrado — agora com a árvore e o fato.
                        estourouSaida = true;
                        log.warn(`[EXEC-SAIDA] saída passou de ${MAX_SAIDA_BYTES} bytes — encerrando a árvore do processo pid=${filho.pid}`);
                        encerrarArvore(filho.pid);
                    }
                };
                filho.stdout?.on('data', guardar(saidaPadrao));
                filho.stderr?.on('data', guardar(saidaDeErro));
                // Mesma composição de antes: a saída padrão e, depois, a de erro (é nela que vem o CLIXML do PowerShell).
                // Cada fluxo é lido inteiro (um caractere de vários bytes pode chegar partido entre dois pedaços).
                // ssh://: a saída vem de OUTRA máquina — a página medida é a do console local, não vale para ela.
                const pagina = isSsh ? undefined : fatosDoAmbiente().paginaDoConsole;
                const saidaAteAgora = () => decodeClixmlError(decodificarSaidaDoConsole(Buffer.concat(saidaPadrao), pagina) + decodificarSaidaDoConsole(Buffer.concat(saidaDeErro), pagina));

                let encerrado = false;
                let estourouPrazo = false;
                let parado = false;
                let fonteDaAtividade = '';
                // Fato, não palpite: quem interrompeu foi o NewClaw, por tempo — a saída é só o que saiu até ali. Sem isto a
                // falha aparecia só com os avisos do programa e o planejador concluía "aviso tomado por erro" (teste real
                // 16/10/2026: npm install cortado em 60 s, saída = avisos de "deprecated" + "[exit code: unknown]").
                // O fato vem PRIMEIRO: a saída é cortada em 16 mil caracteres e ele não pode ser o pedaço que some.
                const rejeitarComFato = (fato: string, extra: { prazoEsgotado?: true } = {}) => {
                    if (encerrado) return;
                    encerrado = true;
                    pararRelogios();
                    const saida = saidaAteAgora().trim();
                    reject(Object.assign(new Error(fato), {
                        ...extra,
                        combinedOutput: saida ? `${fato}\n${finalDaSaida('Saída até a interrupção', saida, 12_000)}` : fato,
                        ...(saida ? { saidaInterrompida: `${fato}\nSaída até a interrupção:\n${saida}` } : {}),
                    }));
                };
                const fatoDoPrazo = () => `[interrompido pelo NewClaw: o comando passou do limite de ${timeout} ms do exec_command ` +
                    `(${Math.round((Date.now() - t0) / 1000)} s decorridos) e foi encerrado junto com os processos que abriu; ` +
                    'o comando NÃO terminou. O limite é o parâmetro "timeout" do exec_command.]';
                let cancelado = false;
                const fatoDoCancelamento = () => `[interrompido pelo NewClaw: o usuário cancelou o pedido ("Parar") e o comando foi ` +
                    `encerrado junto com os processos que abriu, após ${Math.round((Date.now() - t0) / 1000)} s; o comando NÃO terminou.]`;
                const fatoDaSaida = `[interrompido pelo NewClaw: a saída do comando passou de ${MAX_SAIDA_BYTES} bytes e ele foi ` +
                    `encerrado junto com os processos que abriu; o comando NÃO terminou. Reduza a saída (filtre, ou grave num arquivo e leia um trecho).]`;

                filho.on('error', (err) => {
                    // Falha ao criar o processo (ex.: ENOENT do shell): mesma forma de antes — mensagem do erro, sem código de saída.
                    if (encerrado) return;
                    encerrado = true;
                    pararRelogios();
                    reject(Object.assign(err, { combinedOutput: (saidaAteAgora().trim() || err.message) }));
                });
                const fatoParado = () => `[interrompido pelo NewClaw: o comando ficou ${toleranciaS} s SEM NENHUM sinal de atividade ` +
                    `(${fonteDaAtividade}) e foi encerrado junto com os processos que abriu; o comando NÃO terminou ` +
                    `(${Math.round((Date.now() - t0) / 1000)} s no total). Se ele precisa esperar sem atividade, aumente o parâmetro ` +
                    `"tolerancia_sem_atividade" do exec_command.]`;
                const fatoDoEncerramentoPedido = () => `[encerrado a pedido do agente (acompanhar/encerrar) após ${Math.round((Date.now() - t0) / 1000)} s, junto com os processos que abriu; o comando NÃO terminou.]`;
                filho.on('close', (code, signal) => {
                    if (encerradoPeloAgente) { rejeitarComFato(fatoDoEncerramentoPedido()); return; }
                    if (cancelado) { rejeitarComFato(fatoDoCancelamento()); return; }
                    if (estourouPrazo) { rejeitarComFato(fatoDoPrazo(), { prazoEsgotado: true }); return; }
                    if (parado) { rejeitarComFato(fatoParado()); return; }
                    if (estourouSaida) { rejeitarComFato(fatoDaSaida); return; }
                    if (encerrado) return;
                    encerrado = true;
                    pararRelogios();
                    const combined = saidaAteAgora();
                    if (code === 0) { resolve(combined); return; }
                    const exitCode: number | string = code ?? (signal ? `sinal ${signal}` : 'unknown');
                    // Exit code 1 em comandos de busca = "nenhum resultado encontrado" (válido).
                    // Apenas exit code 2+ indica erro real no grep/rg/find. Só quando nada foi escrito: `find` sai com 1 por
                    // uma pasta sem permissão e mesmo assim lista o que achou, e a lista não pode sumir.
                    if (busca && exitCode === 1) {
                        codigoDeSaida = 1;
                        if (!combined.trim()) { resolve('Nenhum resultado encontrado.'); return; }
                        if (busca === 'só ela' && saidaPadrao.some(b => b.length > 0)) { resolve(`${combined}\n[exit code: 1]`); return; }
                    }
                    // Non-zero exit is a failure — reject so the caller sees success: false.
                    // Preserve stdout/stderr in combinedOutput so GoalEvaluator can classify it.
                    // exitCode também propagado como dado estruturado (ToolResult.exitCode) —
                    // GoalEvaluator não precisa mais fazer regex sobre "[exit code: N]" no texto.
                    const fullOutput = (combined.trim() || `O comando não escreveu nada na saída: ${comandoLegivel}`) + `
[exit code: ${exitCode}]`;
                    reject(Object.assign(new Error(fullOutput), {
                        combinedOutput: fullOutput.trim(),
                        exitCode: typeof exitCode === 'number' ? exitCode : undefined,
                    }));
                });
                // Só existe quando o agente pediu um teto (ADR-027).
                const relogio = timeout === undefined ? undefined : setTimeout(() => {
                    estourouPrazo = true;
                    log.warn(`[EXEC-PRAZO] limite de ${timeout} ms atingido — encerrando a árvore do processo pid=${filho.pid}`);
                    encerrarArvore(filho.pid);
                    // Se algo da árvore escapou e segura a saída aberta, o retorno não fica preso esperando por ela.
                    setTimeout(() => rejeitarComFato(fatoDoPrazo(), { prazoEsgotado: true }), 5000).unref();
                }, timeout);

                // "Ainda está trabalhando?" (ADR-023): a cada segundo, a árvore do comando produziu saída, OU usou CPU, OU leu/
                // escreveu (disco, rede)? Qualquer um é progresso. Só depois de `toleranciaS` seguidos sem NENHUM, ele é tido
                // como parado. Sem amostrador na plataforma (ou falha dele), só a saída conta — e o fato diz isso.
                const amostrador = amostradorDaPlataforma();
                let ultimoSinal = Date.now();
                let bytesVistos = 0;
                let anterior: AmostraDeAtividade | null = null;
                let amostrando = false;
                const vigia = setInterval(async () => {
                    if (encerrado || estourouPrazo || parado || amostrando || !filho.pid) return;
                    amostrando = true;
                    try {
                        const agora = Date.now();
                        let sinal = bytes !== bytesVistos;
                        bytesVistos = bytes;
                        const a = await amostrador.amostrar(filho.pid);
                        fonteDaAtividade = a ? `saída e ${amostrador.fonte}` : 'só a saída do comando pôde ser observada nesta plataforma';
                        // Primeira medição: ainda não há com o que comparar — a contagem de "parado" começa AQUI, não no início do
                        // comando (no Windows o amostrador leva alguns segundos para ficar pronto; sem isto, um cálculo calado era
                        // cortado antes da primeira comparação — achado pelo S420).
                        if (a && !anterior) { anterior = a; ultimoSinal = agora; return; }
                        if (a && anterior && (a.cpuMs - anterior.cpuMs >= CPU_MINIMA_MS || a.ioBytes - anterior.ioBytes >= IO_MINIMA_BYTES)) sinal = true;
                        if (a) anterior = a;
                        if (sinal) { ultimoSinal = agora; return; }
                        if (agora - ultimoSinal >= toleranciaS * 1000 && !encerrado && emSegundoPlano) {
                            // ADR-025: em segundo plano, "sem sinal" é FATO para quem acompanha (consultar mostra há quanto
                            // tempo), não motivo para encerrar sozinho. Teto, "Parar" e encerrar continuam valendo.
                            return;
                        }
                        if (agora - ultimoSinal >= toleranciaS * 1000 && !encerrado) {
                            parado = true;
                            log.warn(`[EXEC-PARADO] ${toleranciaS} s sem nenhum sinal (${fonteDaAtividade}) — encerrando a árvore do processo pid=${filho.pid} após ${Math.round((agora - t0) / 1000)} s`);
                            encerrarArvore(filho.pid);
                            setTimeout(() => rejeitarComFato(fatoParado()), 5000).unref();
                        }
                    } finally { amostrando = false; }
                }, 1000);
                // "Parar" do usuário: o comando cai na hora, com a árvore — antes só as chamadas ao modelo ouviam o sinal do turno.
                const sinal = sinalDoTurno();
                const aoCancelar = () => {
                    if (encerrado || cancelado) return;
                    cancelado = true;
                    log.warn(`[EXEC-CANCELADO] pedido cancelado pelo usuário — encerrando a árvore do processo pid=${filho.pid}`);
                    encerrarArvore(filho.pid);
                    setTimeout(() => rejeitarComFato(fatoDoCancelamento()), 5000).unref();
                };
                if (sinal?.aborted) aoCancelar(); else sinal?.addEventListener('abort', aoCancelar, { once: true });
                function pararRelogios(): void { clearTimeout(relogio); clearInterval(vigia); sinal?.removeEventListener('abort', aoCancelar); }
                acesso = {
                    saida: saidaAteAgora, ultimoSinal: () => ultimoSinal, pid: filho.pid,
                    encerrar: () => {
                        if (encerrado || encerradoPeloAgente) return;
                        encerradoPeloAgente = true;
                        log.warn(`[EXEC-ENCERRAR] encerrado a pedido do agente — árvore do processo pid=${filho.pid}`);
                        encerrarArvore(filho.pid);
                        setTimeout(() => rejeitarComFato(fatoDoEncerramentoPedido()), 5000).unref();
                    },
                };
            });

            // Contrato de artefato (docs/sprints-r1-r7-2026-07-13/REVISAO_ARQUITETURAL_SPRINT_R7_2026-07-13.md): scripts
            // podem declarar o(s) arquivo(s) que produziram via linha "ARTIFACT: <path>" no
            // stdout — declarativo (opt-in do script), nunca varredura do workspace. Cada
            // declaração é verificada contra o disco antes de virar evidência confiável.
            const artifactPaths = extractVerifiedArtifacts(output, (raw) => resolvePath(raw));

            const saida = saidaParaOAgente(output.trim());
            return {
                success: true,
                ...saida,
                ...(notaDaBusca ? { output: `${saida.output}\n${notaDaBusca}` } : {}),
                ...(artifactPaths.length > 0 ? { artifactPaths } : {}),
                exitCode: codigoDeSaida,
            };
        } catch (err) {
            const e = err as NodeJS.ErrnoException & { combinedOutput?: string; exitCode?: number; prazoEsgotado?: true; saidaInterrompida?: string };
            const { output: msg, textoInteiro } = saidaParaOAgente(e.combinedOutput || errorMessage(err));
            return {
                success: false, output: msg, error: msg,
                ...(e.saidaInterrompida ? { textoInteiro: { texto: e.saidaInterrompida, incompleto: true as const } } : textoInteiro ? { textoInteiro } : {}),
                ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
                // O teto pedido estourou: fato estruturado para quem classifica a falha (ADR-056, seção 8).
                ...(e.prazoEsgotado ? { prazoEsgotado: true as const } : {}),
            };
        }
        })();

        // ADR-028: para o recibo do objetivo. Sem PID o processo nem começou; só leitura não muda nada.
        const comExecucao = (res: ToolResult): ToolResult => {
            if (acesso?.pid === undefined || !podeMudarOAmbiente('exec_command', args)) return res;
            const fimDele = res.processoEmAndamento !== undefined ? 'foi para segundo plano' : res.success ? ''
                : res.exitCode !== undefined ? `terminou com código ${res.exitCode}` : 'interrompido antes do fim';
            return { ...res, execucao: linhaDaExecucao('Comando', String(args.command ?? ''), fimDele) };
        };

        // ADR-025: o comando fica no registro (o resultado de quem terminou continua disponível para "acompanhar").
        const reg = acesso
            ? registroDeProcessos.registrar({ comando: command, inicio: t0, pid: acesso.pid, saida: acesso.saida, ultimoSinal: acesso.ultimoSinal, fim, encerrar: acesso.encerrar })
            : undefined;
        const espera = esperaAntesDoSegundoPlanoMs();
        if (reg && segundoPlanoLigado() && !aguardarComandos()) {
            let relogioDaEspera: NodeJS.Timeout | undefined;
            const aTempo = await Promise.race([fim, new Promise<null>(r => { relogioDaEspera = setTimeout(() => r(null), espera); })]);
            if (relogioDaEspera) clearTimeout(relogioDaEspera);
            if (aTempo) { registroDeProcessos.remover(reg.numero); return comExecucao(aTempo); }
            emSegundoPlano = true;
            log.info(`[EXEC-SEGUNDO-PLANO] nº ${reg.numero} segue rodando após ${Math.round(espera / 1000)} s — pid=${reg.pid} comando="${trechoSemCredenciais(command, 120)}"`);
            return comExecucao(estadoDoProcesso(reg, 'segue rodando em segundo plano'));
        }
        const r = await fim;
        if (reg) registroDeProcessos.remover(reg.numero);
        if (reg && !segundoPlanoLigado() && Date.now() - t0 > espera) {
            log.info(`[EXEC-SEGUNDO-PLANO-SOMBRA] este comando TERIA ido para segundo plano após ${Math.round(espera / 1000)} s (rodou ${Math.round((Date.now() - t0) / 1000)} s; EXEC_EM_SEGUNDO_PLANO desligado)`);
        }
        return comExecucao(r);
    }
}

/** O estado de um comando em segundo plano, como o agente o vê: fatos e como acompanhar. */
function estadoDoProcesso(reg: ProcessoRegistrado, situacao: string): ToolResult {
    const agora = Date.now();
    const saida = reg.saida().trim();
    const fato = `[nº ${reg.numero} — ${situacao}: rodando há ${Math.round((agora - reg.inicio) / 1000)} s; último sinal de atividade há ` +
        `${Math.round((agora - reg.ultimoSinal()) / 1000)} s. O comando NÃO terminou ainda. Para acompanhar: exec_command com ` +
        `acompanhar=${reg.numero} e acao="consultar" | "aguardar" | "encerrar".]`;
    return {
        success: true,
        output: saida ? `${fato}\n${finalDaSaida('Saída até agora', saida, 8000)}` : fato,
        processoEmAndamento: reg.numero,
    };
}

/** exec_command com `acompanhar` (ADR-025): consultar, aguardar mais um pouco, ou encerrar um comando em segundo plano. */
async function acompanharProcesso(numero: number, acao: string): Promise<ToolResult> {
    const reg = registroDeProcessos.obter(numero);
    if (!reg) {
        const msg = `[não há comando nº ${numero} no registro — ele nunca existiu, ou terminou há muito tempo e o resultado foi descartado]`;
        return { success: false, output: msg, error: msg };
    }
    if (reg.terminou && reg.resultado) {
        return { ...reg.resultado, output: `[nº ${numero} — TERMINOU]\n${reg.resultado.output}` };
    }
    if (acao === 'encerrar') {
        reg.encerrar();
        const r = await reg.fim;
        return { ...r, output: `[nº ${numero} — ENCERRADO]\n${r.output}` };
    }
    if (acao === 'aguardar') {
        let relogio: NodeJS.Timeout | undefined;
        const r = await Promise.race([reg.fim, new Promise<null>(res => { relogio = setTimeout(() => res(null), esperaAntesDoSegundoPlanoMs() * 3); })]);
        if (relogio) clearTimeout(relogio);
        if (r) return { ...r, output: `[nº ${numero} — TERMINOU]\n${r.output}` };
        return estadoDoProcesso(reg, 'ainda rodando depois de aguardar');
    }
    return estadoDoProcesso(reg, 'consulta');
}