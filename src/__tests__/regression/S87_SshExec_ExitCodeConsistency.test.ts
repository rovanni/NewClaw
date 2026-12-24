/// <reference types="node" />
/**
 * TESTE DE REGRESSÃO — S87 (Sprint 0.10, achado L31 — inconsistência ssh_exec × exec_command)
 *
 * Prova que `SshExecTool.execute()` (`src/tools/ssh_exec.ts`) agora trata exit code ≠ 0 do
 * comando remoto como falha (`success:false`), mesmo quando há output parcial — mesmo contrato
 * já usado por `ExecCommandTool` (`src/tools/exec_command.ts:405-416`, "Non-zero exit is a
 * failure — reject so the caller sees success: false").
 *
 * ANTES da correção: qualquer output não-vazio (`stdout`/`stderr`) fazia o callback do `exec()`
 * RESOLVER como sucesso, independente do exit code — um comando remoto real como
 * `ls /caminho/inexistente` (exit≠0, mensagem de erro em stderr) era reportado como
 * `success:true`. Isso alimentava `GoalEvaluator`/`GoalAttempt.result` com um falso positivo.
 *
 * `child_process.execFile` é monkey-patched no módulo `child_process` (mesma instância que
 * `ssh_exec.ts` importa via `import { execFile } from 'child_process'`, resolvida em tempo de
 * chamada pelo CommonJS gerado pelo `tsc`/`ts-node`) — sem executar SSH real, sem depender de
 * rede ou de um servidor remoto alcançável.
 *
 * Nota: `ssh_exec.ts` usava `exec()` (string de shell) até esta correção (CodeQL
 * js/incomplete-sanitization — escapagem manual incompleta pra shell local); migrado pra
 * `execFile()` (array de argv, sem shell local nenhum) — este teste foi atualizado junto pra
 * monkey-patchar a função que o código sob teste realmente chama agora.
 *
 * Execução: npx ts-node src/__tests__/regression/S87_SshExec_ExitCodeConsistency.test.ts
 */

// require (não `import * as`) — o namespace de um `import` ESM é somente-leitura, não dá para
// monkey-patchar `.execFile`; o módulo CommonJS retornado por `require` é o mesmo objeto mutável
// que `ssh_exec.ts` lê via `import { execFile } from 'child_process'` (interop do tsc/ts-node
// resolve `.execFile` no objeto do módulo em tempo de CHAMADA, não captura uma referência fixa
// no import) — o monkey-patch abaixo é visto pelo código sob teste.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const cp = require('child_process');

let passed = 0;
let failed = 0;
function assert(condition: boolean, message: string, detail?: unknown): void {
    if (condition) { console.log(`  OK ${message}`); passed++; }
    else { console.error(`  FALHOU: ${message}`, detail ?? ''); failed++; }
}

type ExecFileCallback = (error: (Error & { code?: number }) | null, stdout: string, stderr: string) => void;
function withFakeExecFile<T>(fakeImpl: (file: string, args: string[], cb: ExecFileCallback) => void, run: () => Promise<T>): Promise<T> {
    const original = cp.execFile;
    cp.execFile = (file: string, args: string[], optsOrCb: unknown, maybeCb?: ExecFileCallback) => {
        const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as ExecFileCallback;
        fakeImpl(file, args, cb);
    };
    return run().finally(() => { cp.execFile = original; });
}

