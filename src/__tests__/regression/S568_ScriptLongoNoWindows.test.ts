/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S568 (um script grande do PowerShell roda no Windows)
 *
 * Origem: teste real de 19/12/2026. O agente pediu um script de 85 linhas para o PowerShell, o usuário aprovou e o cmd.exe
 * recusou com "Linha de comando muito longa": o comando vai codificado (2,7 vezes o tamanho) e ainda passa pelo cmd.exe, que
 * aceita 8.191 caracteres. Nada acima de uns 2.800 caracteres de script rodava.
 *
 * Regra: o PowerShell que não cabe no cmd.exe é chamado direto, com a mesma linha, a mesma saída e o mesmo código de saída. O que
 * não cabe nem assim, ou é de outro shell, não roda, e o agente recebe o fato com os números.
 *
 * O que é real aqui: o `ExecCommandTool` rodando comandos de verdade no cmd.exe e no PowerShell desta máquina. Fora do Windows
 * só vale a parte 4 (nada muda).
 *
 * Execução: npx ts-node src/__tests__/regression/S568_ScriptLongoNoWindows.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const WS = fs.mkdtempSync(path.join(os.tmpdir(), 's568-'));
process.env.WORKSPACE_DIR = WS;
// Antes de tudo: a lista de segredos conhecidos fica alguns segundos em cache.
process.env.S568_TOKEN = 'valor-inventado-do-s568-0123456789';

/* eslint-disable @typescript-eslint/no-var-requires */
const { spawnSync } = require('child_process') as typeof import('child_process');
const amb = require('../../shared/ambienteDeExecucao') as typeof import('../../shared/ambienteDeExecucao');
const exec = require('../../tools/exec_command') as typeof import('../../tools/exec_command');
/* eslint-enable @typescript-eslint/no-var-requires */

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  ✅ ${message}`); passed++; }
    else { console.error(`  ❌ FALHOU: ${message}`, detail ?? ''); failed++; }
}
/** Comentário que só ocupa espaço: o mesmo script, curto ou grande demais para a linha. */
const ENCHIMENTO = `# ${'x'.repeat(98)}\n`.repeat(60);

async function main(): Promise<void> {
    console.log('\n=== S568-1 — por onde o comando passa ===');
    const script = (n: number) => exec.comandoNoPowerShell('x'.repeat(n));
    assert(exec.comandoLongoNoWindows(script(1000)) === null && exec.comandoLongoNoWindows('echo oi') === null, 'o que cabe segue o caminho de sempre');
    const direto = exec.comandoLongoNoWindows(script(5000));
    assert(!!direto && 'programa' in direto && [direto.programa, ...direto.argumentos].join(' ') === script(5000), 'PowerShell que não cabe: chamado direto, com a mesma linha', direto);
    const pwsh = exec.comandoLongoNoWindows(exec.comandoNoPowerShell('x'.repeat(5000), 'pwsh'));
    assert(!!pwsh && 'programa' in pwsh && pwsh.programa === 'pwsh', 'pwsh continua no pwsh', pwsh);
    const doModelo = exec.comandoLongoNoWindows(`powershell -Command "${'y'.repeat(9000)}"`);
    assert(!!doModelo && 'fato' in doModelo, 'linha de powershell escrita pelo agente não é desmontada: volta o fato', doModelo);

    amb.registrarAmbiente({ ...amb.fatosBasicos(), medidos: await amb.medirSondas() });
    const tool = new exec.ExecCommandTool();
    const run = (args: Record<string, unknown>) => tool.execute(args);

    if (process.platform === 'win32') {
        assert(amb.shellsDisponiveis().includes('powershell'), 'Windows: PowerShell medido');

        console.log('\n=== S568-2 — script grande dá o mesmo resultado que o curto ===');
        assert(exec.comandoNoPowerShell(ENCHIMENTO).length > exec.maximoNoCmd(), 'o enchimento passa do limite da linha');
        const casos: Array<[string, string, boolean]> = [
            ['acento, aspas e here-string', "$t = @'\nação \"1\" $x 'y' %PATH%\n'@\nWrite-Output $t", true],
            ['função e várias linhas', 'function dobro($n) {\n  $n * 2\n}\ndobro 21', true],
            ['objetos em tabela', 'Get-Item $env:SystemRoot | Select-Object Name, PSIsContainer', true],
            ['exit 3', 'Write-Output antes\nexit 3', false],
            ['último comando nativo falha', 'Write-Output antes\ncmd /c exit 7', false],
            ['último cmdlet falha', 'Write-Output antes\nGet-Item C:\\nao-existe-s568', false],
            ['falha no meio, fim certo', 'cmd /c exit 7\nWrite-Output fim', true],
            ['throw', "Write-Output antes\nthrow 'parou-s568'", false],
            ['erro de sintaxe', 'if (', false],
            ['termina em comentário', 'Write-Output fim # nota', true],
            ['return depois de uma falha', 'Write-Output antes\ncmd /c exit 5\nreturn', false],
            ['termina em |', 'Write-Output antes |', false],
            ['lê a entrada (fechada, ADR-023)', 'Write-Output "lido=[$([Console]::In.ReadToEnd())]"', true],
            ['termina em crase', 'Write-Output antes `', false],
        ];
        // Só a posição no script ("No linha:61 caractere:1") muda com o enchimento.
        const semPosicao = (s: string) => s.replace(/(linha|line):\d+/gi, '$1').replace(/\s+/g, ' ').trim();
        for (const [nome, script, daCerto] of casos) {
            const curto = await run({ command: script, shell: 'powershell' });
            const longo = await run({ command: ENCHIMENTO + script, shell: 'powershell' });
            assert(curto.success === daCerto && longo.success === daCerto && curto.exitCode === longo.exitCode,
                `${nome}: ${daCerto ? 'dá certo' : 'falha'} dos dois jeitos, com o mesmo código (${curto.exitCode})`, { curto, longo });
            if (nome !== 'erro de sintaxe') assert(semPosicao(curto.output) === semPosicao(longo.output), `${nome}: mesma saída`, { curto: curto.output, longo: longo.output });
        }
        const semShell = await run({ command: `${ENCHIMENTO}Write-Output "sem-shell-$(40 + 2)"` });
        assert(semShell.success && semShell.output.trim() === 'sem-shell-42', 'sem shell declarado, o encaminhamento por cmdlet também passa', semShell.output);

        console.log('\n=== S568-3 — o maior script que cabe roda; um pouco mais não roda ===');
        // Quantos caracteres de script cabem em 32.766 de linha: a codificação anda de 8 em 8, então o tamanho é procurado.
        const linhaDe = (n: number) => exec.comandoNoPowerShell(`#${'x'.repeat(n)}\nWrite-Output coube`);
        let n = 10_000;
        while (linhaDe(n + 1).length <= 32_766) n++;
        const cheio = await run({ command: `#${'x'.repeat(n)}\nWrite-Output coube`, shell: 'powershell' });
        assert(cheio.success && cheio.output.trim() === 'coube', `script de ${n + 20} caracteres (linha de ${linhaDe(n).length}) roda`, cheio.output.slice(0, 300));
        const passou = await run({ command: `#${'x'.repeat(n + 1)}\nWrite-Output coube`, shell: 'powershell' });
        assert(!passou.success && passou.output.includes('não executado') && passou.output.includes('32766') && passou.output.includes(String(linhaDe(n + 1).length)),
            'acima dele: o fato diz o tamanho e o limite', passou.output.slice(0, 300));
        const [programa, ...argumentos] = linhaDe(n + 1).split(' ');
        assert(spawnSync(programa, argumentos, { windowsHide: true }).error !== undefined, 'e o Windows desta máquina recusa mesmo');

        const caminho = process.env.PATH;
        process.env.PATH = WS;
        const semPowerShell = await run({ command: `${ENCHIMENTO}Write-Output ok`, shell: 'powershell' });
        process.env.PATH = caminho;
        assert(!semPowerShell.success && semPowerShell.output.includes('powershell'), 'PowerShell que não abre: falha, e o agente vê qual programa', semPowerShell.output);

        const calado = await run({ command: `${ENCHIMENTO}exit 4`, shell: 'powershell' });
        const caladoCurto = await run({ command: 'exit 4', shell: 'powershell' });
        assert(calado.exitCode === 4 && calado.output.includes('# xxx') && calado.output.length < 700 && !calado.output.includes('EncodedCommand'),
            'falha sem saída, script grande: o agente vê o começo do que escreveu, não a linha codificada', calado.output.slice(0, 700));
        assert(caladoCurto.output.includes('na saída: exit 4\n'), 'falha sem saída, script curto: o agente vê o que escreveu', caladoCurto.output);

        // O valor começa antes do caractere 500 e termina depois: cortar primeiro deixaria um pedaço dele à mostra.
        const comSegredo = await run({ command: `${'#'.repeat(489)} ${process.env.S568_TOKEN}\nexit 4`, shell: 'powershell' });
        assert(!comSegredo.output.includes('valor-inv') && comSegredo.output.includes('<SEGREDO:'), 'segredo na altura do corte sai mascarado, não pela metade', comSegredo.output.slice(480, 620));

        const cortado = await run({ command: `${ENCHIMENTO}Write-Output inicio\nStart-Sleep 60`, shell: 'powershell', timeout: 6000 });
        assert(!cortado.success && cortado.prazoEsgotado === true && cortado.output.includes('inicio'), 'o prazo pedido vale também na chamada direta', cortado.output);

        console.log('\n=== S568-4 — outro shell: no limite roda; acima dele não roda e o fato tem os números ===');
        const max = exec.maximoNoCmd();
        const eco = (n: number) => `echo ${'a'.repeat(n - 5)}`;
        const noLimite = await run({ command: eco(max), shell: 'cmd' });
        assert(noLimite.success && noLimite.output.trim().length === max - 5, `cmd com exatamente ${max} caracteres roda`, noLimite.output.slice(0, 200));
        const marca = path.join(WS, 'rodou.txt');
        const acima = await run({ command: `echo sim> rodou.txt & ${eco(max)}`, shell: 'cmd' });
        assert(!acima.success && acima.output.includes(String(max)) && acima.output.includes('não executado'), 'acima do limite: o fato diz o tamanho e o limite', acima.output);
        assert(!fs.existsSync(marca), 'e nada rodou');
        assert(spawnSync(eco(max + 1), { shell: true, windowsHide: true }).status !== 0, 'um caractere a mais o cmd.exe desta máquina recusa mesmo');
    } else {
        console.log('\n=== S568-4 — fora do Windows nada muda ===');
        const longo = await run({ command: `echo ${'a'.repeat(12_000)}` });
        assert(longo.success && longo.output.trim().length === 12_000, 'comando grande roda no shell do sistema', longo.output.slice(0, 200));
    }

    console.log(`\nResultado: ${passed} passou, ${failed} falhou`);
    try { fs.rmSync(WS, { recursive: true, force: true }); } catch { /* a limpeza não decide o resultado */ }
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