async function main() {
    // Import tardio (depois que o monkey-patch de child_process.exec já pode estar em vigor
    // para cada cenário) — SshExecTool lê `exec` do módulo compartilhado a cada chamada.
    const { SshExecTool } = await import('../../tools/ssh_exec');
    const tool = new SshExecTool();

    console.log('\n=== S87.1 — exit code ≠0 COM output parcial: success=false (ANTES: true) ===');
    {
        const result = await withFakeExecFile(
            (_file, _args, cb) => {
                const err = Object.assign(new Error('Command failed: ssh ...'), { code: 2 });
                cb(err, '', 'ls: cannot access /nope: No such file or directory\n');
            },
            () => tool.execute({ host: 'test@fakehost', command: 'ls /nope' }),
        );
        assert(
            result.success === false,
            `success===false para exit code 2 com stderr não-vazio (ANTES: true — mascarava falha real) — obtido: ${result.success}`,
            result
        );
        assert(
            !!result.error?.includes('No such file or directory') && !!result.error?.includes('[exit code: 2]'),
            `error preserva o output real do comando remoto + exit code — obtido: "${result.error}"`,
            result
        );
    }

    console.log('\n=== S87.2 — exit code 0: success=true (comportamento correto, não afetado) ===');
    {
        const result = await withFakeExecFile(
            (_file, _args, cb) => cb(null, 'arquivo1.txt\narquivo2.txt\n', ''),
            () => tool.execute({ host: 'test@fakehost', command: 'ls' }),
        );
        assert(result.success === true, `success===true para exit code 0 — obtido: ${result.success}`, result);
        assert(result.output.includes('arquivo1.txt'), 'output contém o stdout real', result);
    }

    console.log('\n=== S87.3 — exit code ≠0 SEM output, mensagem de auth: mantém o branch amigável existente ===');
    {
        const result = await withFakeExecFile(
            (_file, _args, cb) => cb(Object.assign(new Error('Command failed: ssh -o ConnectTimeout=5 test@fakehost ls\nPermission denied (publickey).'), { code: 255 }), '', 'Permission denied (publickey).\n'),
            () => tool.execute({ host: 'test@fakehost', command: 'ls' }),
        );
        assert(result.success === false, 'success===false para falha de autenticação SSH', result);
        assert(
            (result.error ?? '').includes('SSH authentication failed'),
            `mensagem amigável de autenticação preservada (não regrediu) — obtido: "${result.error}"`,
            result
        );
    }

    console.log('\n=== S87.4 — exit code ≠0 SEM output e sem padrão amigável reconhecido: success=false (já era antes) ===');
    {
        const result = await withFakeExecFile(
            (_file, _args, cb) => cb(Object.assign(new Error('spawn ssh ENOENT'), { code: undefined }), '', ''),
            () => tool.execute({ host: 'test@fakehost', command: 'ls' }),
        );
        assert(result.success === false, 'success===false quando não há output nem padrão amigável reconhecido', result);
    }

    // 24/12/2026: o erro simulado acima não tinha a linha de comando que o Node põe na mensagem ("Command failed: ssh -o
    // ConnectTimeout=5 ..."), e ela casava com o texto procurado: TODO comando remoto que falhava virava "conexão expirou".
    // Aqui o processo é de verdade (um node no lugar do ssh), então a mensagem é a que o Node monta.
    console.log('\n=== S87.5 — processo de verdade: a falha do comando não vira falha de conexão, e a interrupção é dita ===');
    {
        const original = cp.execFile;
        const comoSsh = async (js: string, timeout = 20_000) => {
            cp.execFile = (_f: string, a: string[], o: unknown, cb: unknown) => original(process.execPath, ['-e', js, '--', ...a], o, cb);
            try { return await tool.execute({ host: 'test@fakehost', command: 'comando', timeout }); } finally { cp.execFile = original; }
        };
        const comum = await comoSsh("console.log('nada encontrado'); process.exitCode = 3");
        assert(!comum.success && /nada encontrado\n\[exit code: 3\]/.test(comum.error ?? '') && !/connection|interrompido/.test(comum.error ?? ''), 'saída e código do comando chegam', comum);
        assert(comum.textoInteiro === undefined, 'comando que terminou não é marcado como incompleto', comum.textoInteiro);
        const semPermissao = await comoSsh("console.error('cat: dados.txt: Permission denied'); process.exitCode = 1");
        assert(/cat: dados\.txt: Permission denied/.test(semPermissao.error ?? '') && !/authentication/.test(semPermissao.error ?? ''), 'arquivo sem permissão não é falha de autenticação', semPermissao);
        const semRede = await comoSsh("console.error('ssh: connect to host fakehost port 22: Connection timed out'); process.exitCode = 255");
        assert(/SSH connection timed out/.test(semRede.error ?? ''), 'a falha de conexão de verdade continua reconhecida', semRede);
        const caiu = await comoSsh("console.log('primeira parte'); console.error('Read from remote host fakehost: Connection timed out'); process.exitCode = 255");
        assert(/código 255[^]*primeira parte[^]*Connection timed out/.test(caiu.error ?? '') && caiu.textoInteiro?.incompleto === true, 'conexão que cai no meio: o que chegou não se perde, e vai como incompleto', caiu);
        const noPrazo = await comoSsh("console.log('parte recebida'); setInterval(() => {}, 1000)", 3000);
        assert(!noPrazo.success && /interrompido pelo NewClaw.*3000 ms/.test(noPrazo.error ?? '') && noPrazo.textoInteiro?.incompleto === true, 'prazo: diz que foi interrompido, e o que se guarda vai como incompleto, mesmo curto', noPrazo);
        const demais = await comoSsh("process.stdout.write('x'.repeat(1500000))");
        assert(!demais.success && /interrompido pelo NewClaw.*bytes/.test(demais.error ?? '') && demais.textoInteiro?.incompleto === true, 'saída acima do que se recebe: também', { erro: demais.error?.slice(0, 200) });
    }

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`S87 RESULTADO: ${passed} passou | ${failed} falhou`);
    if (failed > 0) process.exit(1);
}

main().catch(err => { console.error('ERRO NÃO TRATADO:', err); process.exit(1); });
